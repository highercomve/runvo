// Docker lifecycle tests for backup, restore and isolation (plan/TESTS.md rows 15, 36, 58).
// Runs only when RUNVO_DOCKER_TESTS=1 (or RUNVO_DOCKER=1). All created resources carry a unique
// label and are removed.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionId, FileId, RunId } from "@runvo/core";
import { runSetup } from "../../apps/setup/src/index";
import {
  createBackup,
  newRecoveryKey,
  openFiles,
  openLogs,
  readRecoveryKey,
  sealMaster,
  verifyBackup,
} from "../../packages/db/src/index";
import { createStore, openStore } from "../../packages/db/src/store";
import { openVault } from "../../packages/db/src/vault";

setDefaultTimeout(30_000);

const runDocker = process.env.RUNVO_DOCKER_TESTS === "1" || process.env.RUNVO_DOCKER === "1";

describe("backup and restore crash/isolation (rows 15, 36, 58)", () => {
  test("an incomplete restore cannot become an empty installation", async () => {
    const base = mkdtempSync(join(tmpdir(), "runvo-incomplete-restore-"));
    try {
      const volumes = {
        app: join(base, "app"),
        runner: join(base, "runner"),
        files: join(base, "files"),
        run: join(base, "run"),
        keys: join(base, "keys"),
      };
      for (const dir of Object.values(volumes)) mkdirSync(dir);
      const stateDir = join(base, "state");
      const bad = join(base, "bad.rvb");
      writeFileSync(bad, "bad backup");
      const first = await runSetup({
        id: "restore-test",
        stateDir,
        volumes,
        restore: { backupFile: bad, allowUnsealed: true },
      });
      expect(first.ok).toBe(false);
      const plain = await runSetup({ id: "restore-test", stateDir, volumes });
      expect(plain.ok).toBe(false);
      expect(existsSync(join(volumes.app, "app.db"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  test("row 15: a failed restore leaves the original untouched and the next try succeeds", async () => {
    const base = mkdtempSync(join(tmpdir(), "runvo-row15-"));
    try {
      // Original installation
      const origDir = join(base, "orig");
      const origState = join(origDir, "state");
      const origVols = {
        app: join(origDir, "app"),
        runner: join(origDir, "runner"),
        files: join(origDir, "files"),
        run: join(origDir, "run"),
        keys: join(origDir, "keys"),
      };
      for (const p of [origState, ...Object.values(origVols)]) mkdirSync(p, { recursive: true });
      const origSetup = await runSetup({
        id: "orig-15",
        stateDir: origState,
        volumes: origVols,
        createStore: (file, id) => createStore(file, id, 1024 * 1024),
      });
      expect(origSetup.ok).toBe(true);

      const origStore = openStore(join(origVols.app, "app.db"), 1024 * 1024, "orig-15");
      const vault = openVault(origStore, origVols.keys);
      if (!vault.ok) throw new Error("The keys could not be opened.");
      const { key: recKey, publicKey, sealed } = vault.value.makeRecovery();
      const hash = vault.value.stageRecovery(sealed, recKey);
      if (!hash.ok) throw new Error("The recovery key was refused.");
      vault.value.activateRecovery(hash.value);
      const secret = vault.value.seal("the-secret", "sec-15", 1);
      origStore.change((tx) => {
        tx.table("settings").add({ id: "seal_hash", value: hash.value });
        tx.table("settings").add({
          id: "recovery",
          value: { publicKey, sealed, version: 1, confirmedAt: 1000 },
        });
        tx.table("projects").add({
          id: "proj-15" as never,
          name: "KeepMe",
          createdBy: { service: "app", id: "t" },
          createdAt: 1000,
        });
      });

      const backupFile = join(base, "orig-15.rvb");
      await createBackup({
        to: backupFile,
        snapshot: (to) => origStore.snapshot(to),
        filesDir: join(origVols.app, "files"),
        logsDir: join(origVols.app, "logs"),
        keysDir: origVols.keys,
        installation: "orig-15",
        now: 2000,
      });
      origStore.close();

      // First restore attempt with WRONG recovery key fails without writing ready state
      const newDir = join(base, "new");
      const newState = join(newDir, "state");
      const newVols = {
        app: join(newDir, "app"),
        runner: join(newDir, "runner"),
        files: join(newDir, "files"),
        run: join(newDir, "run"),
        keys: join(newDir, "keys"),
      };
      for (const p of [newState, ...Object.values(newVols)]) mkdirSync(p, { recursive: true });

      const failed = await runSetup({
        id: "new-15",
        stateDir: newState,
        volumes: newVols,
        restore: { backupFile, recoveryKey: newRecoveryKey(), now: 3000 },
      });
      expect(failed.ok).toBe(false);
      expect(existsSync(join(newVols.app, "app.db"))).toBe(false);

      // Second restore attempt with RIGHT recovery key succeeds
      const okRestore = await runSetup({
        id: "new-15",
        stateDir: newState,
        volumes: newVols,
        restore: { backupFile, recoveryKey: recKey, now: 3000 },
      });
      expect(okRestore.ok).toBe(true);

      // Original is completely untouched
      const checkOrig = openStore(join(origVols.app, "app.db"), 1024 * 1024, "orig-15");
      expect(checkOrig.read((tx) => tx.table("projects").get("proj-15" as never)?.name)).toBe(
        "KeepMe",
      );
      expect(checkOrig.read((tx) => tx.table("settings").get("standby"))).toBeUndefined();
      checkOrig.close();

      // Restored copy has the project and is in standby
      const checkNew = openStore(join(newVols.app, "app.db"), 1024 * 1024, "new-15");
      expect(checkNew.read((tx) => tx.table("projects").get("proj-15" as never)?.name)).toBe(
        "KeepMe",
      );
      expect(checkNew.read((tx) => tx.table("settings").get("standby"))).toBeDefined();
      const restoredVault = openVault(checkNew, newVols.keys);
      expect(restoredVault.ok && restoredVault.value.open(secret, "sec-15", 1)).toBe("the-secret");
      checkNew.close();

      // Without the key a copy opens too, with new keys that cannot read the old secrets
      const bareDir = join(base, "bare");
      const bareVols = {
        app: join(bareDir, "app"),
        runner: join(bareDir, "runner"),
        files: join(bareDir, "files"),
        run: join(bareDir, "run"),
        keys: join(bareDir, "keys"),
      };
      for (const p of Object.values(bareVols)) mkdirSync(p, { recursive: true });
      const bare = await runSetup({
        id: "bare-15",
        stateDir: join(bareDir, "state"),
        volumes: bareVols,
        restore: { backupFile, allowUnsealed: true, now: 3000 },
      });
      expect(bare.ok).toBe(true);
      const bareStore = openStore(join(bareVols.app, "app.db"), 1024 * 1024, "bare-15");
      const bareVault = openVault(bareStore, bareVols.keys);
      expect(bareVault.ok).toBe(true);
      if (bareVault.ok) expect(() => bareVault.value.open(secret, "sec-15", 1)).toThrow();
      bareStore.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("row 58: backup while steps write logs restores database and logs in exact agreement", async () => {
    const base = mkdtempSync(join(tmpdir(), "runvo-row58-"));
    try {
      const srcDir = join(base, "src");
      const filesDir = join(srcDir, "files");
      const logsDir = join(srcDir, "logs");
      mkdirSync(filesDir, { recursive: true });
      mkdirSync(logsDir, { recursive: true });
      const dbPath = join(srcDir, "app.db");
      createStore(dbPath, "orig-58", 1024 * 1024);
      const store = openStore(dbPath, 1024 * 1024, "orig-58");
      const files = openFiles(filesDir);
      const logs = openLogs(logsDir);
      const execId = "exec-58" as ExecutionId;
      const artId = "art-58" as FileId;
      await files.save(
        artId,
        (async function* () {
          yield Buffer.from("ok");
        })(),
      );
      await logs.create(execId);
      await logs.append(execId, [
        { position: 0, at: 1000, stream: "out", text: "first" },
        { position: 1, at: 1001, stream: "out", text: "second" },
      ]);
      await logs.confirm(execId, 2);
      store.change((tx) => {
        tx.table("artifacts").add({
          id: artId,
          run: "run-58" as RunId,
          step: "s" as never,
          execution: execId,
          name: "a.txt",
          size: 2,
          at: 1000,
        });
        tx.table("executions").add({
          id: execId,
          run: "run-58" as RunId,
          step: "s" as never,
          attempt: "att-58",
          epoch: 1,
          generation: 1,
          position: 2,
          logOver: false,
          cleaned: false,
          begin: 1000,
        });
      });

      const backupFile = join(base, "row58.rvb");
      await createBackup({
        to: backupFile,
        snapshot: (to) => store.snapshot(to),
        filesDir,
        logsDir,
        installation: "orig-58",
        now: 2000,
        onPhase: async (phase) => {
          if (phase === "files") {
            await logs.append(execId, [
              { position: 2, at: 1002, stream: "out", text: "unseen-by-snapshot" },
            ]);
          }
        },
      });
      store.close();

      const extract = join(base, "extract");
      const v = verifyBackup(backupFile, { allowUnsealed: true, extractTo: extract });
      expect(v.ok).toBe(true);
      const restoredLogs = openLogs(join(extract, "logs"));
      const lines = await restoredLogs.read(execId, 0, 100);
      expect(lines.map((l) => l.text)).toEqual(["first", "second"]);
      expect(readFileSync(join(extract, "logs", `${execId}.position`), "utf8")).toBe("2\n");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test.skipIf(!runDocker)(
    "row 36: live claim container is exclusive per first original and removed with test label",
    async () => {
      const label = `runvo.test=backup-${randomBytes(6).toString("hex")}`;
      const firstOriginal = `test-orig-${randomBytes(6).toString("hex")}`;
      const claimName = `runvo-live-${firstOriginal}`;
      const run = (args: string[]) => Bun.spawnSync(["docker", ...args]);
      try {
        // Create a never-started claim container using a local image already present
        const image = run(["images", "-q"]).stdout.toString().trim().split("\n")[0];
        if (!image) throw new Error("No local Docker image available for claim container test.");
        const c1 = run([
          "create",
          "--name",
          claimName,
          "--label",
          label,
          "--label",
          `runvo.installation=inst-a`,
          "--label",
          "runvo.role=live_claim",
          image,
          "/bin/true",
        ]);
        expect(c1.exitCode).toBe(0);
        // A second claim for the same first original is refused by Docker
        const c2 = run([
          "create",
          "--name",
          claimName,
          "--label",
          label,
          "--label",
          `runvo.installation=inst-b`,
          "--label",
          "runvo.role=live_claim",
          image,
          "/bin/true",
        ]);
        expect(c2.exitCode).not.toBe(0);
      } finally {
        const ids = run(["ps", "-aq", "--filter", `label=${label}`])
          .stdout.toString()
          .trim()
          .split("\n")
          .filter(Boolean);
        if (ids.length > 0) run(["rm", "-f", ...ids]);
      }
    },
  );
});
