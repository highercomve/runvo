// For tests: the shim as its own program that can be killed, with the fake `claude`, and only with
// processes that this test started.
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { drivers } from "@runvo/agents/drivers";
import { ok, onPoint } from "@runvo/core";
import { processesOf } from "./processes";
import { startShim } from "./shim";
import { spawnWith } from "./spawn";

const folder = process.env.LAB ?? "";
const shimFolder = process.env.LAB_SHIM_FOLDER ?? join(folder, "shim");
const home = process.env.LAB_AGENT_HOME ?? join(folder, "home");

const fake = (cli: string) =>
  join(import.meta.dir, `../../../packages/agents/src/${cli}/fake-${cli}.ts`);

/** Stands for the program that changes the user, and writes down what it could see. */
const changeUser = [
  "sh",
  "-c",
  'cat /proc/$$/environ /proc/$$/cmdline > "$LAB/changer"; exec "$@"',
  "sh",
];

/** A CLI that takes its time to end when it is asked to. */
const slow = process.env.LAB_SLOW ? ["sh", "-c", 'trap "" TERM; "$0" "$@"; exit $?'] : [];
const mark = `LAB_AGENT=${folder}\0`;
const stalled = process.env.LAB_STALL_CHECKPOINT;
const claude = drivers.claude;
if (!claude) throw new Error("Missing Claude driver");
onPoint((point) => {
  const armed = join(folder, "kill-at");
  if (!existsSync(armed) || readFileSync(armed, "utf8") !== point) return;
  unlinkSync(armed);
  process.kill(process.pid, "SIGKILL");
});
const secrets = join(folder, "secret-files");
const uid = process.getuid?.();
if (uid !== undefined && !existsSync(secrets)) mkdirSync(secrets, { mode: 0o711 });

const shim = startShim({
  ...(uid !== undefined && { secretFiles: { folder: secrets, user: uid } }),
  folder: shimFolder,
  workspace: join(folder, "workspace"),
  attachments: join(folder, "workspace", "attachments"),
  drivers: stalled
    ? {
        ...drivers,
        claude: {
          ...claude,
          async start(options) {
            const started = await claude.start(options);
            if (!started.ok) return started;
            const hang = () => new Promise<never>(() => {});
            return ok({
              ...started.value,
              ...(stalled === "close" ? { close: hang } : { saved: hang }),
            });
          },
        },
      }
    : drivers,
  spawn(command, { cwd, env, helper, path }) {
    const cli = command[0] ?? "";
    const argv = process.env.LAB_SILENT
      ? ["sleep", "600"]
      : ["claude", "codex", "agy"].includes(cli)
        ? [...slow, process.execPath, fake(cli), ...command.slice(1)]
        : command;
    const hold =
      helper && process.env.LAB_HOLD_READER
        ? ["sh", "-c", 'while [ ! -f "$LAB/read-now" ]; do sleep 0.01; done; exec "$@"', "sh"]
        : [];
    return spawnWith(changeUser)([...hold, ...argv], {
      cwd: cli === "agy" && cwd === "/opt/runvo/start" ? join(folder, "workspace") : cwd,
      path,
      env: { ...env, CLAUDE_CONFIG_DIR: home, RUNVO_FAKE_HOME: home, LAB_AGENT: folder },
    });
  },
  processes: () =>
    processesOf(process.getuid?.() ?? -1).filter(({ pid }) => {
      try {
        return `${readFileSync(`/proc/${pid}/environ`, "utf8")}\0`.includes(mark);
      } catch {
        return false;
      }
    }),
  askCommand: [process.execPath, join(import.meta.dir, "ask.ts"), `runvo-lab-${folder}`],
  askSocket: `runvo-lab-${folder}`,
  credentialFile: join(home, ".credentials.json"),
  mayCall: () => true,
  ...(process.env.LAB_SPOOL && { spoolLimit: Number(process.env.LAB_SPOOL) }),
  waits: {
    overLimit: 700,
    callsOver: 3,
    pause: 1500,
    alive: 100,
    ...(process.env.LAB_IDLE && { idle: Number(process.env.LAB_IDLE) }),
    ...(process.env.LAB_SILENT && { ready: 500 }),
    ...(stalled && { checkpoint: 200 }),
  },
});
process.on("SIGTERM", shim.stop);
process.exit(await shim.code);
