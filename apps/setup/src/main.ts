// CLI entrypoint for `apps/setup`. Invoked by `./setup` (or inside the setup container).
import { chownSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runSetup } from "./index";

const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback;
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
};

const id = env("RUNVO_INSTALLATION");
const stateDir = env("RUNVO_STATE_DIR", "/state");
const volumes = {
  app: env("RUNVO_APP_DIR", "/volumes/app"),
  runner: env("RUNVO_RUNNER_DIR", "/volumes/runner"),
  files: env("RUNVO_FILES_DIR", "/volumes/files"),
  run: env("RUNVO_RUN_DIR", "/volumes/run"),
};

const restoreFile = process.env.RUNVO_RESTORE_FILE;
const keysDir = process.env.RUNVO_KEYS_DIR ?? "/volumes/keys";
const recoveryKey = restoreFile ? (await Bun.stdin.text()).trim() : undefined;
const allowUnsealed = process.env.RUNVO_YES_UNSEALED === "1";

const result = await runSetup({
  id,
  stateDir,
  volumes,
  keysDir,
  ...(restoreFile ? { restore: { backupFile: restoreFile, keysDir, ...(recoveryKey ? { recoveryKey } : {}), allowUnsealed } } : {}),
});
if (!result.ok) {
  for (const problem of result.problems) console.error(problem.text);
  process.exit(1);
}

// When running as root in the setup container, grant server user 2000 ownership of the entire
// app volume (including app.db, -wal, -shm and marker) and group access to the run socket folder.
const serverUid = Number(process.env.RUNVO_SERVER_UID ?? "2000");
if (typeof process.getuid === "function" && process.getuid() === 0 && Number.isInteger(serverUid) && serverUid > 0) {
  chownSync(volumes.app, serverUid, serverUid);
  for (const name of readdirSync(volumes.app, { recursive: true, encoding: "utf8" })) {
    chownSync(join(volumes.app, name), serverUid, serverUid);
  }
  chownSync(volumes.run, 0, serverUid);
  if (existsSync(keysDir)) {
    chownSync(keysDir, serverUid, serverUid);
    for (const name of readdirSync(keysDir)) chownSync(join(keysDir, name), serverUid, serverUid);
    const keyModes = Bun.spawnSync(["chmod", "0700", keysDir]);
    if (keyModes.exitCode !== 0) throw new Error("Could not secure the keys volume.");
    for (const name of readdirSync(keysDir)) {
      const permissions = Bun.spawnSync(["chmod", "0600", join(keysDir, name)]);
      if (permissions.exitCode !== 0) throw new Error("Could not secure a key file.");
    }
  }
  // Bun's chmodSync drops the setgid bit (0o2000), so use coreutils chmod.
  const chmodRun = Bun.spawnSync(["chmod", "2770", volumes.run]);
  if (chmodRun.exitCode !== 0) {
    console.error(`Failed to set permissions on ${volumes.run}: ${chmodRun.stderr.toString()}`);
    process.exit(1);
  }
  // The proxy makes its socket here itself. Only it and the runner (root) can use the folder.
  const proxyRun = process.env.RUNVO_PROXY_RUN_DIR ?? "/volumes/proxy-run";
  if (existsSync(proxyRun)) {
    chownSync(proxyRun, 2001, 2001);
    const chmodProxy = Bun.spawnSync(["chmod", "0700", proxyRun]);
    if (chmodProxy.exitCode !== 0) {
      console.error(`Failed to set permissions on ${proxyRun}: ${chmodProxy.stderr.toString()}`);
      process.exit(1);
    }
  }
}

console.log(result.value.alreadyReady ? `Installation ${id} is already ready.` : `Installation ${id} is ready.`);
