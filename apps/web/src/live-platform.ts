import { LIVE_SHARED, type LiveFrame, pathOf, type Topic } from "@runvo/api";
import type { Platform, StreamItem } from "@runvo/client";
import { browserPlatform } from "@runvo/client/browser";
import type { WorkerFollow } from "./live-worker";
// Built this way the worker is a classic script, which every browser with shared workers can run.
import LiveWorker from "./live-worker?sharedworker";

const SESSION_CHANGES = [pathOf("person.sign_in"), pathOf("person.sign_out")];

export function webPlatform(desktop: string | undefined): Platform {
  if (desktop || location.protocol !== "http:") return browserPlatform();
  let offered = false;
  let supported = typeof SharedWorker === "function";
  const platform = browserPlatform((headers) => {
    if (headers.get(LIVE_SHARED) === "1") offered = true;
  });
  const shared = () => supported && offered;
  // Also heard by a hidden tab without a line, and by the worker.
  const sessions =
    typeof BroadcastChannel === "function" ? new BroadcastChannel("runvo-session") : undefined;
  const online = () => platform.online.now() && (shared() || !document.hidden);

  return {
    ...platform,
    async request(path, options) {
      const reply = await platform.request(path, options);
      if (reply.status === 200 && SESSION_CHANGES.includes(new URL(path, location.href).pathname))
        sessions?.postMessage(null);
      return reply;
    },
    online: {
      now: online,
      changed(tell) {
        const network = platform.online.changed(() => tell(online()));
        const visibility = () => {
          if (!shared()) tell(online());
        };
        // "Online" makes the client ask again who is signed in. A shared line is ended by the worker.
        const session = () => {
          if (!shared()) tell(true);
        };
        document.addEventListener("visibilitychange", visibility);
        sessions?.addEventListener("message", session);
        return () => {
          network();
          document.removeEventListener("visibilitychange", visibility);
          sessions?.removeEventListener("message", session);
        };
      },
    },
    stream(path, after) {
      if (!shared()) return platform.stream(path, after);
      const url = new URL(path, location.href);
      let worker: SharedWorker;
      try {
        worker = new LiveWorker();
      } catch {
        supported = false;
        return document.hidden
          ? { async *[Symbol.asyncIterator]() {} }
          : platform.stream(path, after);
      }
      const { port } = worker;
      let stop = () => {};
      const data = new ReadableStream<StreamItem>({
        start(out) {
          let closed = false;
          let unanswered = 0;
          // A worker can disappear without closing its ports, including after a process crash.
          const probe = setInterval(() => {
            if (++unanswered > 2) stop();
            else port.postMessage("ping");
          }, 500);
          stop = () => {
            if (closed) return;
            closed = true;
            clearInterval(probe);
            removeEventListener("pagehide", stop);
            port.postMessage(undefined);
            port.close();
            out.close();
          };
          addEventListener("pagehide", stop);
          // Its script didn't load, as while the server restarts: tried again like a lost line.
          worker.onerror = stop;
          port.addEventListener("close", stop);
          port.onmessage = ({ data }: MessageEvent<LiveFrame | "closed">) => {
            if (closed) return;
            if (data === "closed") return stop();
            unanswered = 0;
            if (data === null) return;
            out.enqueue(
              "cursor" in data
                ? { number: data.cursor, data: "", checkpoint: data.cursor }
                : { number: data.event.number, data: JSON.stringify(data.event) },
            );
          };
          const topics: Topic[] = JSON.parse(url.searchParams.get("topics") ?? "[]");
          port.postMessage({ path: url.pathname, topics, after } satisfies WorkerFollow);
        },
      });
      const reader = data.getReader();
      return {
        [Symbol.asyncIterator]: () => ({
          async next() {
            const next = await reader.read();
            return next.done ? { done: true, value: undefined } : next;
          },
          async return() {
            stop();
            return { done: true, value: undefined };
          },
        }),
      };
    },
  };
}
