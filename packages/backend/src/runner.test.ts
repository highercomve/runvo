import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExecutionId, type FileId, id as parseId } from "@runvo/core";
import { launchSpec, SKILL_LAUNCH_TYPE } from "@runvo/protocol";
import { connectRunner } from ".";

let folder = "";
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "runvo-backend-"));
});
afterAll(() => rm(folder, { recursive: true }));
let sockets = 0;
const place = () => join(folder, `${++sockets}.sock`);
const id = "01900000-0000-7000-8000-000000000001" as ExecutionId;

function runner(
  socket: string,
  answer: (path: string, what: unknown) => Response | Promise<Response>,
) {
  return Bun.serve({
    unix: socket,
    fetch: async (request) =>
      answer(`${request.method} ${new URL(request.url).pathname}`, await request.json()),
  });
}

/** Sends the beginning of an answer and then breaks off. */
async function breaking(socket: string, text: string) {
  const open = new Set<Socket>();
  const server = createServer((connection) => {
    open.add(connection);
    connection.on("error", () => {});
    connection.once("data", () =>
      connection.write(
        `HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n${text.length.toString(16)}\r\n${text}\r\n`,
        () => setTimeout(() => connection.destroy(), 20),
      ),
    );
  });
  await new Promise<void>((done) => server.listen(socket, done));
  return () => {
    for (const connection of open) connection.destroy();
    server.close();
  };
}

async function all<T>(from: AsyncIterable<T>): Promise<T[]> {
  const got: T[] = [];
  for await (const one of from) got.push(one);
  return got;
}

test("sends the parameters in order and gives back the answer", async () => {
  const socket = place();
  const asked: unknown[] = [];
  const never = {
    execution: id,
    state: "never_started" as const,
    log: "complete" as const,
    result: "none" as const,
    spool: "complete" as const,
  };
  const server = runner(socket, (path, what) => {
    asked.push([path, what]);
    return Response.json(path.endsWith("inspect") ? never : { confirmed: true });
  });
  const backend = connectRunner(socket);
  expect(await backend.stop(id, "stopped")).toEqual({ confirmed: true });
  expect(await backend.inspect(id)).toEqual(never);
  expect(asked).toEqual([
    ["POST /stop", [id, "stopped"]],
    ["POST /inspect", [id]],
  ]);
  server.stop(true);
});

test("launch sends shared skills as individual frames on the runner socket", async () => {
  const socket = place();
  const spec = launchSpec.parse({
    kind: "agent",
    owner: "run/step",
    epoch: 0,
    execution: id,
    generation: 1,
    startKey: "started",
    image: "agent",
    agent: { agent: "claude", permissions: "allow", callLimit: 10 },
    login: { id, folder: "login" },
    env: {},
    secrets: [],
    tools: [],
    files: { from: "none", siblings: {} },
    hosts: [],
    limits: { seconds: 30, cpu: 1, memoryMb: 128, diskMb: 128, logMb: 10 },
  });
  const hash = "a".repeat(64);
  const items = [{ name: "review", files: [{ path: "SKILL.md", text: "Review the patch." }] }];
  const seen: unknown[] = [];
  const server = Bun.serve({
    unix: socket,
    async fetch(request) {
      seen.push([request.headers.get("content-type"), await request.text()]);
      return Response.json({ admitted: true });
    },
  });
  try {
    const backend = connectRunner(socket);
    expect(await backend.launch(spec)).toEqual({ admitted: true });
    expect(await backend.launch({ ...spec, skills: { hash, items } })).toEqual({ admitted: true });
    expect(seen).toEqual([
      ["application/json", JSON.stringify([spec])],
      [
        SKILL_LAUNCH_TYPE,
        [[spec, hash], ...items].map((line) => `${JSON.stringify(line)}\n`).join(""),
      ],
    ]);
  } finally {
    server.stop(true);
  }
});

test("reads a stream line by line, however it is cut, and as soon as a line is there", async () => {
  const socket = place();
  const lines = [0, 1, 2].map((position) => ({
    at: 1,
    stream: "out",
    text: `line é ${position}`,
    position,
  }));
  const bytes = new TextEncoder().encode(lines.map((line) => JSON.stringify(line)).join("\n"));
  let goOn = () => {};
  const waiting = new Promise<void>((done) => (goOn = done));
  const server = runner(
    socket,
    () =>
      new Response(
        new ReadableStream({
          async start(to) {
            const half = bytes.indexOf(10) + 1;
            to.enqueue(bytes.slice(0, half));
            await waiting;
            for (let i = half; i < bytes.length; i += 7) to.enqueue(bytes.slice(i, i + 7));
            to.close();
          },
        }),
      ),
  );
  const got: unknown[] = [];
  for await (const line of connectRunner(socket).read_log(id, 0)) {
    got.push(line);
    goOn();
  }
  expect(got).toEqual(lines);
  server.stop(true);
});

test("an answer that breaks off is never taken for a whole one", async () => {
  for (const text of ['"aGVsbG8="\n', '"aGVsbG8="\n"aGV']) {
    const socket = place();
    const end = await breaking(socket, text);
    await expect(
      all(connectRunner(socket).read_artifact(id as unknown as FileId)),
    ).rejects.toThrow();
    end();
  }
  const socket = place();
  const end = await breaking(socket, '{"confirmed":');
  await expect(connectRunner(socket).stop(id, "x")).rejects.toThrow("broke off");
  end();
});

test("a refused request and a runner that is away say so in words", async () => {
  const socket = place();
  const backend = connectRunner(socket);
  await expect(backend.usage()).rejects.toThrow("The runner can't be reached.");
  const server = runner(socket, () =>
    Response.json({ error: "no such execution" }, { status: 500 }),
  );
  await expect(backend.collect(id)).rejects.toThrow(
    'The runner answered "collect" with 500: no such execution',
  );
  server.stop(true);
});

test("tells when the runner was lost, and when it is back", async () => {
  const socket = place();
  const backend = connectRunner(socket);
  const told: boolean[] = [];
  const stop = backend.connected((now) => told.push(now));
  await backend.list().catch(() => {});
  await backend.list().catch(() => {});
  expect(told).toEqual([false]);
  const server = runner(socket, () => Response.json({ diskFreeMb: 1, memoryFreeMb: 1 }));
  const end = Date.now() + 8000;
  while (told.length < 2 && Date.now() < end) await Bun.sleep(50);
  expect(told).toEqual([false, true]);
  stop();
  server.stop(true);
}, 10_000);

test("uses the agent socket directly and ends the connection on a broken line", async () => {
  const { mkdir, writeFile, symlink, unlink } = await import("node:fs/promises");
  const root = join(folder, "steps", id);
  await mkdir(root, { recursive: true });
  const path = join(root, "control.sock");
  const token = join(root, "token");
  const fixture = "0".repeat(64);
  await writeFile(token, fixture, { mode: 0o600 });
  const asked: unknown[] = [];
  const server = createServer((line) => {
    let rest = "";
    line.setEncoding("utf8");
    line.on("data", (piece: string) => {
      const lines = (rest + piece).split("\n");
      rest = lines.pop() ?? "";
      for (const record of lines) {
        const message = JSON.parse(record);
        if (message.token !== undefined) {
          asked.push({ after: message.after, authenticated: message.token === fixture });
          line.write('{"event":{"number":');
          line.write('4,"at":10,"is":"ready"}}\n');
        } else {
          asked.push(message);
          line.write('{"answer":{"id":"first","done":');
          line.write("true}}\n");
          setTimeout(() => line.end('{"event":XX}\n'), 30);
        }
      }
    });
  });
  await new Promise<void>((done) => server.listen(path, done));
  try {
    const backend = connectRunner(place());
    const agent = await backend.connect_shim(id);
    await expect(agent.send({ id: "early", do: "message", text: "Wait." })).rejects.toThrow();
    const events = agent.events(3)[Symbol.asyncIterator]();
    expect((await events.next()).value).toEqual({ number: 4, at: 10, is: "ready" });
    const command = { id: "first", do: "message" as const, text: "Go on." };
    expect(await agent.send(command)).toEqual({ done: true });
    await expect(events.next()).rejects.toThrow("agent connection");
    expect(asked).toEqual([{ after: 3, authenticated: true }, command]);
    agent.close();
    await unlink(token);
    await symlink(path, token);
    await expect(backend.connect_shim(id)).rejects.toThrow("agent connection");
  } finally {
    server.close();
  }
});

test("closing terminal output still sends queued keys", async () => {
  const socket = place();
  const got = Promise.withResolvers<unknown>();
  const server = runner(socket, (path, what) => {
    if (path === "POST /terminal_input") {
      got.resolve(what);
      return Response.json(null);
    }
    return new Response(
      new ReadableStream({
        start(to) {
          to.enqueue(Buffer.from("Ready."));
        },
      }),
    );
  });
  try {
    const terminal = await connectRunner(socket).open_terminal(id);
    terminal.write(Buffer.from("fixture\n"));
    terminal.close();
    expect(await Promise.race([got.promise, Bun.sleep(250)])).toEqual([
      id,
      { keys: "Zml4dHVyZQo=" },
    ]);
  } finally {
    server.stop(true);
  }
});

test("opening events lets a command get its answer while a long replay is waiting", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const execution = parseId<"execution">().parse(Bun.randomUUIDv7());
  const root = join(folder, "steps", execution);
  await mkdir(root, { recursive: true });
  const path = join(root, "control.sock");
  await writeFile(join(root, "token"), "0".repeat(64), { mode: 0o600 });
  const server = createServer((line) => {
    let sent = false;
    line.on("error", () => {});
    line.on("data", () => {
      if (sent) return;
      sent = true;
      const records = Array.from({ length: 4500 }, (_, offset) =>
        JSON.stringify({ event: { number: offset + 1, at: 1, is: "ready" } }),
      );
      records.push(JSON.stringify({ answer: { id: "command", done: true } }));
      line.end(`${records.join("\n")}\n`);
    });
  });
  await new Promise<void>((done) => server.listen(path, done));
  try {
    const agent = await connectRunner(place()).connect_shim(execution);
    const events = agent.events(0);
    expect(await agent.send({ id: "command", do: "message", text: "Go on." })).toEqual({
      done: true,
    });
    expect((await all(events)).length).toBe(4500);
    agent.close();
  } finally {
    server.close();
  }
});

test("an older runner gets no GitLab launch or sign-in image request", async () => {
  const socket = place();
  const asked: string[] = [];
  const server = runner(socket, (path) => {
    asked.push(path);
    if (path === "POST /usage")
      return Response.json({ protocolVersion: 3, diskFreeMb: 1000, memoryFreeMb: 1000 });
    return Response.json({ admitted: true });
  });
  try {
    const backend = connectRunner(socket);
    const spec = launchSpec.parse({
      kind: "script",
      owner: "run/step",
      epoch: 1,
      execution: id,
      generation: 1,
      startKey: "started",
      image: `alpine@sha256:${"a".repeat(64)}`,
      script: "true",
      env: {},
      secrets: [],
      tools: [{ tool: "glab", id, folder: "login", host: "gitlab.com" }],
      files: { from: "none", siblings: {} },
      hosts: [],
      limits: { seconds: 10, cpu: 1, memoryMb: 128, diskMb: 128, logMb: 1 },
    });
    expect(await backend.prepare_image("glab", "tool")).toMatchObject({
      ok: false,
      problems: [{ text: "Update the Runvo runner to use the GitLab CLI." }],
    });
    expect(await backend.launch(spec)).toEqual({
      admitted: false,
      why: "tool_unavailable",
      again: true,
    });
    expect(
      await backend.launch({
        ...spec,
        tools: [{ tool: "gh", id: parseId<"login">().parse(id), folder: "login" }],
      }),
    ).toEqual({ admitted: true });
    expect(asked).toEqual(["POST /usage", "POST /usage", "POST /launch"]);
  } finally {
    server.stop(true);
  }
});

test("a footer launch asks about runner support before sending the new field", async () => {
  const asked: string[] = [];
  let supported = false;
  const socket = place();
  const server = runner(socket, (path) => {
    asked.push(path);
    if (path === "POST /usage")
      return Response.json({ protocolVersion: 3, ...(supported && { toolFooters: true }) });
    return Response.json({ admitted: true });
  });
  try {
    const backend = connectRunner(socket);
    const spec = launchSpec.parse({
      kind: "script",
      owner: "run/step",
      epoch: 1,
      execution: id,
      generation: 1,
      startKey: "started",
      image: `alpine@sha256:${"a".repeat(64)}`,
      script: "true",
      env: {},
      secrets: [],
      tools: [{ tool: "gh", id, folder: "login" }],
      files: { from: "none", siblings: {} },
      hosts: [],
      limits: { seconds: 10, cpu: 1, memoryMb: 128, diskMb: 128, logMb: 1 },
    });
    const footer = { line: "Runvo run abcd", comments: true, descriptions: false };
    expect(await backend.launch({ ...spec, footer })).toEqual({
      admitted: false,
      why: "footer_unavailable",
      again: true,
    });
    expect(asked).toEqual(["POST /usage"]);
    expect(await backend.launch(spec)).toEqual({ admitted: true });
    supported = true;
    expect(await backend.launch({ ...spec, footer })).toEqual({ admitted: true });
    expect(asked).toEqual(["POST /usage", "POST /launch", "POST /usage", "POST /launch"]);
  } finally {
    server.stop(true);
  }
});
