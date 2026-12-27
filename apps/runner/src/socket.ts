import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer as createWeb, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION, type RunnerRequests, runnerInputs, STREAMS } from "@runvo/protocol";
import { callerOf } from "./caller";

const LARGEST = 4 * 1024 * 1024;
const isRequest = (name: string): name is keyof RunnerRequests => Object.hasOwn(runnerInputs, name);

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const pieces: Uint8Array[] = [];
  let size = 0;
  for await (const piece of request) {
    size += piece.length;
    if (size > LARGEST) return undefined;
    pieces.push(piece);
  }
  try {
    return JSON.parse(Buffer.concat(pieces).toString("utf8"));
  } catch {
    return undefined;
  }
}
async function answer(request: IncomingMessage, response: ServerResponse, runner: RunnerRequests): Promise<void> {
  const reply = (status: number, value: unknown) => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value ?? null));
  const name = (request.url ?? "").slice(1);
  if (request.method !== "POST" || !isRequest(name)) return reply(404, { error: "There is no such request." });
  const callerVersion = request.headers[RUNNER_PROTOCOL_HEADER];
  if (typeof callerVersion === "string" && callerVersion !== String(RUNNER_PROTOCOL_VERSION) && name === "launch") {
    return reply(409, { error: "The parts of Runvo have different versions. Run ./start again." });
  }
  const input = runnerInputs[name].safeParse(await bodyOf(request));
  if (!input.success) return reply(400, { error: `Wrong parameters: ${input.error.issues.map((issue) => `${issue.path.join(".")} ${issue.code}`).join(", ")}` });
  try {
    // The parameters were just checked with the schema of exactly this request.
    const work: unknown = Reflect.get(runner, name);
    if (typeof work !== "function") throw new Error("This request can't be answered.");
    const result: unknown = work.call(runner, ...input.data);
    if (STREAMS.includes(name)) await stream(result, response);
    else reply(200, await result);
  } catch (error) {
    // A cut connection is the only way to say that lines are missing. Bun's own web server ends such a stream as if it were whole, so this is Node's.
    if (response.headersSent) response.destroy();
    else reply(500, { error: error instanceof Error ? error.message : "Something went wrong." });
  }
}
const isStream = (value: unknown): value is AsyncIterable<unknown> => typeof value === "object" && value !== null && Symbol.asyncIterator in value;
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
  // Whoever reads a quiet log learns soon that it is being read; a problem at the beginning is still a normal answer.
  const soon = setTimeout(() => response.flushHeaders(), 100);
  try {
    for (;;) {
      const { done, value } = await reading.next();
      if (response.destroyed) return;
      if (done) return void response.end();
      if (!response.write(`${JSON.stringify(value)}\n`)) await Promise.race([new Promise((ready) => response.once("drain", ready)), left]);
    }
  } finally {
    clearTimeout(soon);
  }
}

const listen = (server: Server, path: string) => new Promise<void>((ready, failed) => server.once("error", failed).listen(path, ready));
/** The runner's socket. Only `callers` get an answer: the file's rights keep others away, and the kernel says who it is. */
export async function serve(path: string, runner: RunnerRequests, callers: number[]): Promise<{ close(): void }> {
  // Bun doesn't tell a web server who is calling. So it listens in a folder that only the runner can enter, and only checked connections are passed on.
  const folder = `${path}.inside`;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { mode: 0o700 });
  const inside = join(folder, "http.sock");
  const web = createWeb((request, response) => void answer(request, response, runner).catch(() => response.destroy()));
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
  rmSync(path, { force: true });
  const before = process.umask(0o117);
  await listen(door, path);
  process.umask(before);
  chmodSync(path, 0o660);
  return {
    close() {
      door.close();
      web.close();
      web.closeAllConnections();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
function fdOf(socket: Socket): number {
  const handle: unknown = Reflect.get(socket, "_handle");
  const fd: unknown = typeof handle === "object" && handle !== null ? Reflect.get(handle, "fd") : undefined;
  return typeof fd === "number" ? fd : -1;
}
