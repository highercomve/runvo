import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { type DesktopNotice, readDesktopNotifications } from "@runvo/client";

const POLL = 20_000;
const RETRY = 2_000;
const MAX_RETRY = 120_000;
const ACTIVATION = 120_000;
const MINUTE = 60_000;
const START = "0000000000000000";
const ALLOWED =
  /^\/(?:inbox(?:\?(?:ask|group)=[\da-f-]+)?|backups|runs\/[\da-f-]+|chat\?conversation=[\da-f-]+)$/i;
export const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");

export function runvoOrigin(address: string) {
  const url = URL.parse(address);
  if (
    url &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password
  )
    return url.origin;
}

export function notificationUrl(origin: string, path: unknown) {
  if (typeof path !== "string" || !ALLOWED.test(path) || /\s/.test(path)) return;
  return new URL(path, origin).href;
}

type Receipt = { tag: string; at: number };
type Registration = {
  origin: string;
  id: string;
  key: string;
  after?: string;
  pendingUntil?: number;
  receipts?: Receipt[];
};
const registration = (origin: string): Registration => ({
  origin,
  id: randomUUID(),
  key: "runvo_" + randomBytes(32).toString("hex"),
});

const receipt = (value: unknown): value is Receipt =>
  typeof value === "object" &&
  value !== null &&
  "tag" in value &&
  typeof value.tag === "string" &&
  /^\d{16}$/.test(value.tag) &&
  "at" in value &&
  typeof value.at === "number" &&
  Number.isFinite(value.at);

export function loadRegistration(file: string, origin: string): Registration | undefined {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        info.size > 16_384 ||
        (info.mode & 0o777) !== 0o600 ||
        (process.getuid && info.uid !== process.getuid())
      )
        return;
      const saved: unknown = JSON.parse(readFileSync(fd, "utf8"));
      if (
        saved &&
        typeof saved === "object" &&
        "origin" in saved &&
        saved.origin === origin &&
        "id" in saved &&
        typeof saved.id === "string" &&
        /^[\da-f-]{36}$/.test(saved.id) &&
        "key" in saved &&
        typeof saved.key === "string" &&
        /^runvo_[a-f\d]{64}$/.test(saved.key) &&
        (!("after" in saved) ||
          (typeof saved.after === "string" && /^\d{16}$/.test(saved.after))) &&
        (!("pendingUntil" in saved) ||
          (typeof saved.pendingUntil === "number" && Number.isFinite(saved.pendingUntil)))
      )
        return {
          origin,
          id: saved.id,
          key: saved.key,
          after: "after" in saved && typeof saved.after === "string" ? saved.after : undefined,
          pendingUntil:
            "pendingUntil" in saved && typeof saved.pendingUntil === "number"
              ? saved.pendingUntil
              : undefined,
          receipts:
            "receipts" in saved && Array.isArray(saved.receipts)
              ? saved.receipts.filter(receipt).slice(-256)
              : undefined,
        };
    } finally {
      closeSync(fd);
    }
  } catch {
    // An unreadable or invalid file can't authorize a connection.
  }
}

export function saveRegistration(file: string, saved: Registration) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, JSON.stringify(saved));
    fsyncSync(fd);
    renameSync(temporary, file);
  } finally {
    closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

export function desktopNotifications(
  origin: string,
  file: string,
  show: (notice: DesktopNotice) => void | Promise<void>,
  changed: () => void,
  request: (url: URL, init: RequestInit) => Promise<Response> = fetch,
  later = (work: () => void, wait: number) => {
    const timer = setTimeout(work, wait);
    return () => clearTimeout(timer);
  },
) {
  const existing = loadRegistration(file, origin);
  let saved = existing ?? registration(origin);
  if (!existing) saveRegistration(file, saved);
  let waiting = () => {};
  let reading = false;
  let closed = false;
  let wakeRequested = false;
  let retry = RETRY;
  let nextRead = 0;
  let delivered: { notice: Receipt; summary: boolean } | undefined;
  const stop = new AbortController();

  function save(next: Registration) {
    saveRegistration(file, next);
    saved = next;
  }

  function checkpoint(after: string) {
    if (saved.after === undefined || after > saved.after || saved.pendingUntil !== undefined) {
      const position = saved.after && saved.after > after ? saved.after : after;
      const receipts = saved.receipts?.filter(
        ({ tag, at }) => tag > position || Date.now() - at < MINUTE,
      );
      save({ ...saved, after: position, pendingUntil: undefined, receipts });
    }
  }

  function acknowledge() {
    if (!delivered || closed) return;
    if (delivered.summary) checkpoint(delivered.notice.tag);
    else save({ ...saved, receipts: [...(saved.receipts ?? []), delivered.notice].slice(-256) });
    delivered = undefined;
  }

  async function deliver(notice: DesktopNotice, summary = false) {
    await show(notice);
    delivered = { notice: { tag: notice.tag, at: Date.now() }, summary };
    acknowledge();
  }

  function schedule(delay: number) {
    waiting();
    waiting = later(() => void poll(), delay);
  }

  async function poll() {
    if (reading || closed) return;
    waiting();
    reading = true;
    wakeRequested = false;
    nextRead = performance.now() + RETRY;
    let delay: number | undefined;
    try {
      acknowledge();
      const seen = new Set(
        saved.receipts?.filter(({ tag }) => tag > (saved.after ?? START)).map(({ tag }) => tag),
      );
      const quiet = saved.receipts
        ?.filter(({ at }) => Date.now() - at < MINUTE)
        .map(({ tag }) => tag);
      const batch = await readDesktopNotifications(
        async (path, init) => {
          const url = new URL(path, origin);
          if (url.origin !== saved.origin) throw new Error("Wrong Runvo address.");
          const response = await request(url, {
            ...init,
            redirect: "error",
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
          });
          return { status: response.status, body: await response.text() };
        },
        saved.key,
        saved.after,
        seen.size ? [...seen] : undefined,
        quiet?.length ? quiet : undefined,
      );
      if (closed) return;
      if (batch.state !== "ready") {
        if (batch.state === "unknown" && (saved.pendingUntil ?? 0) > Date.now())
          throw new Error("The desktop is waiting for approval.");
        save(registration(origin));
        delivered = undefined;
        retry = RETRY;
        wakeRequested = false;
        changed();
        return;
      }
      if (saved.after === undefined || saved.pendingUntil !== undefined)
        checkpoint(saved.after ?? START);
      const messages = batch.messages.filter(
        ({ tag, path }) =>
          tag > (saved.after ?? "") &&
          tag <= batch.through &&
          !seen.has(tag) &&
          notificationUrl(origin, path),
      );
      if (messages.length > 3) {
        await deliver(
          {
            title: "Runvo",
            body: "You have missed notifications. Open Runvo to catch up.",
            path: "/inbox",
            tag: batch.through,
          },
          true,
        );
      } else {
        for (const message of messages) {
          if (closed) return;
          if (seen.has(message.tag)) continue;
          await deliver(message);
          seen.add(message.tag);
        }
      }
      if (closed) return;
      checkpoint(batch.checkpoint);
      retry = RETRY;
      delay = POLL;
    } catch {
      delay = retry;
      retry = Math.min(MAX_RETRY, retry * 2);
    } finally {
      reading = false;
      if (!closed && wakeRequested) schedule(Math.max(0, nextRead - performance.now()));
      else if (!closed && delay !== undefined) schedule(delay);
    }
  }

  function wake() {
    if (closed) return;
    wakeRequested = true;
    if (reading) return;
    const wait = nextRead - performance.now();
    if (wait <= 0) void poll();
    else schedule(wait);
  }

  if (existing?.after !== undefined || existing?.pendingUntil !== undefined) void poll();
  return {
    descriptor: () => ({
      id: saved.id,
      fingerprint: fingerprint(saved.key),
      pending: saved.pendingUntil !== undefined,
    }),
    wake,
    prepare(id: string) {
      if (closed || saved.id !== id) return;
      try {
        save({ ...saved, pendingUntil: Date.now() + ACTIVATION });
      } catch {
        return;
      }
      changed();
      if (!reading && !wakeRequested) {
        wakeRequested = true;
        schedule(RETRY);
      }
    },
    close() {
      closed = true;
      waiting();
      stop.abort();
    },
  };
}

/** Only the configured top-level page sees the per-window capability. It can only wake the feed. */
export function notificationPreload(origin: string, capability: string) {
  return `if (window === window.top && location.origin === ${JSON.stringify(origin)}) {
    const send = window.__electrobunSendToHost;
    Object.defineProperty(window, "runvoDesktopNotifications", { value: {
      wake: () => send?.({ origin: location.origin, capability: ${JSON.stringify(capability)} }),
      prepare: (id) => new Promise((resolve) => {
        const ready = () => {
          if (window.runvoDesktopNotifications.state?.id === id && window.runvoDesktopNotifications.state?.pending) finish(true);
        };
        const finish = (saved) => {
          clearTimeout(timer);
          window.removeEventListener("runvo-desktop-notifications", ready);
          resolve(saved);
        };
        const timer = setTimeout(() => finish(false), 3000);
        window.addEventListener("runvo-desktop-notifications", ready);
        send?.({ origin: location.origin, capability: ${JSON.stringify(capability)}, prepare: id });
      })
    } });
  }`;
}

export function notificationWake(event: unknown, origin: string, capability: string) {
  if (!event || typeof event !== "object" || !("data" in event)) return;
  const data = event.data;
  if (!data || typeof data !== "object" || !("detail" in data)) return;
  const detail = data.detail;
  if (
    !detail ||
    typeof detail !== "object" ||
    !("origin" in detail) ||
    detail.origin !== origin ||
    !("capability" in detail) ||
    detail.capability !== capability
  )
    return;
  return "prepare" in detail && typeof detail.prepare === "string"
    ? { prepare: detail.prepare }
    : {};
}
