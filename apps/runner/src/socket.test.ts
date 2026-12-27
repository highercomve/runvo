import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBackend } from "@runvo/fakes";
import { serve } from "./socket";

const folder = mkdtempSync(join(tmpdir(), "runvo-socket-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const me = process.getuid?.() ?? -1;
const execution = Bun.randomUUIDv7();
const post = (path: string, request: string, body: unknown, signal?: AbortSignal) =>
  fetch(`http://runner/${request}`, { unix: path, method: "POST", body: JSON.stringify(body), ...(signal && { signal }) });

test("only the user of the server gets an answer", async () => {
  const path = join(folder, "caller.sock");
  const stranger = await serve(path, fakeBackend(), [me + 1]);
  await expect(post(path, "list", [])).rejects.toThrow();
  stranger.close();
  const own = await serve(path, fakeBackend(), [me]);
  expect(await (await post(path, "list", [])).json()).toEqual([]);
  expect(statSync(path).mode & 0o777).toBe(0o660);
  own.close();
});
test("requests are checked, problems are answered in words", async () => {
  const path = join(folder, "requests.sock");
  const socket = await serve(path, fakeBackend(), [me]);
  expect(await (await post(path, "stop", [execution, "stopped"])).json()).toEqual({ confirmed: true });
  expect(await (await post(path, "inspect", [Bun.randomUUIDv7()])).json()).toBeNull();
  const wrong = await post(path, "launch", [{ image: "secret-looking-text" }]);
  expect(wrong.status).toBe(400);
  expect(await wrong.text()).not.toContain("secret-looking-text");
  expect((await post(path, "toString", [])).status).toBe(404);
  expect((await fetch("http://runner/list", { unix: path })).status).toBe(404);
  const nobody = Bun.randomUUIDv7();
  const unknown = await post(path, "collect", [nobody]);
  expect([unknown.status, await unknown.json()]).toEqual([500, { error: `unknown execution ${nobody}` }]);
  socket.close();
});
test("a stream has a line per value, breaks off on a problem, and ends when the reader leaves", async () => {
  const path = join(folder, "stream.sock");
  const { promise: left, resolve: leave } = Promise.withResolvers<string>();
  const line = (position: number, text: string) => ({ at: 1, stream: "out" as const, text, position });
  const runner = {
    ...fakeBackend(),
    read_log: (_: unknown, from: number) => ({
      [Symbol.asyncIterator]() {
        let position = from;
        return {
          async next() {
            if (from === 1 && position > 1) throw new Error("Docker is gone");
            if (from === 2 && position > 2) await Bun.sleep(60_000);
            return position > 2 ? { done: true as const, value: undefined } : { done: false as const, value: line(position++, "a\nb") };
          },
          async return() {
            leave("left");
            return { done: true as const, value: undefined };
          },
        };
      },
    }),
  };
  const socket = await serve(path, Object.assign(fakeBackend(), { read_log: runner.read_log }), [me]);
  const whole = await (await post(path, "read_log", [execution, 0])).text();
  expect(
    whole
      .trim()
      .split("\n")
      .map((text) => JSON.parse(text)),
  ).toEqual([line(0, "a\nb"), line(1, "a\nb"), line(2, "a\nb")]);
  await expect(post(path, "read_log", [execution, 1]).then((answer) => answer.text())).rejects.toThrow();
  const reading = new AbortController();
  const answer = await post(path, "read_log", [execution, 2], reading.signal);
  await answer.body?.getReader().read();
  reading.abort();
  expect(await Promise.race([left, Bun.sleep(3000).then(() => "still reading")])).toBe("left");
  socket.close();
});
