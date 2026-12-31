import type { ShimProcess } from "./shim";

export const asUser = (user: number) => [
  "/usr/bin/setpriv",
  `--reuid=${user}`,
  `--regid=${user}`,
  "--clear-groups",
  "--inh-caps=-all",
  "--no-new-privs",
];

/**
 * Enters the folder, sets the variables that come as the first line of the input, and becomes the
 * program. `read` takes no more than that line.
 */
const LAST_STEP =
  'cd "$0" && read -r _set && eval "unset _set; $(printf %s "$_set" | base64 -d)" && exec "$@"';

const isName = (name: string) => /^[A-Za-z_]\w*$/.test(name);

/**
 * Starts programs behind `prefix`, which changes the user. The program gets our environment, which
 * the runner made, then `env`, then what must be so. `env` has the step's variables: they could
 * change any program (`LD_PRELOAD`), so whatever still runs as root never has them, and since some
 * are secret they are on no command line.
 */
export function spawnWith(prefix: string[]) {
  return (
    command: string[],
    { cwd, env, path }: { cwd: string; env: Record<string, string>; path?: string },
  ): ShimProcess => {
    const started = Bun.spawn([...prefix, "sh", "-c", LAST_STEP, cwd, ...command], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const all = {
      ...env,
      HOME: "/home/agent",
      USER: "agent",
      LOGNAME: "agent",
      PATH: path ?? process.env.PATH ?? "",
    };
    const lines = Object.entries(all).flatMap(([name, value]) =>
      isName(name) ? [`export ${name}='${value.replaceAll("'", "'\\''")}'`] : [],
    );
    started.stdin.write(`${Buffer.from(lines.join("\n")).toString("base64")}\n`);
    return {
      pid: started.pid,
      // If it has just ended, its end says enough.
      write: (text) =>
        void (async () => started.stdin.write(text) && (await started.stdin.flush()))().catch(
          () => {},
        ),
      closeInput: () => void (async () => started.stdin.end())().catch(() => {}),
      output: started.stdout,
      errors: started.stderr,
      exited: started.exited,
      end: () => started.kill("SIGTERM"),
      kill: () => started.kill("SIGKILL"),
    };
  };
}
