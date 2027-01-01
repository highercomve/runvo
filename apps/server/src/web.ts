import { createServer, type IncomingMessage, type ServerResponse, STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";
import {
  BODY_READS,
  CSRF_HEADER,
  chatFilePath,
  fileId,
  inputs,
  LIVE_CURSOR,
  LIVE_PATH,
  LIVE_SHARED,
  type LiveFrame,
  OPERATION_HEADER,
  READS,
  statusOf,
  topics,
} from "@runvo/api";
import {
  type Action,
  accessRules,
  type Caller,
  CHAT_FILES as CHAT_LIMITS,
  ok,
  type RequestId,
  type Result,
  refuse,
} from "@runvo/core";
import type { Backend, Clock, Files, Listener, Store, Terminal } from "@runvo/ports";
import { beyondKey, originAllowed, ownerOf, type Services, type Visitor } from "@runvo/services";
import { type WebSocket, WebSocketServer } from "ws";
import { page } from "./static";
import { OVER, relay } from "./terminal";

const BEAT = 15_000;
const STALL = 60_000;
/** Lines on one shared connection: one for each open tab. */
const SHARED_LINES = 1000;
const TERMINALS = "/api/terminals/";
const CHAT_FILES = chatFilePath("");
const BODY_LIMIT = 5 * 1024 * 1024;
/** For the whole body of a request, and for the rest of an upload that is refused. */
const BODY_TIME = 5 * 60_000;
const SECURITY = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

export type Web = {
  services: Services;
  store: Store;
  files: Files;
  pages: string;
  clock: Clock;
  backend: Pick<Backend, "open_terminal">;
};
/** One listener: where it listens, and the address people use for it. */
export type At = { listener: Listener; address: string; port: number; hostname: string };

const isAction = (name: string): name is Action => Object.hasOwn(inputs, name);
const answer = (result: Result<unknown>, headers: Record<string, string> = {}) =>
  Response.json(result, { status: statusOf(result), headers });
const hooksPath = (path: string) => path === "/hooks" || path.startsWith("/hooks/");
const noSuch = () => answer(refuse("not_found", "There is no such address."));

function parse(text: string | null): unknown {
  try {
    return JSON.parse(text ?? "{}");
  } catch {
    return undefined;
  }
}

function cookies(address: string) {
  const secure = address.startsWith("https:");
  // Without https there is no `__Host-`; the port keeps two installations on localhost apart.
  const name = secure ? "__Host-runvo" : `runvo-${new URL(address).port}`;
  const set = (value: string, until: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Expires=${new Date(until).toUTCString()}${secure ? "; Secure" : ""}`;

  const read = (request: Request) =>
    request.headers
      .get("cookie")
      ?.split(/;\s*/)
      .find((part) => part.startsWith(`${name}=`))
      ?.slice(name.length + 1) || undefined;
  return { read, set };
}

/** Every open live line asks here again whether its sign-in still counts. */
const lines = new Set<() => void>();
export function checkLines(): void {
  for (const check of lines) check();
}

/** Sends what `Live` tells as server-sent events, until the page leaves or its sign-in ends. */
function stream(
  events: AsyncIterator<{ number: number }>,
  signedIn: () => boolean,
  clock: Clock,
  cursor: number,
): Response {
  const text = new TextEncoder();
  let over = false;
  let stopBeat = () => {};
  let check = () => {};
  const end = () => {
    over = true;
    stopBeat();
    lines.delete(check);
    void events.return?.();
  };
  const body = new ReadableStream<Uint8Array>({
    start(out) {
      check = () => {
        if (over || signedIn()) return;
        end();
        // An error, so that not even what is still waiting is sent.
        out.error(new Error("signed out"));
      };
      const beat = () => {
        stopBeat = clock.after(BEAT, () => {
          check();
          if (over) return;
          // None while something is still waiting to be read.
          if ((out.desiredSize ?? 0) > 0) out.enqueue(text.encode(": alive\n\n"));
          beat();
        });
      };
      lines.add(check);
      out.enqueue(text.encode(": open\n\n"));
      beat();
    },
    async pull(out) {
      const next = await events.next();
      check();
      if (!over && !next.done)
        out.enqueue(
          text.encode(`id: ${next.value.number}\ndata: ${JSON.stringify(next.value)}\n\n`),
        );
    },
    cancel: end,
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      [LIVE_CURSOR]: String(cursor),
    },
  });
}

/** Waits until the reader has taken what was written. A reader that takes nothing for a minute is cut off. */
function drained(out: ServerResponse, clock: Clock): Promise<void> {
  return new Promise((done) => {
    const settle = () => {
      stop();
      out.off("drain", settle).off("close", settle);
      done();
    };
    const stop = clock.after(STALL, () => out.destroy());
    out.once("drain", settle).once("close", settle);
  });
}

/** `Bun.serve` takes a whole answer into memory, however slowly it is read. `node:http` says when to wait. */
async function send(response: Response, out: ServerResponse, clock: Clock): Promise<void> {
  out.writeHead(response.status, Object.fromEntries(response.headers));
  const reader = response.body?.getReader();
  if (!reader) return void out.end();
  out.once("close", () => void reader.cancel().catch(() => {}));
  // A line that is ended from our side closes at once, also while it waits for the reader.
  reader.closed.catch(() => out.destroy());
  for (let part = await reader.read(); !part.done && !out.destroyed; part = await reader.read())
    if (!out.write(part.value)) await drained(out, clock);
  out.end();
}

function streamed(bytes: AsyncIterable<Uint8Array>) {
  const parts = bytes[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(out) {
      const part = await parts.next();
      if (part.done) out.close();
      else out.enqueue(part.value);
    },
    cancel: () => void parts.return?.(),
  });
}

/** Half a surrogate pair can't be written as a percent code. */
const headerName = (name: string) =>
  encodeURIComponent(name.replace(/\p{Cs}/gu, "\uFFFD")).replace(
    /['()*]/g,
    (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const tooLarge = Symbol();

async function bodyOf(request: IncomingMessage): Promise<string | typeof tooLarge | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    // The rest is still read, but not kept: leaving early would break the connection before the answer.
    if (size <= BODY_LIMIT) parts.push(part);
  }
  if (size > BODY_LIMIT) return tooLarge;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
  } catch {
    return null;
  }
}

function requestOf(req: IncomingMessage, body: string | null): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (value !== undefined) headers.set(name, String(value));
  return new Request(new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`), {
    method: req.method ?? "GET",
    headers,
    body,
  });
}

export async function serve(
  { services, store, files, pages, clock, backend }: Web,
  { listener, address, port, hostname }: At,
) {
  const { door, people, live } = services;
  const sockets = new WebSocketServer({ noServer: true });
  const liveSockets = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  const open = new Set<WebSocket>();

  const wrongOrigin = () =>
    answer(refuse("not_allowed", "This request came from another address."));

  /** Who asks, as far as the request itself can prove it. */
  function proofOf(request: Request, from: string) {
    const jar = cookies(address);
    const auth = request.headers.get("authorization");
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
    const cookie = bearer === undefined ? jar.read(request) : undefined;
    const csrf = request.headers.get(CSRF_HEADER) ?? undefined;
    const sameOrigin = originAllowed(request.headers.get("origin") ?? undefined, address);
    const desktopFeed =
      request.method === "GET" &&
      new URL(request.url).pathname === "/api/notification.desktop_read";
    const recheck = (write: boolean): Result<Caller> =>
      bearer !== undefined
        ? people.callerByKey(bearer, listener, from, desktopFeed)
        : people.callerOf({ ...(cookie && { cookie }), ...(csrf && { csrf }), write }, listener);
    let keyCaller: Result<Caller> | undefined;
    const callerOf = (write: boolean) => {
      if (bearer === undefined) return recheck(write);
      keyCaller ??= recheck(write);
      return keyCaller;
    };
    return { jar, bearer, cookie, sameOrigin, callerOf, recheck };
  }

  /** Only whoever may sign in to an agent, from our own pages, and only while that sign-in is open. */
  async function terminalOf(
    request: Request,
    from: string,
    proof = proofOf(request, from),
  ): Promise<
    | { terminal: Terminal; signedIn: () => boolean; isOpen: () => boolean }
    | { refused: Response; over?: true }
  > {
    const { sameOrigin, callerOf, recheck } = proof;
    if (!sameOrigin) return { refused: wrongOrigin() };
    const caller = callerOf(false);
    if (!caller.ok) return { refused: answer(caller) };
    const owner = store.read((tx) => ownerOf(tx)?.id);
    if (
      caller.value.key ||
      accessRules.can(caller.value, "agent.sign_in", { ...(owner && { owner }) }) !== "yes"
    )
      return { refused: answer(refuse("not_allowed", "You aren't allowed to do this.")) };
    const gone = answer(refuse("not_found", "This sign-in is over. Open it again."));
    const id = new URL(request.url).pathname.slice(TERMINALS.length);
    const terminalExecution = () => services.agents.terminal(id) ?? services.tools.terminal(id);
    const execution = terminalExecution();
    if (!execution) return { refused: gone, over: true };
    try {
      return {
        terminal: await backend.open_terminal(execution),
        signedIn: () => recheck(false).ok,
        isOpen: () => terminalExecution() !== undefined,
      };
    } catch {
      return { refused: gone };
    }
  }

  function shareLive(page: WebSocket, who: Caller, signedIn: () => boolean) {
    const listening = new Map<number, () => void>();
    const check = () => {
      if (signedIn()) return true;
      page.terminate();
      return false;
    };
    const tell = (frame: LiveFrame) => {
      if (page.readyState !== page.OPEN || !check()) return;
      if (page.bufferedAmount > BODY_LIMIT) page.terminate();
      else page.send(JSON.stringify(frame));
    };
    let stopBeat = () => {};
    const beat = () => {
      stopBeat = clock.after(BEAT, () => {
        tell(null);
        if (page.readyState === page.OPEN) beat();
      });
    };
    lines.add(check);
    open.add(page);
    page.on("error", () => page.terminate());
    page.on("close", () => {
      stopBeat();
      lines.delete(check);
      open.delete(page);
      for (const stop of listening.values()) stop();
      listening.clear();
    });
    page.on("message", (raw) => {
      if (!check()) return;
      const message = parse(raw.toString());
      if (
        !message ||
        typeof message !== "object" ||
        !("id" in message) ||
        typeof message.id !== "number" ||
        !Number.isSafeInteger(message.id)
      )
        return page.close(1008);
      const { id } = message;
      listening.get(id)?.();
      listening.delete(id);
      if ("close" in message && message.close === true) return;
      const wanted = topics.safeParse("topics" in message ? message.topics : undefined);
      const after = "after" in message ? message.after : undefined;
      if (
        !wanted.success ||
        (after !== undefined &&
          (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0))
      )
        return page.close(1008);
      if (listening.size >= SHARED_LINES) return page.close(1008);
      const cursor = after ?? store.read((tx) => tx.events.last());
      const events = live.follow(who, wanted.data, cursor)[Symbol.asyncIterator]();
      const stop = () => void events.return?.();
      listening.set(id, stop);
      tell({ id, cursor });
      void (async () => {
        for (
          let next = await events.next();
          !next.done && listening.get(id) === stop;
          next = await events.next()
        )
          tell({ id, event: next.value });
      })().catch(() => page.terminate());
    });
    beat();
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Uint8Array): Promise<void> {
    const request = requestOf(req, null);
    const path = new URL(request.url).pathname;
    if (path === LIVE_PATH) {
      const { sameOrigin, cookie, recheck } = proofOf(
        request,
        req.socket.remoteAddress ?? "unknown",
      );
      const caller = recheck(false);
      if (!sameOrigin || !cookie || !caller.ok)
        return void socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      return liveSockets.handleUpgrade(req, socket, head, (page) =>
        shareLive(page, caller.value, () => recheck(false).ok),
      );
    }
    const found = path.startsWith(TERMINALS)
      ? await terminalOf(request, req.socket.remoteAddress ?? "unknown")
      : { refused: noSuch() };
    if ("refused" in found) {
      // A page can't read why a WebSocket is refused, and would try for ever.
      if (found.over) return sockets.handleUpgrade(req, socket, head, (page) => page.close(OVER));
      const { status } = found.refused;
      return void socket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nconnection: close\r\ncontent-type: application/json\r\n\r\n${await found.refused.text()}`,
      );
    }
    const { terminal, signedIn, isOpen } = found;
    sockets.handleUpgrade(req, socket, head, (page) => {
      let stopBeat = () => {};
      const check = () => {
        if (!signedIn()) page.terminate();
        else if (!isOpen()) page.close(OVER);
      };
      const forget = store.saved(() => {
        if (!isOpen()) page.close(OVER);
      });
      const beat = () => {
        stopBeat = clock.after(BEAT, () => {
          check();
          beat();
        });
      };
      lines.add(check);
      open.add(page);
      page.on("close", () => {
        stopBeat();
        forget();
        lines.delete(check);
        open.delete(page);
      });
      beat();
      relay(page, terminal);
      // It may have ended while the terminal was being opened.
      check();
    });
  }

  /** Only the signed-in owner. A key, and so a program, never. */
  function chatOwner(
    request: Request,
    from: string,
    action: "chat.upload" | "chat.get",
    proof = proofOf(request, from),
  ): Result<Caller> {
    const { bearer, sameOrigin, callerOf } = proof;
    const write = action === "chat.upload";
    if (write && bearer === undefined && !sameOrigin)
      return refuse("not_allowed", "This request came from another address.");
    const caller = callerOf(write);
    if (!caller.ok) return caller;
    if (caller.value.key && caller.value.key.may !== "use_everything") return beyondKey();
    const owner = store.read((tx) => ownerOf(tx)?.id);
    if (accessRules.can(caller.value, action, { ...(owner && { owner }) }) !== "yes")
      return refuse("not_allowed", "You aren't allowed to do this.");
    // Looking at things stays possible while Runvo is locked.
    const locked = write ? services.system.locked() : undefined;
    return locked === undefined ? caller : refuse("locked", `The app is locked: ${locked}`);
  }

  /** The bytes go on as they come. What is refused is still read to its end, or the page would never see the answer. */
  async function receive(req: IncomingMessage, from: string): Promise<Response> {
    const request = requestOf(req, null);
    const parts = req[Symbol.asyncIterator]();
    async function* bytes(): AsyncGenerator<Uint8Array> {
      for (;;) {
        const stop = clock.after(STALL, () => req.destroy());
        const part = await parts.next().finally(stop);
        if (part.done) return;
        yield part.value;
      }
    }
    const id = fileId.safeParse(new URL(request.url).pathname.slice(CHAT_FILES.length));
    const owner = chatOwner(request, from, "chat.upload");
    const result = !owner.ok
      ? owner
      : id.success
        ? await services.chat.receive(id.data, bytes()).catch((error: unknown) => {
            if (req.destroyed && !req.complete)
              return refuse("unavailable", "The connection broke. Try again.");
            throw error;
          })
        : refuse("not_found", "There is no such attachment.");
    // Anybody can get here, so there is an end to it.
    let rest: number = CHAT_LIMITS.file;
    const stop = clock.after(BODY_TIME, () => req.destroy());
    try {
      for await (const part of bytes()) {
        rest -= part.length;
        if (rest < 0) req.destroy();
      }
    } finally {
      stop();
    }
    return answer(result);
  }

  /** Nothing in it ever runs: only the four kinds of pictures are shown, and in a sandbox. */
  function attachment(name: string): Response {
    const id = fileId.safeParse(name);
    const found = id.success
      ? services.chat.file(id.data)
      : refuse("not_found", "There is no such attachment.");
    if (!found.ok) return answer(found);
    const { file, bytes } = found.value;
    return new Response(streamed(bytes), {
      headers: {
        "content-type": file.picture ?? "application/octet-stream",
        "content-disposition": `${file.picture ? "inline" : "attachment"}; filename*=UTF-8''${headerName(file.name)}`,
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin",
        "cache-control": "no-store",
      },
    });
  }

  async function handle(request: Request, from: string): Promise<Response> {
    const url = new URL(request.url);
    if (hooksPath(url.pathname)) return noSuch();
    if (!url.pathname.startsWith("/api/"))
      return request.method === "GET" ? page(pages, url.pathname) : noSuch();
    const proof = proofOf(request, from);
    const { jar, bearer, cookie, sameOrigin, callerOf, recheck } = proof;

    if (bearer !== undefined && url.pathname !== "/api/notification.desktop_read") {
      const caller = callerOf(false);
      if (listener === "public_app" && !caller.ok) return answer(caller);
      if (caller.ok && caller.value.key?.may === "desktop_notifications")
        return answer(refuse("not_allowed", "This key only reads desktop notifications."));
    }
    if (url.pathname === LIVE_PATH) {
      const caller = callerOf(false);
      if (!caller.ok) return answer(caller);
      const wanted = topics.safeParse(parse(url.searchParams.get("topics") ?? "[]"));
      const after = url.searchParams.get("after");
      if (!wanted.success || (after !== null && !/^\d+$/.test(after)))
        return answer(refuse("invalid", "This request isn't right."));
      const cursor = after === null ? store.read((tx) => tx.events.last()) : Number(after);
      const events = live.follow(caller.value, wanted.data, cursor);
      return stream(events[Symbol.asyncIterator](), () => recheck(false).ok, clock, cursor);
    }
    const workspace = /^\/api\/workspace\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && workspace?.[1] && workspace[2]) {
      const caller = callerOf(false);
      if (!caller.ok) return answer(caller);
      const result = services.runs.workspace(caller.value, workspace[1], workspace[2]);
      if (!result.ok) return answer(result);
      const chunks = result.value[Symbol.asyncIterator]();
      const first = await chunks.next().catch(() => undefined);
      if (!first || first.done)
        return answer(refuse("unavailable", "The workspace could not be read."));
      let initial: string | undefined = first.value;
      const body = new ReadableStream<Uint8Array>({
        async pull(out) {
          if (initial !== undefined) {
            out.enqueue(Buffer.from(initial, "base64"));
            initial = undefined;
            return;
          }
          const part = await chunks.next();
          if (part.done) out.close();
          else out.enqueue(Buffer.from(part.value, "base64"));
        },
        cancel: () => void chunks.return?.(),
      });
      return new Response(body, {
        headers: {
          "content-type": "application/x-tar",
          "content-disposition": `attachment; filename="workspace-${workspace[2]}.tar"`,
          "cache-control": "no-store",
        },
      });
    }
    if (request.method === "GET" && url.pathname.startsWith(CHAT_FILES)) {
      const owner = chatOwner(request, from, "chat.get", proof);
      return owner.ok ? attachment(url.pathname.slice(CHAT_FILES.length)) : answer(owner);
    }
    if (url.pathname.startsWith("/api/files/")) {
      const caller = callerOf(false);
      if (!caller.ok) return answer(caller);
      return download(caller.value, url.pathname.slice("/api/files/".length));
    }
    if (url.pathname.startsWith(TERMINALS)) {
      const found = await terminalOf(request, from, proof);
      if ("refused" in found) return found.refused;
      found.terminal.close();
      return answer(refuse("invalid", "A terminal needs a WebSocket."));
    }

    const name = url.pathname.slice("/api/".length);
    if (!isAction(name)) return noSuch();
    const secretSubmission = name === "chat.secret_give" || name === "chat.secret_answer";
    const desktopRead = name === "notification.desktop_read";
    const aboutHeaders =
      desktopRead || name === "system.about" || secretSubmission || name === "chat.secret_inbox"
        ? { "cache-control": "no-store" }
        : undefined;
    const operation = request.headers.has(OPERATION_HEADER);
    if (operation && (name === "person.sign_in" || name === "person.set_up"))
      return answer(refuse("not_allowed", "The owner signs in or sets up Runvo in the app."));
    const write = !READS.includes(name);
    const hasBody =
      write || ((operation || BODY_READS.includes(name)) && request.method === "POST");
    if (request.method !== (hasBody ? "POST" : "GET")) return noSuch();
    const body = hasBody
      ? parse(await request.text())
      : { input: parse(url.searchParams.get("input")) };
    if (typeof body !== "object" || body === null || !("input" in body))
      return answer(refuse("invalid", "This request can't be read."), aboutHeaders);
    const id =
      "request" in body && typeof body.request === "string" && body.request.length <= 100
        ? (body.request as RequestId)
        : undefined;

    if (name === "person.sign_in" || name === "person.set_up") {
      if (!sameOrigin) return wrongOrigin();
      const proof = inputs[name].safeParse(body.input);
      if (!proof.success)
        return answer(
          refuse(
            "invalid",
            name === "person.sign_in"
              ? "Give your password."
              : "Give the setup code, a name and a password of at least 12 characters.",
          ),
        );
      const opened = await people.open(proof.data, listener, from);
      return opened.ok
        ? answer(ok(null), { "set-cookie": jar.set(opened.value.cookie, opened.value.until) })
        : answer(opened);
    }

    if (write && cookie && !sameOrigin) return wrongOrigin();
    const caller = bearer !== undefined || cookie ? callerOf(write) : undefined;
    // Anybody may ask for the status, also with a cookie or key that no longer counts.
    if (caller && !caller.ok && name !== "system.status") return answer(caller, aboutHeaders);
    const who: Visitor = {
      listener,
      address: from,
      ...(operation && { operation: { confirm: "confirm" in body ? body.confirm : undefined } }),
      ...(caller?.ok && { caller: caller.value, ...(cookie && { session: cookie }) }),
    };
    if (name === "knowledge.export") {
      const result = await door.handle(who, name, body.input, id);
      const headers = { "cache-control": "no-store" };
      if (!result.ok) return answer(result, headers);
      const chunks = result.value.values();
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(out) {
            const next = chunks.next();
            if (next.done) out.close();
            else out.enqueue(next.value);
          },
        }),
        {
          headers: {
            ...headers,
            "content-type": "application/zip",
            "content-disposition": 'attachment; filename="knowledge.zip"',
          },
        },
      );
    }
    const result = await door.handle(who, name, body.input, id);
    if (result.ok && (name === "person.sign_out" || name === "person.revoke_key")) checkLines();
    if (name === "system.status") return answer(result, { [LIVE_SHARED]: "1" });
    if (name === "trigger.save" || name === "trigger.text_review")
      return answer(result, { "cache-control": "no-store" });
    if (name !== "person.sign_out" || !result.ok) return answer(result, aboutHeaders);
    return answer(result, { "set-cookie": jar.set("", 0) });
  }

  function download(who: Caller, file: string): Response {
    const id = fileId.safeParse(file);
    const { artifact, project, pipeline, owner, trust } = store.read((tx) => {
      const found = id.success ? tx.table("artifacts").get(id.data) : undefined;
      const run = found && tx.table("runs").get(found.run);
      return {
        artifact: found,
        project: run?.project,
        pipeline: run?.pipeline,
        owner: ownerOf(tx)?.id,
        trust: run?.trust,
      };
    });
    if (!artifact || artifact.removedAt !== undefined)
      return answer(
        who.key && (who.key.projects !== "all" || who.key.pipelines)
          ? beyondKey()
          : refuse("not_found", "There is no such file."),
      );
    if (trust !== "trusted" && who.key?.may === "use_everything") return answer(beyondKey());
    if (trust === "untrusted" && (who.key || (who.entry !== "app" && who.entry !== "public_app")))
      return answer(beyondKey());
    if (
      accessRules.can(who, "run.files", {
        ...(owner && { owner }),
        ...(project && { project }),
        ...(pipeline && { pipeline }),
      }) !== "yes"
    )
      return answer(
        who.key ? beyondKey() : refuse("not_allowed", "You aren't allowed to do this."),
      );
    return new Response(streamed(files.read(artifact.id)), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename*=UTF-8''${headerName(artifact.name)}`,
        "cache-control": "no-store",
      },
    });
  }

  async function incoming(req: IncomingMessage, out: ServerResponse): Promise<void> {
    let response: Response;
    let path = "";
    try {
      path = req.url?.split("?")[0] ?? "/";
      if (hooksPath(new URL(path, "http://localhost").pathname)) {
        response = noSuch();
        response.headers.set("connection", "close");
      } else if (req.method === "PUT" && path.startsWith(CHAT_FILES))
        response = await receive(req, req.socket.remoteAddress ?? "unknown");
      else {
        const stop =
          req.headers["transfer-encoding"] || Number(req.headers["content-length"])
            ? clock.after(BODY_TIME, () => req.complete || req.destroy())
            : undefined;
        const body = req.method === "POST" ? await bodyOf(req).finally(stop) : null;
        if (body === tooLarge) response = answer(refuse("invalid", "This request is too large."));
        else if (req.method === "POST" && body === null)
          response = answer(refuse("invalid", "This request must be UTF-8 text."));
        else response = await handle(requestOf(req, body), req.socket.remoteAddress ?? "unknown");
      }
    } catch (error) {
      if (path === "/api/chat.secret_give" || path === "/api/chat.secret_answer")
        console.error(path, "Secret submission failed.");
      else console.error(path, error instanceof Error ? error.message : "unknown error");
      response = answer(refuse("unavailable", "Something went wrong. Try again."));
    }
    for (const [header, value] of Object.entries(SECURITY))
      if (!response.headers.has(header)) response.headers.set(header, value);
    await send(response, out, clock);
  }

  const server = createServer((req, out) => void incoming(req, out).catch(() => out.destroy()));
  server.on(
    "upgrade",
    (req, socket, head) => void upgrade(req, socket, head).catch(() => socket.destroy()),
  );
  // A live line is silent between two beats, longer than the usual wait.
  server.timeout = 0;
  // It would also end an upload that is only slow. `incoming` and `receive` have limits of their own.
  server.requestTimeout = 0;
  await new Promise<void>((listening) => server.listen(port, hostname, listening));
  const at = server.address();
  return {
    port: typeof at === "object" && at ? at.port : port,
    stop() {
      for (const page of open) page.terminate();
      server.close();
      server.closeAllConnections();
    },
  };
}
