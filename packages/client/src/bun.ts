import { chmod, rename } from "node:fs/promises";
import { browserPlatform, bytes, closable, opened } from "./browser";
import { KEY } from "./client";
import type { Platform } from "./interfaces";

/** `keepIn` is a file that only its user can read. */
export const bunPlatform = ({
  server,
  keepIn,
  onMaintenance,
  key,
}: {
  server: string;
  keepIn: string;
  onMaintenance?: () => void;
  key?: string;
}): Platform => {
  const at = (path: string) => new URL(path, server);
  const kept = async (): Promise<Record<string, string>> =>
    (await Bun.file(keepIn).exists()) ? Bun.file(keepIn).json() : {};
  /** Read once: another program may keep a key for another server in the file meanwhile. */
  let own = key === undefined ? undefined : Promise.resolve<string | undefined>(key);
  const ownKey = () => {
    own ??= kept().then((all) => all[KEY]);
    return own;
  };
  /**
   * Streams and sockets get no headers from the client, so the key is added here, only towards our
   * server.
   */
  const proof = async (url: URL): Promise<Record<string, string>> => {
    const key = url.origin === new URL(server).origin ? await ownKey() : undefined;
    return key ? { authorization: `Bearer ${key}` } : {};
  };
  const web = browserPlatform();
  return {
    ...web,
    upload(path, body, headers, sent) {
      const controller = new AbortController();
      const reply = (async () => {
        const file = typeof body === "string" ? new Blob([body]) : body;
        if (!(file instanceof Blob)) throw new Error("Give a file to upload.");
        const response = await fetch(at(path), {
          method: "PUT",
          body: file,
          headers,
          signal: controller.signal,
          redirect: "error",
        });
        sent(file.size);
        return { status: response.status, body: await response.text() };
      })();
      return { reply, stop: () => controller.abort() };
    },
    async request(path, options) {
      for (;;) {
        const response = await fetch(at(path), {
          ...options,
          signal: AbortSignal.timeout(60_000),
          redirect: "error",
        });
        if (
          !onMaintenance ||
          response.status !== 503 ||
          response.headers.get("x-runvo-maintenance") !== "1"
        )
          return { status: response.status, body: await response.text() };
        await response.body?.cancel();
        onMaintenance();
        await Bun.sleep(3000);
      }
    },
    download: (path, headers) => bytes(at(path), headers),
    stream: (path, after) => closable(at(path), () => proof(at(path)), after, onMaintenance),
    async socket(path) {
      const url = at(path);
      url.protocol = url.protocol.replace("http", "ws");
      // Bun's sockets take headers, but the DOM's type of `WebSocket`, which wins here, doesn't say
      // so.
      const socket: WebSocket = Reflect.construct(WebSocket, [
        url,
        { headers: await proof(at(path)) },
      ]);
      return opened(socket);
    },
    keep: {
      get: async (name) => (name === KEY ? ownKey() : (await kept())[name]),
      async set(name, value) {
        if (name === KEY) own = Promise.resolve(value);
        const all = await kept();
        if (value === undefined) delete all[name];
        else all[name] = value;
        const next = `${keepIn}.new`;
        await Bun.write(next, JSON.stringify(all), { mode: 0o600 });
        await chmod(next, 0o600);
        await rename(next, keepIn);
      },
    },
    online: { now: () => true, changed: () => () => {} },
  };
};
