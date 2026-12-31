import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opened } from "./browser";
import { bunPlatform } from "./bun";
import { cases, run } from "./cases.test";
import { testServer } from "./server.test";

const server = testServer();
const folder = await mkdtemp(join(tmpdir(), "runvo-client-"));
const keepIn = join(folder, "keep.json");
const platform = () => bunPlatform({ server: server.url, keepIn });
afterAll(async () => {
  server.stop();
  await rm(folder, { recursive: true });
});

for (const name of Object.keys(cases))
  test(`in Bun: ${name}`, () => run(name, server.url, platform()));

test("the key is kept in a file only its user can read, and goes with the live line", async () => {
  await platform().keep.set("key", "good");
  expect((await stat(keepIn)).mode & 0o777).toBe(0o600);
  const seen: (string | null)[] = [];
  const other = Bun.serve({
    port: 0,
    fetch(request, server) {
      seen.push(request.headers.get("authorization"));
      if (server.upgrade(request)) return undefined;
      return new Response("", { headers: { "content-type": "text/event-stream" } });
    },
    websocket: { message() {} },
  });
  const url = `http://127.0.0.1:${other.port}`;
  for await (const _ of bunPlatform({ server: url, keepIn }).stream("/api/live", undefined));
  // Another server than ours never gets the key.
  for await (const _ of platform().stream(`${url}/api/live`, undefined));
  (await bunPlatform({ server: url, keepIn }).socket("/api/terminals/t1")).close();
  // The same host and port, but not the same scheme, is another origin.
  for await (const _ of bunPlatform({ server: url.replace("http", "https"), keepIn }).stream(
    `${url}/api/live`,
    undefined,
  ));
  other.stop(true);
  expect(seen).toEqual(["Bearer good", null, "Bearer good", null]);
});

test("a client goes on with its own key when another one is kept meanwhile", async () => {
  await platform().keep.set("key", "first");
  const seen: (string | null)[] = [];
  const other = Bun.serve({
    port: 0,
    fetch(request) {
      seen.push(request.headers.get("authorization"));
      return new Response("", { headers: { "content-type": "text/event-stream" } });
    },
  });
  const mine = bunPlatform({ server: `http://127.0.0.1:${other.port}`, keepIn });
  expect(await mine.keep.get("key")).toBe("first");
  await platform().keep.set("key", "second");
  for await (const _ of mine.stream("/api/live", undefined));
  other.stop(true);
  expect(seen).toEqual(["Bearer first"]);
});

test("a socket that closes before it opened is an error", async () => {
  const socket = new WebSocket(`${server.url.replace("http", "ws")}/api/terminals/t1`);
  const waiting = opened(socket);
  socket.dispatchEvent(new CloseEvent("close"));
  await expect(waiting).rejects.toThrow();
});

test("a normal close is the end, a lost line is an error", async () => {
  const other = Bun.serve({
    port: 0,
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("")),
    websocket: {
      open: () => {},
      message: (socket, text) => (text === "end" ? socket.close(1000) : socket.terminate()),
    },
  });
  const ends = async (how: string) => {
    const line = await opened(new WebSocket(`ws://localhost:${other.port}`));
    line.send(how);
    for await (const _ of line.received);
    return "ended";
  };
  try {
    expect(await ends("end")).toBe("ended");
    await expect(ends("lose")).rejects.toThrow("connection lost");
  } finally {
    // Not waited for: Bun never answers after a lost line.
    void other.stop(true);
  }
});
