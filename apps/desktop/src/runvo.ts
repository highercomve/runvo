import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { version } from "../../../package.json";

type Env = Record<string, string | undefined>;

async function answers(address: string): Promise<boolean> {
  try {
    const response = await fetch(new URL("/api/system.status", address), {
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });
    if (response.status === 503 && response.headers.get("x-runvo-maintenance") === "1") return true;
    const status: unknown = await response.json();
    if (typeof status !== "object" || status === null) return false;
    if (
      response.status === 423 &&
      "ok" in status &&
      status.ok === false &&
      "problems" in status &&
      Array.isArray(status.problems)
    ) {
      return status.problems.some(
        (problem: unknown) =>
          typeof problem === "object" &&
          problem !== null &&
          "code" in problem &&
          problem.code === "locked",
      );
    }
    if (!response.ok || !("ok" in status) || status.ok !== true || !("value" in status))
      return false;
    const { value } = status;
    return (
      typeof value === "object" &&
      value !== null &&
      "version" in value &&
      typeof value.version === "string" &&
      "api" in value &&
      typeof value.api === "number" &&
      "needsSetUp" in value &&
      typeof value.needsSetUp === "boolean"
    );
  } catch {
    return false;
  }
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The app's own Runvo: an ordinary installation, so that phones, webhooks and Telegram reach it as
 * always.
 */
export function runvoIn(folder: string, env: Env = process.env) {
  const settings = resolve(folder, env.RUNVO_ENV_FILE ?? ".runvo.env");
  const port = () =>
    existsSync(settings)
      ? /^RUNVO_PORT=(\d+)$/m.exec(readFileSync(settings, "utf8"))?.[1]
      : undefined;
  const address = () => env.RUNVO_ADDRESS ?? `http://localhost:${port() ?? 8081}`;

  async function runStart(args: string[], commandEnv: Env, fallback: string) {
    const program = Bun.spawn([join(folder, "start"), ...args], {
      cwd: folder,
      stdout: "ignore",
      stderr: "pipe",
      env: commandEnv,
    });
    const [said, code] = await Promise.all([new Response(program.stderr).text(), program.exited]);
    if (!code) return;
    const lines = said.trim().split("\n");
    return (
      (lines.length > 12 ? [...lines.slice(0, 6), "…", ...lines.slice(-6)] : lines).join("\n") ||
      fallback
    );
  }

  return {
    address,
    /** The first page of the window. It tells the page which app is around it, for About. */
    page() {
      const url = new URL(address());
      url.searchParams.set("desktop", version);
      return url.href;
    },
    /** Starts Runvo if it doesn't run yet. Gives the reason if it can't. */
    async start(): Promise<string | undefined> {
      try {
        if (await answers(address())) return;
        if (env.RUNVO_ADDRESS) return `Nothing answers at ${env.RUNVO_ADDRESS}.`;
        if (!port()) return `There is no Runvo in this folder yet:\n${folder}`;
        const executable = Bun.which("docker", { PATH: env.PATH ?? "" });
        if (!executable)
          return "Docker was not found on PATH. Install Docker, then open Runvo again.";
        const docker = Bun.spawn([executable, "info"], { env, stdout: "ignore", stderr: "ignore" });
        if (await docker.exited)
          return "Docker isn't running, or you may not use it. Start Docker, then open Runvo again.";
        const problem = await runStart(
          [],
          { ...env, RUNVO_TS_WAIT_SECONDS: "2" },
          "Runvo didn't start.",
        );
        if (problem) return problem;
        for (let n = 0; n < 30; n++) {
          if (await answers(address())) return;
          await Bun.sleep(500);
        }
        return "Runvo started, but its pages don't answer.";
      } catch (error) {
        return `Runvo could not start.\n${reason(error)}`;
      }
    },
    async stop() {
      try {
        if (!env.RUNVO_ADDRESS && port())
          return await runStart(["stop"], env, "Runvo didn't stop.");
      } catch (error) {
        return `Runvo could not stop.\n${reason(error)}`;
      }
    },
  };
}

/** True for the first app. A later one only asks the first to open its window. */
export async function isFirst(socket: string, open: () => void): Promise<boolean> {
  const other = await Bun.connect({ unix: socket, socket: { data() {} } }).catch(() => undefined);
  if (other) {
    other.end();
    return false;
  }
  await Bun.file(socket)
    .delete()
    .catch(() => {});
  Bun.listen({ unix: socket, socket: { open, data() {} } });
  return true;
}
