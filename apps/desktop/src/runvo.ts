import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

/** The app's own Runvo: an ordinary installation, so that phones, webhooks and Telegram reach it as always. */
export function runvoIn(folder: string, env: Env = process.env) {
  const settings = join(folder, ".runvo.env");
  const port = () => (existsSync(settings) ? /^RUNVO_PORT=(\d+)$/m.exec(readFileSync(settings, "utf8"))?.[1] : undefined);
  const address = () => env.RUNVO_ADDRESS ?? `http://localhost:${port() ?? 8081}`;
  const answers = () =>
    fetch(address(), { signal: AbortSignal.timeout(2000) }).then(
      ({ ok }) => ok,
      () => false,
    );

  return {
    address,
    /** Starts Runvo if it doesn't run yet. Gives the reason if it can't. */
    async start(): Promise<string | undefined> {
      if (await answers()) return;
      if (env.RUNVO_ADDRESS) return `Nothing answers at ${env.RUNVO_ADDRESS}.`;
      if (!port()) return `There is no Runvo in this folder yet:\n${folder}`;
      const docker = Bun.spawn(["docker", "info"], { env, stdout: "ignore", stderr: "ignore" });
      if (await docker.exited) return "Docker isn't running, or you may not use it. Start Docker, then open Runvo again.";
      const program = Bun.spawn([join(folder, "start")], { cwd: folder, stdout: "ignore", stderr: "pipe", env: { ...env, RUNVO_TS_WAIT_SECONDS: "2" } });
      const [said, code] = await Promise.all([new Response(program.stderr).text(), program.exited]);
      if (code) return said.trim().split("\n").slice(-6).join("\n") || "Runvo didn't start.";
      for (let n = 0; n < 30; n++) {
        if (await answers()) return;
        await Bun.sleep(500);
      }
      return "Runvo started, but its pages don't answer.";
    },
    async stop() {
      if (port() && !env.RUNVO_ADDRESS) await Bun.spawn([join(folder, "start"), "stop"], { cwd: folder, env, stdout: "ignore", stderr: "ignore" }).exited;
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
