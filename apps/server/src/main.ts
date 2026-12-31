// The program "server". `./setup` has made the database before.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { release, type } from "node:os";
import { dirname, join } from "node:path";
import { agentCatalog } from "@runvo/agents";
import { connectRunner } from "@runvo/backend";
import { gitlabCodeHost, telegramConnect, webhookHistory } from "@runvo/connectors";
import {
  appVersion,
  cleanupBackupTemps,
  openFiles,
  openLogs,
  openStore,
  openVault,
  sqliteVersion,
  storeProblem,
} from "@runvo/db";
import { openInstallation } from "@runvo/installation";
import { RUNNER_SOCKET, runningVersion } from "@runvo/protocol";
import { changed, makeServices, pollTelegram } from "@runvo/services";
import { serveBackupSocket } from "./backup-socket";
import { backupWorker } from "./backups";
import { realClock } from "./clock";
import { funnel } from "./funnel";
import { serveHooks } from "./hooks";
import { serveLocked } from "./locked";
import { browserPush } from "./push";
import { serveMaintenance, updateStatus } from "./update";
import { type At, serve } from "./web";
import { runWebhooks } from "./webhooks";

const uid = process.getuid?.();

if (uid === 0 || uid === 1000) {
  console.error(`Refusing to start the server as user ${uid}. Run it as user 2000.`);
  process.exit(1);
}

const env = (name: string, fallback: string): string => process.env[name] ?? fallback;
const data = env("RUNVO_DATA", "/data");
const keys = env("RUNVO_KEYS", "/keys");
const hostname = env("RUNVO_BIND", "127.0.0.1");
const port = Number(env("RUNVO_PORT", "8080"));
const hooksPort = Number(env("RUNVO_HOOKS_PORT", "8082"));
const hooksAddress = env("RUNVO_HOOKS_ADDRESS", `http://localhost:${hooksPort}`).replace(/\/$/, "");

const listeners: At[] = [
  { listener: "local", address: env("RUNVO_ADDRESS", `http://localhost:${port}`), port, hostname },
];

const privateAddress = process.env.RUNVO_PRIVATE_ADDRESS;

if (privateAddress)
  listeners.push({
    listener: "private",
    address: privateAddress,
    port: Number(env("RUNVO_PRIVATE_PORT", "8081")),
    hostname,
  });

if (process.env.RUNVO_MAINTENANCE === "1") {
  for (const at of listeners) serveMaintenance(at);
  await new Promise(() => {});
}

const pages = join(import.meta.dir, "../../web/dist");
const socket = env("RUNVO_RUNNER_SOCKET", RUNNER_SOCKET);

const installationId = env("RUNVO_INSTALLATION", "");

/**
 * What is wrong with the volumes, if anything. Into one of another installation nothing is written.
 */
async function wrongVolumes(): Promise<{ reason: string; runOk: boolean } | undefined> {
  const installation = openInstallation(installationId);
  const run = await installation.check("run", dirname(socket));
  if (!run.ok)
    return {
      reason: run.problems[0]?.text ?? "The run volume does not fit this installation.",
      runOk: false,
    };
  const held = await installation.hold("app", data);
  if (!held.ok)
    return {
      reason: held.problems[0]?.text ?? "The app volume does not fit this installation.",
      runOk: true,
    };
  if (!existsSync(join(data, "app.db")))
    return { reason: "The app's database is missing.", runOk: true };
  const dbProblem = storeProblem(join(data, "app.db"), installationId);
  if (dbProblem) return { reason: dbProblem, runOk: true };
  let keyVolume = await installation.hold("keys", keys);
  if (
    !keyVolume.ok &&
    existsSync(keys) &&
    readdirSync(keys).every((name) => name === "lost+found")
  ) {
    const db = openStore(join(data, "app.db"), installationId);
    const neverHadKeys = db.read((tx) => tx.table("settings").get("keys") === undefined);
    db.close();
    if (neverHadKeys) {
      const marked = await installation.mark("keys", keys);
      if (marked.ok) keyVolume = await installation.hold("keys", keys);
    } else
      return {
        reason:
          "The keys volume is missing. Restore a backup into a new folder with ./setup --from.",
        runOk: true,
      };
  }
  return keyVolume.ok
    ? undefined
    : {
        reason: keyVolume.problems[0]?.text ?? "The key volume does not fit this installation.",
        runOk: true,
      };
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

const { updatedAt, ...build } = runningVersion();

const about = {
  build,
  schema: appVersion(join(data, "app.db")),
  bun: Bun.version,
  sqlite: sqliteVersion(),
  system: `${type()} ${release()}`,
  processor: process.arch,
  ...(updatedAt !== undefined && { updatedAt }),
};

const store = openStore(join(data, "app.db"), installationId);
cleanupBackupTemps(env("RUNVO_BACKUPS", join(data, "backups")));
const files = openFiles(join(data, "files"));
const backend = connectRunner(socket);
const vault = openVault(store, keys);
let checkRepositoryHooks = () => {};

const publicHooks = funnel(process.env.RUNVO_FUNNEL_STATE, process.env.RUNVO_FUNNEL_PEER, () => {
  try {
    store.change((tx) => changed(tx, realClock.now(), "triggers"));
  } catch {
    // The next page load reads the address even if the change could not be announced.
  }
  checkRepositoryHooks();
});

const ports = {
  store,
  files,
  logs: openLogs(join(data, "logs")),
  backend,
  clock: realClock,
  hooksAddress,
  repositoryRecovery: process.env.NODE_ENV === "production",
  ...(process.env.RUNVO_FUNNEL_STATE && { publicHooksAddress: publicHooks.address }),
  agents: agentCatalog,
  about,
  gitlab: gitlabCodeHost,
  webhookHistory,
  push: browserPush(),
  telegram: {
    connect: telegramConnect(),
    address: privateAddress || process.env.RUNVO_ADDRESS,
    development: process.env.NODE_ENV !== "production",
  },
  // The address for web calls is Runvo itself too.
  webhooks: runWebhooks([
    ...listeners,
    { listener: "local", address: hooksAddress, port: hooksPort, hostname },
  ]),
  ...(vault.ok && { vault: vault.value }),
};

const services = makeServices(ports);
if (!vault.ok) services.system.problem("keys", vault.problems[0]?.text);
const sealHash = store.read((tx) => tx.table("settings").get("seal_hash")?.value);

if (typeof sealHash === "string") {
  const sealFile = join(keys, "seal");
  if (
    !existsSync(sealFile) ||
    createHash("sha256").update(readFileSync(sealFile)).digest("hex") !== sealHash
  )
    services.system.problem("seal", "Backups cannot be sealed. Confirm a recovery key again.");
}

const hostStaging = env("RUNVO_BACKUPS", join(data, "backups"));
const backupFolder = process.env.RUNVO_BACKUP_DIR;

const backups = backupWorker(
  {
    folder: backupFolder ?? hostStaging,
    filesDir: join(data, "files"),
    logsDir: join(data, "logs"),
    keysDir: keys,
    ...(installationId && { installation: installationId }),
  },
  store.snapshotForBackup,
);
services.system.configureBackup({
  backupsDir: hostStaging,
  ...(installationId && { installation: installationId }),
  createBackup: ({ to, now, hooksEnabled }) =>
    backups.run({
      kind: "host",
      to,
      at: now,
      hooksEnabled: hooksEnabled ?? Boolean(publicHooks.address()),
    }),
  ...(backupFolder && {
    scheduled: {
      timeZone: env("RUNVO_BACKUP_TIME_ZONE", "UTC"),
      inspect: (settings, pruneAt, checkWrite) =>
        backups.run({ kind: "inspect", settings, pruneAt, checkWrite }),
      make: (input) =>
        backups.run({ kind: "make", ...input, hooksEnabled: Boolean(publicHooks.address()) }),
    },
  }),
});

const backupSocket = serveBackupSocket(
  env("RUNVO_BACKUP_SOCKET", join(dirname(socket), "backup.sock")),
  services,
  (action) => updateStatus({ store, clock: realClock, backend }, services, action),
);

const code = services.people.setUpCode();
// The one code that is meant to be read in the log.
if (code) console.log(`Setup code, valid for 15 minutes: ${code}`);

const web = { services, store, files, pages, clock: realClock, backend };

const servers = await Promise.all([
  ...listeners.map((at) => serve(web, at)),
  serveHooks(services.triggers, realClock, {
    hostname,
    port: hooksPort,
    funnelPeer: publicHooks.peer,
  }),
]);

for (const at of listeners) console.log(`Listening for ${at.address}`);

await services.runs.reconcile();
const work = services.runs.work();
const telegram = pollTelegram(ports, () => services.system.locked() !== undefined);

const tickBackups = () =>
  void services.system
    .tickBackups()
    .catch((error) => console.error("Could not save backup status:", error));
tickBackups();

const backupTimer = setInterval(tickBackups, 30_000);
checkRepositoryHooks = () => void services.triggers.checkRepositoryHooks().catch(() => {});
checkRepositoryHooks();
const recoveryTimer = setInterval(checkRepositoryHooks, 3_000);

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    clearInterval(backupTimer);
    clearInterval(recoveryTimer);
    backups.stop();
    backupSocket.stop();
    for (const server of servers) server.stop();
    await telegram.stop();
    await work.stop();
    store.close();
    process.exit(0);
  });
