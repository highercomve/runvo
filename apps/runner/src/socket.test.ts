import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SKILL_FILE_BYTES } from "@runvo/core";
import { fakeBackend } from "@runvo/fakes";
import { type LaunchSpec, SKILL_LAUNCH_TYPE } from "@runvo/protocol";
import { serve } from "./socket";

const folder = mkdtempSync(join(tmpdir(), "runvo-socket-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const me = process.getuid?.() ?? -1;
const execution = Bun.randomUUIDv7();

const post = (path: string, request: string, body: unknown, signal?: AbortSignal) =>
  fetch(`http://runner/${request}`, {
    unix: path,
    method: "POST",
    body: JSON.stringify(body),
    ...(signal && { signal }),
  });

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
  expect(await (await post(path, "stop", [execution, "stopped"])).json()).toEqual({
    confirmed: true,
  });
  expect(await (await post(path, "inspect", [Bun.randomUUIDv7()])).json()).toBeNull();
  const wrong = await post(path, "launch", [{ image: "secret-looking-text" }]);
  expect(wrong.status).toBe(400);
  expect(await wrong.text()).not.toContain("secret-looking-text");
  expect((await post(path, "toString", [])).status).toBe(404);
  expect((await fetch("http://runner/list", { unix: path })).status).toBe(404);
  const nobody = Bun.randomUUIDv7();
  const unknown = await post(path, "collect", [nobody]);
  expect([unknown.status, await unknown.json()]).toEqual([
    500,
    { error: `unknown execution ${nobody}` },
  ]);
  socket.close();
});

test("a launch streams one skill at a time and requires the final newline before admission", async () => {
  const path = join(folder, "skills.sock");
  const runner = fakeBackend();
  const socket = await serve(path, runner, [me]);
  try {
    const spec = {
      owner: "run/step",
      epoch: 0,
      execution: Bun.randomUUIDv7(),
      startKey: "started",
      generation: 1,
      kind: "agent",
      image: "agent",
      agent: { agent: "claude", permissions: "allow", callLimit: 10 },
      login: { id: Bun.randomUUIDv7(), folder: "login" },
      env: {},
      secrets: [],
      tools: [],
      files: { from: "none", siblings: {} },
      hosts: [],
      limits: { seconds: 30, cpu: 1, memoryMb: 128, diskMb: 128, logMb: 10 },
    } satisfies Omit<LaunchSpec, "execution" | "login"> & {
      execution: string;
      login: { id: string; folder: string };
    };
    const hash = "a".repeat(64);
    const text = "é".repeat(MAX_SKILL_FILE_BYTES / 2);
    const items = Array.from({ length: 6 }, (_, n) => ({
      name: `skill-${n}`,
      files: Array.from({ length: 4 }, (_, i) => ({ path: `${i}.md`, text })),
    }));
    const launch = (lastNewline: boolean) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const encode = new TextEncoder();
          controller.enqueue(encode.encode(`${JSON.stringify([spec, hash])}\n`));
          for (const [index, item] of items.entries()) {
            const suffix = lastNewline || index < items.length - 1 ? "\n" : "";
            controller.enqueue(encode.encode(JSON.stringify(item) + suffix));
          }
          controller.close();
        },
      });
      return fetch("http://runner/launch", {
        unix: path,
        method: "POST",
        headers: { "content-type": SKILL_LAUNCH_TYPE },
        body,
      });
    };
    expect((await launch(false)).status).toBe(400);
    expect(runner.executions.size).toBe(0);
    expect(await (await launch(true)).json()).toMatchObject({ admitted: true });
    expect([...runner.executions.values()][0]?.spec.skills).toEqual({ hash, items });
  } finally {
    socket.close();
  }
});

test("a stream has a line per value, breaks off on a problem, and ends when the reader leaves", async () => {
  const path = join(folder, "stream.sock");
  const { promise: left, resolve: leave } = Promise.withResolvers<string>();
  const line = (position: number, text: string) => ({
    at: 1,
    stream: "out" as const,
    text,
    position,
  });
  const runner = {
    ...fakeBackend(),
    read_log: (_: unknown, from: number) => ({
      [Symbol.asyncIterator]() {
        let position = from;
        return {
          async next() {
            if (from === 1 && position > 1) throw new Error("Docker is gone");
            if (from === 2 && position > 2) await Bun.sleep(60_000);
            return position > 2
              ? { done: true as const, value: undefined }
              : { done: false as const, value: line(position++, "a\nb") };
          },
          async return() {
            leave("left");
            return { done: true as const, value: undefined };
          },
        };
      },
    }),
  };
  const socket = await serve(path, Object.assign(fakeBackend(), { read_log: runner.read_log }), [
    me,
  ]);
  const whole = await (await post(path, "read_log", [execution, 0])).text();
  expect(
    whole
      .trim()
      .split("\n")
      .map((text) => JSON.parse(text)),
  ).toEqual([line(0, "a\nb"), line(1, "a\nb"), line(2, "a\nb")]);
  await expect(
    post(path, "read_log", [execution, 1]).then((answer) => answer.text()),
  ).rejects.toThrow();
  const reading = new AbortController();
  const answer = await post(path, "read_log", [execution, 2], reading.signal);
  await answer.body?.getReader().read();
  reading.abort();
  expect(await Promise.race([left, Bun.sleep(3000).then(() => "still reading")])).toBe("left");
  socket.close();
});

test("sign-in output is streamed and keys and size go to the same execution", async () => {
  const path = join(folder, "sign-in.sock");
  const keys = Promise.withResolvers<string>();
  const size = Promise.withResolvers<number[]>();
  const closed = Promise.withResolvers<void>();
  const socket = await serve(
    path,
    Object.assign(fakeBackend(), {
      async open_terminal(which: string) {
        if (which !== execution) throw new Error("There is no terminal.");
        return {
          output: (async function* () {
            yield Buffer.from("Sign in\r\n");
            await closed.promise;
          })(),
          write: (bytes: Uint8Array) => keys.resolve(Buffer.from(bytes).toString()),
          resize: (columns: number, rows: number) => size.resolve([columns, rows]),
          close: () => {},
        };
      },
    }),
    [me],
  );
  const reading = new AbortController();
  try {
    const answer = await post(path, "open_terminal", [execution], reading.signal);
    const piece = await answer.body?.getReader().read();
    expect(Buffer.from(piece?.value ?? []).toString()).toBe("Sign in\r\n");
    expect(
      (
        await post(path, "terminal_input", [
          execution,
          { keys: Buffer.from("go\n").toString("base64") },
        ])
      ).status,
    ).toBe(200);
    expect(await keys.promise).toBe("go\n");
    expect(
      (await post(path, "terminal_input", [execution, { columns: 80, rows: 24 }])).status,
    ).toBe(200);
    expect(await size.promise).toEqual([80, 24]);
  } finally {
    closed.resolve();
    reading.abort();
    socket.close();
  }
});

test("opening the socket never changes the rights of files that are made meanwhile", async () => {
  const path = join(folder, "rights.sock");
  const umask = spyOn(process, "umask");
  const socket = await serve(path, fakeBackend(), [me]);
  expect(umask).not.toHaveBeenCalled();
  expect(statSync(path).mode & 0o777).toBe(0o660);
  socket.close();
  umask.mockRestore();
});
