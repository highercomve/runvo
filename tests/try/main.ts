import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildApp } from "../design/shots";
import { baseCopy } from "./base";
import { session } from "./session";

const idleMinutes = 15;
const key = Bun.hash(`${process.cwd()}\0${process.env.RUNVO_TRY_SESSION ?? ""}`).toString(16);
const dir = join(tmpdir(), `runvo-try-${process.getuid?.() ?? 0}-${key}`);
const socket = join(dir, "browser.sock");
const log = join(dir, "start.log");
const owner = join(dir, "pid");
const args = Bun.argv.slice(2);
const errorLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] || "Command failed.";

async function serve(kind: string, output: string) {
  const pages = join(dir, "pages");
  try {
    await buildApp(pages);
    const running = await session(pages, kind, output);
    let queue = Promise.resolve();
    let timer: ReturnType<typeof setTimeout>;
    let closing = false;
    const end = async () => {
      if (closing) return;
      closing = true;
      clearTimeout(timer);
      try {
        await running.stop();
      } finally {
        await control.stop();
      }
    };

    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void end(), idleMinutes * 60_000);
    };
    const control = Bun.serve({
      unix: socket,
      idleTimeout: 60,
      async fetch(request) {
        if (request.method === "GET") return new Response(`Started ${kind}`);
        const command: string[] = await request.json();
        const previous = queue;
        const result = previous.then(async () => {
          if (closing) return new Response("Session is stopping.", { status: 409 });
          clearTimeout(timer);
          if (command[0] === "stop") {
            // Respond before shutting down the listener, which waits for this request.
            setTimeout(() => void end(), 0);
            return new Response("Stopped");
          }
          try {
            return new Response(await running.command(command));
          } catch (error) {
            return new Response(errorLine(error), { status: 400 });
          } finally {
            arm();
          }
        });
        queue = result.then(() => {});
        return result;
      },
    });
    arm();
    process.once("SIGTERM", () => void end());
    process.once("SIGINT", () => void end());
    await new Promise<void>((done) => {
      control.unref();
      process.once("beforeExit", () => done());
    });
  } catch (error) {
    console.error(errorLine(error));
    await Bun.write(join(dir, "failed"), errorLine(error));
    return;
  }
  await rm(dir, { recursive: true, force: true });
}

async function call(command?: string[]) {
  return fetch("http://localhost", {
    unix: socket,
    ...(command && { method: "POST", body: JSON.stringify(command) }),
  }).catch(() => undefined);
}

/** Removes what a session left behind that was killed. Returns whether there was one. */
async function clearDead() {
  const made = await stat(dir).catch(() => undefined);
  if (!made) return false;
  const pid = Number(
    await Bun.file(owner)
      .text()
      .catch(() => ""),
  );
  // Whoever starts one writes the number a moment after making the folder.
  if (!pid && Date.now() - made.mtimeMs < 5000) return false;
  if (pid && (await alive(pid))) return false;
  await rm(dir, { recursive: true, force: true });
  return true;
}

async function alive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // The number may belong to another program by now, or to one that has ended and waits to be collected.
  const command = await Bun.file(`/proc/${pid}/cmdline`)
    .text()
    .catch(() => "--serve");
  return command.includes("--serve");
}

async function main() {
  if (args[0] === "start") {
    const at = args.indexOf("--base");
    const base = at < 0 ? undefined : args[at + 1];
    const [kind = "day", ...more] = args
      .slice(1)
      .filter((_, index) => at < 0 || (index + 1 !== at && index !== at));
    if (!["empty", "day", "much"].includes(kind) || more.length || (at >= 0 && !base))
      throw Error("Use start [empty|day|much] [--base <commit>].");
    if (await call()) throw Error("A session is already running. Use stop first.");
    await clearDead();
    await mkdir(dir, { mode: 0o700 }).catch(() => {
      throw Error("A session is starting or stopping.");
    });
    let tool = import.meta.path;
    if (base) {
      const copy = join(dir, "base");
      try {
        await baseCopy(base, copy);
      } catch (error) {
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
      tool = join(copy, "tests/try/main.ts");
    }
    const file = openSync(log, "w", 0o600);
    // Pictures of another commit may never take the place of this one's.
    const output = base
      ? join(dir, "pictures")
      : resolve(process.env.RUNVO_TRY_OUTPUT ?? process.env.RUNVO_ARTIFACTS ?? "test-results/try");
    const daemon = spawn(process.execPath, [tool, "--serve", kind, output], {
      detached: true,
      stdio: ["ignore", file, file],
    });
    closeSync(file);
    await Bun.write(owner, String(daemon.pid));
    daemon.unref();
    for (let n = 0; n < 1200; n++) {
      const ready = await call();
      if (ready) return console.log(await ready.text());
      const ended = daemon.exitCode !== null || daemon.signalCode !== null;
      const failure = Bun.file(join(dir, "failed"));
      if (await failure.exists()) {
        const message = await failure.text();
        await rm(dir, { recursive: true, force: true });
        throw Error(message);
      }
      if (ended) break;
      await Bun.sleep(100);
    }
    daemon.kill("SIGKILL");
    const said = (await Bun.file(log).text()).trim().split("\n").at(-1);
    await rm(dir, { recursive: true, force: true });
    throw Error(`The browser session did not start. ${said ?? ""}`);
  }
  const reply = await call(args);
  if (!reply) {
    const died = await clearDead();
    if (died && args[0] === "stop") return console.log("Stopped");
    throw Error(
      died
        ? "The browser session ended unexpectedly. Use bun run try start."
        : "No browser session. Use bun run try start.",
    );
  }
  const text = await reply.text();
  if (!reply.ok) throw Error(text);
  if (args[0] === "stop") {
    for (let n = 0; n < 100 && (await Bun.file(log).exists()); n++) await Bun.sleep(50);
  }
  console.log(text);
}

if (args[0] === "--serve" && args[1] && args[2]) await serve(args[1], args[2]);
else {
  try {
    await main();
  } catch (error) {
    console.error(errorLine(error));
    process.exitCode = 1;
  }
}
