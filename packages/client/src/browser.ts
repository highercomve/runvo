import { LIVE_CURSOR } from "@runvo/api";
import { problem } from "@runvo/core";
import { DownloadRefused } from "./client";
import type { Platform } from "./interfaces";

/** The server sends a line every 15 seconds; this much silence means the connection is dead. */
const SILENCE = 45_000;

/** Server-sent events over `fetch`. The first item, with empty data, says that the line is open. */
export async function* events(
  url: URL,
  headers: Record<string, string>,
  after: number | undefined,
  abort: AbortController,
  onMaintenance?: () => void,
) {
  if (after !== undefined) url.searchParams.set("after", String(after));
  let silent = setTimeout(() => abort.abort(), SILENCE);
  try {
    const response = await fetch(url, {
      headers: { ...headers, accept: "text/event-stream" },
      signal: abort.signal,
      cache: "no-store",
      redirect: "error",
    });
    if (response.status === 503 && response.headers.get("x-runvo-maintenance") === "1")
      onMaintenance?.();
    if (!response.ok || !response.body) throw new Error(`live line refused: ${response.status}`);
    const checkpoint = response.headers.get(LIVE_CURSOR);
    yield {
      number: after ?? 0,
      data: "",
      ...(checkpoint !== null && /^\d+$/.test(checkpoint) && { checkpoint: Number(checkpoint) }),
    };
    const reader = response.body.getReader();
    const text = new TextDecoder();
    let rest = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      clearTimeout(silent);
      silent = setTimeout(() => abort.abort(), SILENCE);
      const blocks = (rest + text.decode(chunk.value, { stream: true })).split("\n\n");
      rest = blocks.pop() ?? "";
      for (const block of blocks) {
        const field = (name: string) =>
          block
            .split("\n")
            .flatMap((line) =>
              line.startsWith(`${name}:`) ? [line.slice(name.length + 1).replace(/^ /, "")] : [],
            );
        const data = field("data").join("\n");
        if (data) yield { number: Number(field("id")[0]), data };
      }
    }
  } finally {
    clearTimeout(silent);
    abort.abort();
  }
}

/**
 * The bytes of a file. Only the wait for its beginning is limited, since a large file takes its
 * time.
 */
export async function bytes(
  url: URL,
  headers: Record<string, string>,
): Promise<AsyncIterable<Uint8Array>> {
  const abort = new AbortController();
  const slow = setTimeout(() => abort.abort(), 60_000);
  const response = await fetch(url, {
    headers,
    signal: abort.signal,
    cache: "no-store",
    redirect: "error",
  })
    .then(async (response) => {
      if (response.ok) return response;
      try {
        if (response.headers.get("content-type")?.startsWith("application/json")) {
          const body: unknown = await response.json().catch(() => undefined);
          if (
            typeof body === "object" &&
            body !== null &&
            "ok" in body &&
            body.ok === false &&
            "problems" in body
          ) {
            const parsed = problem.array().min(1).safeParse(body.problems);
            if (parsed.success) throw new DownloadRefused(parsed.data);
          }
        }
        throw new Error(`the file can't be downloaded: ${response.status}`);
      } finally {
        abort.abort();
      }
    })
    .finally(() => clearTimeout(slow));
  return (async function* () {
    const reader = response.body?.getReader();
    try {
      for (let part = await reader?.read(); part && !part.done; part = await reader?.read())
        yield part.value;
    } finally {
      abort.abort();
    }
  })();
}

/**
 * `fetch` can't tell how much has gone, so this is the older way. A minute without progress ends
 * it.
 */
function put(
  url: URL,
  what: unknown,
  headers: Record<string, string>,
  sent: (bytes: number) => void,
): ReturnType<NonNullable<Platform["upload"]>> {
  const request = new XMLHttpRequest();
  let silent: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(silent);
    silent = setTimeout(() => request.abort(), 60_000);
  };
  const reply = new Promise<{ status: number; body: string }>((done, fail) => {
    const broke = () => fail(new Error("the upload broke off"));
    request.upload.onprogress = ({ loaded }) => {
      alive();
      sent(loaded);
    };
    request.onload = () => done({ status: request.status, body: request.responseText });
    request.onerror = broke;
    request.onabort = broke;
    request.onloadend = () => clearTimeout(silent);
    request.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.setRequestHeader("content-type", "application/octet-stream");
    alive();
    if (what instanceof Blob || typeof what === "string") request.send(what);
    else broke();
  });
  return { reply, stop: () => request.abort() };
}

/** Ending the loop closes the connection at once, also while it waits for the next event. */
export function closable(
  url: URL,
  headers: () => Promise<Record<string, string>>,
  after: number | undefined,
  onMaintenance?: () => void,
) {
  const abort = new AbortController();
  const lines = (async function* () {
    yield* events(url, await headers(), after, abort, onMaintenance);
  })();
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => lines.next(),
      return: () => {
        abort.abort();
        return lines.return();
      },
    }),
  };
}

export function opened(socket: WebSocket): ReturnType<Platform["socket"]> {
  socket.binaryType = "arraybuffer";
  const received = new ReadableStream<Uint8Array>({
    start(out) {
      socket.addEventListener("message", (event) =>
        out.enqueue(
          typeof event.data === "string"
            ? new TextEncoder().encode(event.data)
            : new Uint8Array(event.data),
        ),
      );
      socket.addEventListener(
        "close",
        (event) =>
          event.code === 1000
            ? out.close()
            : out.error(new Error(`connection lost (${event.code})`)),
        { once: true },
      );
    },
    cancel: () => socket.close(),
  });
  async function* chunks() {
    const reader = received.getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
      yield chunk.value;
  }
  return new Promise((done, fail) => {
    let open = false;
    const failed = () => {
      if (open) return;
      socket.close();
      fail(new Error("the connection can't be opened"));
    };
    socket.addEventListener("error", failed);
    socket.addEventListener("close", failed);
    socket.addEventListener("open", () => {
      open = true;
      done({
        send: (data) => socket.send(typeof data === "string" ? data : new Uint8Array(data)),
        received: chunks(),
        close: () => socket.close(),
      });
    });
  });
}

/** A UUIDv7: the time, then random digits. */
export function newId(): string {
  const time = Date.now().toString(16).padStart(12, "0");
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  const random = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const variant = (8 | (((bytes[2] ?? 0) >> 4) & 3)).toString(16);
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(1, 4)}-${variant}${random.slice(5, 8)}-${random.slice(8)}`;
}

export const browserPlatform = (received?: (headers: Headers) => void): Platform => {
  const at = (path: string) => new URL(path, location.href);
  return {
    async request(path, options) {
      const response = await fetch(at(path), {
        ...options,
        signal: AbortSignal.timeout(60_000),
        cache: "no-store",
        redirect: "error",
      });
      received?.(response.headers);
      return { status: response.status, body: await response.text() };
    },
    download: (path, headers) => bytes(at(path), headers),
    upload: (path, what, headers, sent) => put(at(path), what, headers, sent),
    stream: (path, after) => closable(at(path), async () => ({}), after),
    socket: (path) => {
      const url = at(path);
      url.protocol = url.protocol.replace("http", "ws");
      return opened(new WebSocket(url));
    },
    // The sign-in is a cookie that the browser keeps by itself.
    keep: { get: async () => undefined, set: async () => {} },
    online: {
      now: () => navigator.onLine,
      changed(tell) {
        const on = () => tell(true);
        const off = () => tell(false);
        addEventListener("online", on);
        addEventListener("offline", off);
        return () => {
          removeEventListener("online", on);
          removeEventListener("offline", off);
        };
      },
    },
    newId,
    now: () => Date.now(),
    after(milliseconds, work) {
      const timer = setTimeout(work, milliseconds);
      return () => clearTimeout(timer);
    },
  };
};
