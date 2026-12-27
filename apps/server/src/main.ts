// The program "server". `./setup` has made the database before.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { connectRunner } from "@runvo/backend";
import { cleanupBackupTemps, createBackup, openFiles, openLogs, openStore, storeProblem } from "@runvo/db";
import { openInstallation } from "@runvo/installation";
import { RUNNER_SOCKET } from "@runvo/protocol";
import { makeServices } from "@runvo/services";
import { serveBackupSocket } from "./backup-socket";
import { realClock } from "./clock";
import { serveLocked } from "./locked";
import { type At, serve } from "./web";

const uid = process.getuid?.();
if (uid === 0 || uid === 1000) {
  console.error(`Refusing to start the server as user ${uid}. Run it as user 2000.`);
  process.exit(1);
}

const env = (name: string, fallback: string): string => process.env[name] ?? fallback;
const data = env("RUNVO_DATA", "/data");
const hostname = env("RUNVO_BIND", "127.0.0.1");
const port = Number(env("RUNVO_PORT", "8080"));
const listeners: At[] = [{ listener: "local", address: env("RUNVO_ADDRESS", `http://localhost:${port}`), port, hostname }];
const privateAddress = process.env.RUNVO_PRIVATE_ADDRESS;
if (privateAddress) listeners.push({ listener: "private", address: privateAddress, port: Number(env("RUNVO_PRIVATE_PORT", "8081")), hostname });

const pages = join(import.meta.dir, "../../web/dist");
const socket = env("RUNVO_RUNNER_SOCKET", RUNNER_SOCKET);

const installationId = env("RUNVO_INSTALLATION", "");
/** What is wrong with the volumes, if anything. Into one of another installation nothing is written. */
async function wrongVolumes(): Promise<{ reason: string; runOk: boolean } | undefined> {
  const installation = openInstallation(installationId);
  const run = await installation.check("run", dirname(socket));
  if (!run.ok) return { reason: run.problems[0]?.text ?? "The run volume does not fit this installation.", runOk: false };
  const keys = process.env.RUNVO_KEYS;
  if (keys) {
    const checked = await installation.check("keys", keys);
    if (!checked.ok) return { reason: checked.problems[0]?.text ?? "The keys volume does not fit this installation.", runOk: true };
  }
  const held = await installation.hold("app", data);
  if (!held.ok) return { reason: held.problems[0]?.text ?? "The app volume does not fit this installation.", runOk: true };
  if (!existsSync(join(data, "app.db"))) return { reason: "The app's database is missing.", runOk: true };
  const dbProblem = storeProblem(join(data, "app.db"), installationId);
  return dbProblem ? { reason: dbProblem, runOk: true } : undefined;
}
const wrong = await wrongVolumes();
if (wrong !== undefined) {
  console.error(`Locked: ${wrong.reason}`);
  for (const at of listeners) serveLocked(wrong.reason, at);
  // Tell the runner to lock too so running steps stop (never talk to a foreign run volume).
  if (wrong.runOk) {
    const backend = connectRunner(socket);
    void (async () => {
      for (;;) {
        try {
          await backend.lock(wrong.reason);
          return;
        } catch {
          await Bun.sleep(1000);
        }
      }
    })();
  }
  // Nothing else may run. It stays up to say what is wrong.
  await new Promise(() => {});
}

const store = openStore(join(data, "app.db"), installationId);
cleanupBackupTemps(env("RUNVO_BACKUPS", join(data, "backups")));
const files = openFiles(join(data, "files"));
const backend = connectRunner(socket);
const services = makeServices({ store, files, logs: openLogs(join(data, "logs")), backend, clock: realClock });
const filesDir = join(data, "files");
const logsDir = join(data, "logs");
const keysDir = process.env.RUNVO_KEYS;
services.system.configureBackup({
  backupsDir: env("RUNVO_BACKUPS", join(data, "backups")),
  ...(installationId ? { installation: installationId } : {}),
  createBackup: ({ to, now }) =>
    createBackup({
      to,
      snapshot: (snapTo) => store.snapshot(snapTo),
      filesDir,
      logsDir,
      ...(keysDir ? { keysDir } : {}),
      ...(installationId ? { installation: installationId } : {}),
      now,
    }),
  readOffItems: () => store.readOffItems?.() ?? { secrets: [], connections: [] },
});
const backupSocket = serveBackupSocket(env("RUNVO_BACKUP_SOCKET", join(dirname(socket), "backup.sock")), services);

const code = services.people.setUpCode();
// The one code that is meant to be read in the log.
if (code) console.log(`Setup code, valid for 15 minutes: ${code}`);

const web = { services, store, files, pages, clock: realClock };
const servers = await Promise.all(listeners.map((at) => serve(web, at)));
for (const at of listeners) console.log(`Listening for ${at.address}`);

await services.runs.reconcile();
const work = services.runs.work();

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    backupSocket.stop();
    for (const server of servers) server.stop();
    await work.stop();
    store.close();
    process.exit(0);
  });
