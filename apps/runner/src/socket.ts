import { chmodSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createServer as createWeb, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { MAX_SKILL_BYTES, MAX_SKILLS } from "@runvo/core";
import {
  RUNNER_PROTOCOL_HEADER,
  RUNNER_PROTOCOL_VERSION,
  type RunnerRequests,
  runnerInputs,
  SKILL_LAUNCH_TYPE,
  STREAMS,
  sharedSkill,
  type Terminal,
} from "@runvo/protocol";
import { callerOf } from "./caller";

const LARGEST = 4 * 1024 * 1024;
const isRequest = (name: string): name is keyof RunnerRequests => Object.hasOwn(runnerInputs, name);

const LARGEST_LAUNCH = 12 * 1024 * 1024;

async function bodyOf(request: IncomingMessage, limit = LARGEST): Promise<unknown> {
  const pieces: Uint8Array[] = [];
  let size = 0;
  for await (const piece of request) {
    size += piece.length;
    if (size > limit) return undefined;
    pieces.push(piece);
  }
  try {
    return JSON.parse(Buffer.concat(pieces).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** One line for the launch and its hash, followed by one line per skill. */
async function skillLaunch(request: IncomingMessage): Promise<unknown> {
  const lines: unknown[] = [];
  let pieces: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes: Buffer = chunk;
    for (let start = 0; start < bytes.length; ) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      size += end - start;
      if (size > (lines.length ? LARGEST : LARGEST_LAUNCH) || lines.length > MAX_SKILLS)
        return undefined;
      pieces.push(bytes.subarray(start, end));
      if (newline < 0) break;
      try {
        const line: unknown = JSON.parse(Buffer.concat(pieces, size).toString("utf8"));
        if (lines.length) {
          const item = sharedSkill.safeParse(line);
          if (
            !item.success ||
            item.data.files.reduce((bytes, { text }) => bytes + Buffer.byteLength(text), 0) >
              MAX_SKILL_BYTES
          )
            return undefined;
        }
        lines.push(line);
      } catch {
        return undefined;
      }
      pieces = [];
      size = 0;
      start = end + 1;
    }
  }
  const [header, ...items] = lines;
  if (size || !Array.isArray(header) || header.length !== 2) return undefined;
  const [spec, hash] = header;
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) return undefined;
  return [{ ...spec, skills: { hash, items } }];
}

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  runner: RunnerRequests,
): Promise<void> {
  const reply = (status: number, value: unknown) =>
    void response
      .writeHead(status, { "content-type": "application/json" })
      .end(JSON.stringify(value ?? null));
  const name = (request.url ?? "").slice(1);
  if (request.method === "POST" && name === "terminal_input") {
    try {
      const body = await bodyOf(request);
      if (!Array.isArray(body)) return reply(400, { error: "Wrong terminal input." });
      const execution = runnerInputs.open_terminal.safeParse(body.slice(0, 1));
      const action: unknown = body[1];
      if (!execution.success || typeof action !== "object" || action === null)
        return reply(400, { error: "Wrong terminal input." });
      const terminal = await runner.open_terminal(...execution.data);
      try {
        if ("keys" in action && typeof action.keys === "string" && action.keys.length <= 350_000)
          terminal.write(Buffer.from(action.keys, "base64"));
        else if (
          "columns" in action &&
          "rows" in action &&
          typeof action.columns === "number" &&
          typeof action.rows === "number"
        )
          terminal.resize(action.columns, action.rows);
        else return reply(400, { error: "Wrong terminal input." });
      } finally {
        terminal.close();
      }
      return reply(200, null);
    } catch {
      return reply(410, { error: "The sign-in terminal is no longer available." });
    }
  }
  if (request.method !== "POST" || !isRequest(name))
    return reply(404, { error: "There is no such request." });
  const callerVersion = request.headers[RUNNER_PROTOCOL_HEADER];
  if (
    typeof callerVersion === "string" &&
    callerVersion !== String(RUNNER_PROTOCOL_VERSION) &&
    name === "launch"
  ) {
    return reply(409, { error: "The parts of Runvo have different versions. Run ./start again." });
  }
  const body =
    name === "launch" && request.headers["content-type"] === SKILL_LAUNCH_TYPE
      ? await skillLaunch(request)
      : await bodyOf(request, name === "launch" ? LARGEST_LAUNCH : LARGEST);
  const input = runnerInputs[name].safeParse(body);
  if (!input.success)
    return reply(400, {
      error: `Wrong parameters: ${input.error.issues.map((issue) => `${issue.path.join(".")} ${issue.code}`).join(", ")}`,
    });
  try {
    if (name === "open_terminal") {
      const terminalInput = runnerInputs.open_terminal.parse(input.data);
      await terminalOutput(await runner.open_terminal(...terminalInput), response);
      return;
    }
    // The parameters were just checked with the schema of exactly this request.
    const work: unknown = Reflect.get(runner, name);
    if (typeof work !== "function") throw new Error("This request can't be answered.");
    const result: unknown = work.call(runner, ...input.data);
    if (STREAMS.includes(name)) await stream(result, response);
    else reply(200, await result);
  } catch (error) {
    // A cut connection is the only way to say that lines are missing. Bun's own web server ends
    // such a stream as if it were whole, so this is Node's.
    if (response.headersSent) response.destroy();
    else reply(500, { error: error instanceof Error ? error.message : "Something went wrong." });
  }
}

async function terminalOutput(terminal: Terminal, response: ServerResponse): Promise<void> {
  const left = Promise.withResolvers<void>();
  response.once("close", () => {
    terminal.close();
    left.resolve();
  });
  response.writeHead(200, { "content-type": "application/octet-stream" }).flushHeaders();
  try {
    for await (const chunk of terminal.output) {
      if (response.destroyed) break;
      if (!response.write(chunk))
        await Promise.race([new Promise((ready) => response.once("drain", ready)), left.promise]);
    }
    if (!response.destroyed) response.end();
  } finally {
    terminal.close();
  }
}

const isStream = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value;

/** One JSON value per line. */
async function stream(values: unknown, response: ServerResponse): Promise<void> {
  if (!isStream(values)) throw new Error("This request can't be answered.");
  const reading = values[Symbol.asyncIterator]();
  const { promise: left, resolve: leave } = Promise.withResolvers<void>();
  response.once("close", () => {
    leave();
    void reading.return?.();
  });
  response.setHeader("content-type", "application/x-ndjson");
  // Whoever reads a quiet log learns soon that it is being read; a problem at the beginning is
  // still a normal answer.
  const soon = setTimeout(() => response.flushHeaders(), 100);
  try {
    for (;;) {
      const { done, value } = await reading.next();
      if (response.destroyed) return;
      if (done) return void response.end();
      if (!response.write(`${JSON.stringify(value)}\n`))
        await Promise.race([new Promise((ready) => response.once("drain", ready)), left]);
    }
  } finally {
    clearTimeout(soon);
  }
}

const listen = (server: Server, path: string) =>
  new Promise<void>((ready, failed) => server.once("error", failed).listen(path, ready));

/**
 * The runner's socket. Only `callers` get an answer: the file's rights keep others away, and the
 * kernel says who it is.
 */
export async function serve(
  path: string,
  runner: RunnerRequests,
  callers: number[],
): Promise<{ close(): void }> {
  // Bun doesn't tell a web server who is calling. So it listens in a folder that only the runner
  // can enter, and only checked connections are passed on.
  const folder = `${path}.inside`;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { mode: 0o700 });
  const inside = join(folder, "http.sock");
  const web = createWeb(
    (request, response) => void answer(request, response, runner).catch(() => response.destroy()),
  );
  await listen(web, inside);
  const door = createServer((caller) => {
    const user = callerOf(fdOf(caller));
    if (user === undefined || !callers.includes(user)) return caller.destroy();
    const passed = connect(inside);
    for (const [one, other] of [
      [caller, passed],
      [passed, caller],
    ] as const) {
      one.pipe(other);
      one.on("error", () => other.destroy());
      one.on("close", () => other.destroy());
    }
  });
  // It gets its rights before anybody can reach it. A umask would also count for every file that is
  // made meanwhile.
  const hidden = join(folder, "door.sock");
  await listen(door, hidden);
  chmodSync(hidden, 0o660);
  renameSync(hidden, path);
  return {
    close() {
      door.close();
      rmSync(path, { force: true });
      web.close();
      web.closeAllConnections();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

function fdOf(socket: Socket): number {
  const handle: unknown = Reflect.get(socket, "_handle");
  const fd: unknown =
    typeof handle === "object" && handle !== null ? Reflect.get(handle, "fd") : undefined;
  return typeof fd === "number" ? fd : -1;
}
