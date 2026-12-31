import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConversationId, type ExecutionId, type FileId, id, type RunId } from "@runvo/core";
import {
  BACKUP_MAGIC,
  cleanupBackupTemps,
  createBackup,
  newRecoveryKey,
  openFiles,
  openLogs,
  openVault,
  prepareRestoredStore,
  readRecoveryKey,
  sealMaster,
  verifyBackup,
} from "./index";
import { createStore, openStore } from "./store";

function makeTemp(prefix = "runvo-backup-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function logLine(position: number, text: string) {
  return { position, at: 1000 + position, stream: "out" as const, text };
}

function setupSource(base: string, opts: { withRecovery?: boolean; installation?: string } = {}) {
  const installation = opts.installation ?? "inst-original-1";
  const appDir = join(base, "app");
  const filesDir = join(base, "files");
  const logsDir = join(base, "logs");
  const keysDir = join(base, "keys");
  mkdirSync(appDir, { recursive: true });
  mkdirSync(filesDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(keysDir, { recursive: true });

  const dbPath = join(appDir, "app.db");
  const small = 1024 * 1024;
  createStore(dbPath, installation, small);
  const store = openStore(dbPath, small, installation);
  const files = openFiles(filesDir);
  const logs = openLogs(logsDir);

  let recoveryKey: string | undefined;
  const masterKey = randomBytes(32);
  writeFileSync(join(keysDir, "master.1"), masterKey, { mode: 0o600 });

  if (opts.withRecovery) {
    recoveryKey = newRecoveryKey();
    const rec = readRecoveryKey(recoveryKey);
    if (!rec.ok) throw new Error("failed to read recovery key");
    writeFileSync(join(keysDir, "seal"), rec.value.seal, { mode: 0o600 });
    if (!openVault(store, keysDir).ok) throw new Error("Could not initialize the test vault.");
    store.change((tx) => {
      tx.table("settings").add({
        id: "recovery",
        value: {
          publicKey: rec.value.publicKey,
          sealed: sealMaster(masterKey, rec.value.publicKey),
          version: 1,
          confirmedAt: 1000,
        },
      });
    });
  }

  return {
    installation,
    appDir,
    filesDir,
    logsDir,
    keysDir,
    dbPath,
    store,
    files,
    logs,
    recoveryKey,
    masterKey,
  };
}

describe("backup format, verification and restore", () => {
  test("creates a sealed streaming backup, verifies it, and detects a changed byte anywhere", async () => {
    const base = makeTemp();
    try {
      const src = setupSource(base, { withRecovery: true });
      const artId = "artifact-1" as FileId;
      const execId = "exec-1" as ExecutionId;
      await src.files.save(
        artId,
        (async function* () {
          yield Buffer.from("hello artifact data");
        })(),
      );
      await src.logs.create(execId);
      await src.logs.append(execId, [logLine(0, "line zero"), logLine(1, "line one")]);
      await src.logs.confirm(execId, 2);

      src.store.change((tx) => {
        tx.table("artifacts").add({
          id: artId,
          run: "run-1" as RunId,
          step: "build" as never,
          execution: execId,
          name: "out.txt",
          size: 19,
          at: 5000,
        });
        tx.table("executions").add({
          id: execId,
          run: "run-1" as RunId,
          step: "build" as never,
          attempt: "att-1",
          epoch: 1,
          generation: 1,
          position: 2,
          logOver: true,
          cleaned: true,
          begin: 1000,
          end: 2000,
        });
      });

      const backupFile = join(base, "out.rvb");
      const created = await createBackup({
        to: backupFile,
        snapshot: (to) => src.store.snapshot(to),
        filesDir: src.filesDir,
        logsDir: src.logsDir,
        keysDir: src.keysDir,
        installation: src.installation,
        now: 9000,
      });

      expect(created.sealed).toBe(true);
      expect(created.size).toBeGreaterThan(0);
      expect(created.manifest.version).toBe(2);
      expect(created.manifest.originals).toEqual([src.installation]);
      // Keys, runner.db, sessions never in backup
      expect(
        created.manifest.files.some(
          (f) => f.name.includes("master") || f.name === "seal" || f.name === "runner.db",
        ),
      ).toBe(false);

      // Valid verify with recovery key
      const verified = verifyBackup(backupFile, { recoveryKey: src.recoveryKey });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.value.sealVerified).toBe(true);
        expect(verified.value.manifest.sealed).toBe(true);
      }

      // Wrong recovery key is refused
      const otherKey = newRecoveryKey();
      const wrongKey = verifyBackup(backupFile, { recoveryKey: otherKey });
      expect(wrongKey.ok).toBe(false);

      // Without recovery key warns, unless allowUnsealed is set
      const noKey = verifyBackup(backupFile);
      expect(noKey.ok).toBe(false);
      expect(noKey.ok ? "" : noKey.problems[0]?.text).toContain(
        "Nobody can tell whether this backup was changed",
      );
      const noKeyAllowed = verifyBackup(backupFile, { allowUnsealed: true });
      expect(noKeyAllowed.ok).toBe(true);
      if (noKeyAllowed.ok) {
        expect(noKeyAllowed.value.sealVerified).toBe(false);
        expect(noKeyAllowed.value.warning).toContain("Nobody can tell");
      }

      // Flipping any byte anywhere in the file is noticed
      const original = readFileSync(backupFile);
      for (const offset of [
        0,
        20,
        Math.floor(original.byteLength / 2),
        original.byteLength - 10,
        original.byteLength - 1,
      ]) {
        const corrupted = Buffer.from(original);
        corrupted[offset] = (corrupted[offset] ?? 0) ^ 0xff;
        const badPath = join(base, `bad-${offset}.rvb`);
        writeFileSync(badPath, corrupted);
        const res = verifyBackup(badPath, { recoveryKey: src.recoveryKey });
        expect(res.ok).toBe(false);
      }

      // Trailing garbage is refused
      const trailingPath = join(base, "trailing.rvb");
      writeFileSync(trailingPath, Buffer.concat([original, Buffer.from("extra")]));
      expect(verifyBackup(trailingPath, { recoveryKey: src.recoveryKey }).ok).toBe(false);

      // Truncated file is refused
      const truncPath = join(base, "trunc.rvb");
      writeFileSync(truncPath, original.subarray(0, original.byteLength - 5));
      expect(verifyBackup(truncPath, { recoveryKey: src.recoveryKey }).ok).toBe(false);

      src.store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("backup while logs are being written captures exactly up to the snapshot position", async () => {
    const base = makeTemp();
    try {
      const src = setupSource(base, { withRecovery: false });
      const execId = "exec-live" as ExecutionId;
      await src.logs.create(execId);
      await src.logs.append(execId, [logLine(0, "a"), logLine(1, "b")]);
      await src.logs.confirm(execId, 2);

      src.store.change((tx) => {
        tx.table("executions").add({
          id: execId,
          run: "run-live" as RunId,
          step: "build" as never,
          attempt: "att-live",
          epoch: 1,
          generation: 1,
          position: 2,
          logOver: false,
          cleaned: false,
          begin: 1000,
        });
      });

      const backupFile = join(base, "live.rvb");
      await createBackup({
        to: backupFile,
        snapshot: (to) => src.store.snapshot(to),
        filesDir: src.filesDir,
        logsDir: src.logsDir,
        installation: src.installation,
        onPhase: async (phase) => {
          if (phase === "files") {
            // Simulate concurrent log writes AFTER the snapshot was taken
            await src.logs.append(execId, [
              logLine(2, "c-after-snapshot"),
              logLine(3, "d-after-snapshot"),
            ]);
          }
        },
      });

      const extractDir = join(base, "extract");
      const verified = verifyBackup(backupFile, { allowUnsealed: true, extractTo: extractDir });
      expect(verified.ok).toBe(true);

      const restoredLogs = openLogs(join(extractDir, "logs"));
      const lines = await restoredLogs.read(execId, 0, 100);
      expect(lines.map((l) => l.text)).toEqual(["a", "b"]);
      expect(readFileSync(join(extractDir, "logs", `${execId}.position`), "utf8")).toBe("2\n");

      src.store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("rejects unsafe paths, unknown kinds, and leaves no half file on failure", async () => {
    const base = makeTemp();
    try {
      // Craft an archive with path traversal entry
      const evilHeader = JSON.stringify({ kind: "file", name: "../escape", size: 3 });
      const len = Buffer.alloc(4);
      len.writeUInt32BE(Buffer.byteLength(evilHeader), 0);
      const evilPath = join(base, "evil.rvb");
      writeFileSync(
        evilPath,
        Buffer.concat([
          Buffer.from(BACKUP_MAGIC),
          len,
          Buffer.from(evilHeader),
          Buffer.from("abc"),
          Buffer.alloc(4),
        ]),
      );
      expect(verifyBackup(evilPath, { allowUnsealed: true }).ok).toBe(false);

      // Craft an archive with unknown kind
      const unkHeader = JSON.stringify({ kind: "symlink", name: "x", size: 0 });
      const unkLen = Buffer.alloc(4);
      unkLen.writeUInt32BE(Buffer.byteLength(unkHeader), 0);
      const unkPath = join(base, "unk.rvb");
      writeFileSync(
        unkPath,
        Buffer.concat([Buffer.from(BACKUP_MAGIC), unkLen, Buffer.from(unkHeader), Buffer.alloc(4)]),
      );
      expect(verifyBackup(unkPath, { allowUnsealed: true }).ok).toBe(false);

      // Failure during backup leaves no file at the final path
      const src = setupSource(base);
      const target = join(base, "never-created.rvb");
      await expect(
        createBackup({
          to: target,
          snapshot: (to) => src.store.snapshot(to),
          filesDir: src.filesDir,
          logsDir: src.logsDir,
          onPhase: (phase) => {
            if (phase === "manifest") throw new Error("simulated disk full");
          },
        }),
      ).rejects.toThrow("simulated disk full");
      expect(existsSync(target)).toBe(false);
      src.store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("prepareRestoredStore recovers master key with recovery key, interrupts runs, clears sessions/jobs/keys/asks, sets standby, keeps originals", async () => {
    const base = makeTemp();
    try {
      const src = setupSource(base, { withRecovery: true, installation: "orig-1" });
      const agent = { id: "reviewer", version: 1, archived: true };
      const agentVersion = {
        id: "reviewer@1",
        version: 1,
        name: agent.id,
        purpose: "Review a patch",
        definition: { cli: "claude", instructions: "Review the changes.", max_tool_calls: 10 },
      };
      const skill = {
        id: "skill-1",
        name: "review",
        description: "Review a patch",
        on: false,
        revision: "revision-1",
      };
      const files = [
        { path: "SKILL.md", text: "---\nname: review\ndescription: Review a patch\n---\n" },
        { path: "notes.txt", text: "Keep notes." },
      ];
      const subscriber = id<"user">().parse("01900000-0000-7000-8000-000000000009");
      const finished = id<"execution">().parse("01900000-0000-7000-8000-000000000011");
      const active = id<"execution">().parse("01900000-0000-7000-8000-000000000012");
      const attempt = id<"attempt">().parse("01900000-0000-7000-8000-000000000013");
      const explanation = {
        source: attempt,
        result: {
          state: "done" as const,
          answer: { cause: "Missing file.", sure: "high" as const, lines: ["file missing"] },
        },
      };
      const project = id<"project">().parse(Bun.randomUUIDv7());
      const hookId = Bun.randomUUIDv7();
      const address = `https://receiver.example/${Bun.randomUUIDv7()}`;
      const vault = openVault(src.store, src.keysDir);
      if (!vault.ok) throw new Error("Vault missing.");
      const hook = {
        id: hookId,
        name: "Monitor",
        host: "receiver.example",
        lastFour: address.slice(-4),
        sealed: vault.value.seal(address, hookId, 1),
        revision: 1,
        on: true,
        ownNetwork: false,
        sign: false,
        waits: true,
        pipelines: "all" as const,
        endings: ["failed" as const],
        last: { at: 1000, status: 204 },
      };
      src.store.change((tx) => {
        tx.table("projects").add({
          id: project,
          name: "Site",
          createdBy: { user: subscriber },
          createdAt: 1000,
          webhooks: [hook],
        });
        tx.table("saved_agents").add(agent);
        tx.table("saved_agent_versions").add(agentVersion);
        tx.table("skills").add(skill);
        tx.table("skill_revisions").add({
          id: skill.revision,
          name: skill.name,
          description: skill.description,
          files,
        });
        tx.table("runs").add({
          id: "run-active" as RunId,
          project: "proj-1" as never,
          pipeline: "pipe-1" as never,
          version: 1,
          startKey: "sk-1",
          by: { user: "u1" as never },
          trust: "trusted",
          state: "running",
          begin: 1000,
          facts: {
            id: "run-active" as RunId,
            compiled: { pipeline: { name: "p", steps: [] }, steps: [] } as never,
            inputs: {},
            state: "running",
            wantStop: false,
            basis: 1,
            attempts: [
              {
                id: "att-1" as never,
                step: "build" as never,
                epoch: 1,
                state: "running",
                held: false,
                tries: 1,
                quiet: false,
                resumeUntil: 999999,
              },
            ],
          },
        });
        const queued = tx.table("runs").get("run-active" as RunId);
        if (!queued) throw new Error("Missing run");
        tx.table("runs").add({
          ...queued,
          id: "run-cleanup" as RunId,
          startKey: "sk-cleanup",
          state: "failed",
          facts: {
            ...queued.facts,
            id: "run-cleanup" as RunId,
            state: "failed",
            attempts: [],
            restartsExpired: true,
            spaceReleasedAt: 1100,
          },
        });
        tx.jobs.add({
          key: "tidy_up:queued",
          job: {
            do: "tidy_up",
            spaceCleanup: [
              { run: "run-cleanup" as RunId, generations: [], executions: [finished] },
            ],
          },
        });
        for (const execution of [finished, active]) {
          const done = execution === finished;
          tx.table("executions").add({
            id: execution,
            run: "run-active" as RunId,
            step: "build",
            attempt: execution,
            epoch: 0,
            generation: 1,
            position: 0,
            logOver: done,
            logDeleted: true,
            cleaned: done,
            begin: 1000,
            explanation: done ? explanation : { source: attempt },
          });
        }
        tx.table("sessions").add({
          id: "sess-1",
          user: "u1" as never,
          listener: "local",
          csrf: "c",
          createdAt: 1000,
          lastUsed: 1000,
          until: 999999,
        });
        tx.table("settings").add({
          id: "push_vapid",
          value: { publicKey: "public", sealed: "sealed-vapid" },
        });
        tx.table("telegram_bot").add({
          id: "telegram",
          generation: "original",
          sealed: "sealed fixture",
          on: true,
          projects: "all",
          notices: ["failed"],
          account: { id: "41", name: "Sam", user: subscriber },
        });
        tx.table("telegram_updates").add({
          id: id<"request">().parse(Bun.randomUUIDv7()),
          generation: "original",
          remote: 30,
          at: 1000,
          text: "/runs",
        });
        tx.table("telegram_messages").add({
          id: "notice",
          generation: "original",
          at: 1000,
          text: "Run failed",
        });
        tx.table("push_subscriptions").add({
          id: "sub-1",
          user: subscriber,
          session: "sess-1",
          device: "device-1",
          endpoint: "https://push.apple.com/endpoint",
          p256dh: "public",
          auth: "fixture",
        });
        tx.table("push_batches").add({
          id: "batch-1",
          user: subscriber,
          nextAt: 3000,
          pending: [{ test: "sub-1" }],
        });
        tx.table("desktop_notifications").add({
          id: "0000000000000001",
          user: subscriber,
          item: { backup: "Backup needs attention" },
        });
        tx.jobs.add({ key: "push:batch-1", job: { do: "push", batch: "batch-1" } });
        tx.table("api_keys").add({
          id: "key-1",
          user: "u1" as never,
          name: "cli",
          hash: "h",
          may: "read",
          projects: "all",
          createdAt: 1000,
        });
        tx.table("logins").add({
          id: "login-1" as never,
          agent: "claude",
          folder: "folder of a login",
          account: "me@example.com",
        });
        tx.jobs.add({ key: "j1", job: { do: "tidy_up" } });
        tx.table("asks").add({
          id: "ask-1" as never,
          kind: "approval",
          title: "ok?",
          text: "ok?",
          mayAnswer: [],
          basis: "b",
          state: "open",
        });
        tx.table("start_requests").add({
          id: "sr-1",
          pipeline: "pipe-1" as never,
          version: 1,
          inputs: {},
          by: { user: "u1" as never },
          startKey: "sr-1",
          origin: { starter: "owner", code: { none: true }, text: [] },
          state: "checking",
          at: 1000,
        });
        tx.table("settings").add({ id: "setup_code", value: "123456" });
        tx.table("settings").add({ id: "locked", value: "old lock" });
        tx.table("settings").add({ id: "update", value: true });
      });
      // Rows to verify that restore switches them off
      src.store.close();
      const raw = new Database(src.dbPath, { readwrite: true });
      const s1 = raw.prepare("INSERT INTO secrets (id, body) VALUES (?, ?)");
      s1.run("s1", JSON.stringify({ id: "s1", name: "TOKEN", on: true }));
      s1.finalize();
      const c1 = raw.prepare("INSERT INTO connections (id, body) VALUES (?, ?)");
      c1.run("c1", JSON.stringify({ id: "c1", name: "GH", on: true }));
      c1.finalize();
      raw.close(true);

      const reopen = openStore(src.dbPath, 1024 * 1024, src.installation);
      const backupSettings = {
        frequency: "weekly",
        hour: 7,
        timeZone: "America/New_York",
        limitBytes: 300_000_000,
      };
      reopen.change((tx) =>
        tx.table("settings").add({ id: "backup_settings", value: backupSettings }),
      );
      const backupFile = join(base, "full.rvb");
      await createBackup({
        to: backupFile,
        snapshot: (to) => reopen.snapshot(to),
        filesDir: src.filesDir,
        logsDir: src.logsDir,
        keysDir: src.keysDir,
        installation: src.installation,
        now: 5000,
      });
      reopen.close();

      // Credentials must be absent from the archive itself, including SQLite free pages.
      const extractSnapshot = join(base, "snapshot-only");
      const snapshotCheck = verifyBackup(backupFile, {
        recoveryKey: src.recoveryKey,
        extractTo: extractSnapshot,
      });
      expect(snapshotCheck.ok).toBe(true);
      const snapshotDb = new Database(join(extractSnapshot, "app", "app.db"), { readonly: true });
      expect(
        snapshotDb.prepare<{ count: number }, []>("SELECT COUNT(*) AS count FROM sessions").get()
          ?.count,
      ).toBe(0);
      expect(
        snapshotDb.prepare<{ count: number }, []>("SELECT COUNT(*) AS count FROM api_keys").get()
          ?.count,
      ).toBe(0);
      expect(
        snapshotDb
          .prepare<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM settings WHERE id = 'setup_code'",
          )
          .get()?.count,
      ).toBe(0);
      snapshotDb.close(false);
      expect(readFileSync(backupFile).includes(Buffer.from("sess-1"))).toBe(false);
      expect(readFileSync(backupFile).includes(Buffer.from("folder of a login"))).toBe(false);
      expect(readFileSync(backupFile).includes(Buffer.from("123456"))).toBe(false);
      expect(readFileSync(backupFile).includes(address)).toBe(false);

      // Restore WITH recovery key
      const extract1 = join(base, "restore-with-key");
      const keys1 = join(base, "keys-with-key");
      const v1 = verifyBackup(backupFile, { recoveryKey: src.recoveryKey, extractTo: extract1 });
      expect(v1.ok).toBe(true);
      if (!v1.ok) return;
      // An older backup may still have one.
      const older = new Database(join(extract1, "app", "app.db"), { readwrite: true });
      older.run("INSERT INTO logins (id, body) VALUES ('login-1', '{}')");
      older.close(true);
      const r1 = prepareRestoredStore({
        database: join(extract1, "app", "app.db"),
        installation: "new-1",
        keysDir: keys1,
        manifest: v1.value.manifest,
        recovery: v1.value.recovery,
        now: 6000,
      });
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        expect(r1.value.recoveryMissing).toBe(false);
        expect(r1.value.originals).toEqual(["orig-1"]);
      }
      expect(readFileSync(join(keys1, "master.1"))).toEqual(src.masterKey);

      const checkDb1 = new Database(join(extract1, "app", "app.db"), { readonly: true });
      expect(
        checkDb1
          .query(
            "SELECT json_extract(body, '$.value') AS value FROM settings WHERE id = 'backup_settings'",
          )
          .get(),
      ).toEqual({ value: JSON.stringify(backupSettings) });
      expect(
        checkDb1.query("SELECT json_extract(body, '$.webhooks[0]') AS address FROM projects").get(),
      ).toEqual({ address: JSON.stringify({ ...hook, on: false }) });
      const runRow1 = JSON.parse(
        checkDb1
          .prepare<{ body: string }, []>("SELECT body FROM runs WHERE id = 'run-active'")
          .get()?.body ?? "{}",
      );
      expect(runRow1.state).toBe("interrupted");
      expect(runRow1.facts.restartsExpired).toBe(true);
      const pendingCleanup = JSON.parse(
        checkDb1.query<{ body: string }, []>("SELECT body FROM runs WHERE id = 'run-cleanup'").get()
          ?.body ?? "{}",
      );
      expect(pendingCleanup).toMatchObject({
        spaceCleanupEnded: true,
        facts: { restartsExpired: true, spaceReleasedAt: 1100 },
      });
      expect(pendingCleanup.spaceFreedAt).toBeUndefined();
      expect(
        checkDb1.prepare<{ c: number }, []>("SELECT COUNT(*) AS c FROM sessions").get()?.c,
      ).toBe(0);
      expect(checkDb1.prepare<{ c: number }, []>("SELECT COUNT(*) AS c FROM logins").get()?.c).toBe(
        0,
      );
      expect(
        checkDb1.prepare<{ c: number }, []>("SELECT COUNT(*) AS c FROM api_keys").get()?.c,
      ).toBe(0);
      expect(checkDb1.prepare<{ c: number }, []>("SELECT COUNT(*) AS c FROM jobs").get()?.c).toBe(
        0,
      );
      expect(
        JSON.parse(
          checkDb1.prepare<{ body: string }, []>("SELECT body FROM asks WHERE id = 'ask-1'").get()
            ?.body ?? "{}",
        ).state,
      ).toBe("cancelled");
      expect(
        JSON.parse(
          checkDb1
            .prepare<{ body: string }, []>("SELECT body FROM start_requests WHERE id = 'sr-1'")
            .get()?.body ?? "{}",
        ).state,
      ).toBe("refused");
      expect(
        JSON.parse(
          checkDb1.prepare<{ body: string }, []>("SELECT body FROM secrets WHERE id = 's1'").get()
            ?.body ?? "{}",
        ),
      ).toMatchObject({ on: false });
      expect(
        JSON.parse(
          checkDb1
            .prepare<{ body: string }, []>("SELECT body FROM settings WHERE id = 'standby'")
            .get()?.body ?? "{}",
        ).value.originals,
      ).toEqual(["orig-1"]);
      expect(
        checkDb1
          .prepare<{ c: number }, []>(
            "SELECT COUNT(*) AS c FROM settings WHERE id IN ('locked', 'update')",
          )
          .get()?.c,
      ).toBe(0);
      expect(checkDb1.query("SELECT count(*) AS count FROM push_batches").get()).toEqual({
        count: 0,
      });
      expect(checkDb1.query("SELECT count(*) AS count FROM desktop_notifications").get()).toEqual({
        count: 0,
      });
      expect(
        checkDb1
          .query("SELECT json_extract(body, '$.session') AS session FROM push_subscriptions")
          .get(),
      ).toEqual({ session: "" });
      expect(
        checkDb1
          .query(
            "SELECT json_extract(body, '$.value.sealed') AS sealed FROM settings WHERE id = 'push_vapid'",
          )
          .get(),
      ).toEqual({ sealed: "sealed-vapid" });
      expect(
        JSON.parse(
          checkDb1.query<{ body: string }, []>("SELECT body FROM telegram_bot").get()?.body ?? "{}",
        ),
      ).toEqual({
        id: "telegram",
        generation: "original",
        projects: "all",
        notices: ["failed"],
        on: false,
        sealed: "sealed fixture",
      });
      expect(checkDb1.query("SELECT id FROM telegram_questions").all()).toEqual([]);
      expect(checkDb1.query("SELECT id FROM telegram_updates").all()).toEqual([]);
      expect(checkDb1.query("SELECT id FROM telegram_messages").all()).toEqual([]);
      expect(
        JSON.parse(
          checkDb1.query<{ body: string }, []>("SELECT body FROM skills").get()?.body ?? "{}",
        ),
      ).toEqual(skill);
      expect(
        JSON.parse(
          checkDb1.query<{ body: string }, []>("SELECT body FROM skill_revisions").get()?.body ??
            "{}",
        ).files,
      ).toEqual(files);
      expect(
        JSON.parse(
          checkDb1.query<{ body: string }, []>("SELECT body FROM saved_agents").get()?.body ?? "{}",
        ),
      ).toEqual(agent);
      expect(
        JSON.parse(
          checkDb1.query<{ body: string }, []>("SELECT body FROM saved_agent_versions").get()
            ?.body ?? "{}",
        ),
      ).toEqual(agentVersion);
      const execution = checkDb1.query<{ body: string }, [string]>(
        "SELECT body FROM executions WHERE id = ?",
      );
      expect(JSON.parse(execution.get(finished)?.body ?? "{}").explanation).toEqual(explanation);
      expect(JSON.parse(execution.get(active)?.body ?? "{}")).toMatchObject({
        cleaned: true,
        logOver: true,
        explanation: {
          result: { state: "failed", reason: "The explanation was interrupted by restore." },
        },
      });
      checkDb1.close(false);
      const restored = openStore(join(extract1, "app", "app.db"), 1024 * 1024, "new-1");
      const opened = openVault(restored, keys1);
      if (!opened.ok) throw new Error("Restored vault missing.");
      const restoredHook = restored.read((tx) => tx.table("projects").get(project)?.webhooks?.[0]);
      expect(
        Boolean(restoredHook && opened.value.open(restoredHook.sealed, hookId, 1) === address),
      ).toBe(true);
      restored.change((tx) => tx.table("runs").remove("run-active" as RunId));
      expect(restored.read((tx) => tx.table("executions").get(finished))).toBeUndefined();
      expect(restored.read((tx) => tx.table("executions").get(active))).toBeUndefined();
      restored.close();

      // Restore WITHOUT recovery key -> new master key, secrets marked "Enter it again."
      const extract2 = join(base, "restore-no-key");
      const keys2 = join(base, "keys-no-key");
      const v2 = verifyBackup(backupFile, { allowUnsealed: true, extractTo: extract2 });
      expect(v2.ok).toBe(true);
      if (!v2.ok) return;
      const r2 = prepareRestoredStore({
        database: join(extract2, "app", "app.db"),
        installation: "new-2",
        keysDir: keys2,
        manifest: v2.value.manifest,
        now: 6000,
      });
      expect(r2.ok).toBe(true);
      if (r2.ok) expect(r2.value.recoveryMissing).toBe(true);
      expect(readFileSync(join(keys2, "master.1")).equals(src.masterKey)).toBe(false);
      expect(existsSync(join(keys2, "seal"))).toBe(false);
      const checkDb2 = new Database(join(extract2, "app", "app.db"), { readonly: true });
      expect(
        JSON.parse(
          checkDb2.prepare<{ body: string }, []>("SELECT body FROM secrets WHERE id = 's1'").get()
            ?.body ?? "{}",
        ),
      ).toMatchObject({ on: false, problem: "Enter it again." });
      expect(
        JSON.parse(
          checkDb2
            .prepare<{ body: string }, []>("SELECT body FROM connections WHERE id = 'c1'")
            .get()?.body ?? "{}",
        ),
      ).toMatchObject({ on: false, problem: "Enter it again." });
      expect(
        JSON.parse(
          checkDb2.query<{ body: string }, []>("SELECT body FROM telegram_bot").get()?.body ?? "{}",
        ),
      ).toEqual({
        id: "telegram",
        generation: "original",
        projects: "all",
        notices: ["failed"],
        on: false,
      });
      expect(checkDb2.query("SELECT count(*) AS count FROM push_subscriptions").get()).toEqual({
        count: 0,
      });
      expect(checkDb2.query("SELECT id FROM settings WHERE id = 'push_vapid'").get()).toBeNull();
      expect(
        checkDb2
          .query("SELECT json_extract(body, '$.webhooks[0].sealed') AS sealed FROM projects")
          .get(),
      ).toEqual({ sealed: "" });
      checkDb2.close(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("refuses a backup database from a newer version of Runvo", () => {
    const base = makeTemp();
    try {
      const dbPath = join(base, "future.db");
      const db = new Database(dbPath, { create: true });
      db.run("PRAGMA user_version = 999");
      db.close(true);
      const res = prepareRestoredStore({
        database: dbPath,
        installation: "new-1",
        keysDir: join(base, "keys"),
        manifest: {
          kind: "manifest",
          version: 1,
          createdAt: 1,
          originals: [],
          files: [],
          sealed: false,
        },
        now: 1,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.problems[0]?.text).toContain("newer version of Runvo");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("unsealed manifest changes are noticed and a recovery key refuses a stripped seal", async () => {
    const base = makeTemp();
    try {
      const src = setupSource(base);
      const file = join(base, "plain.rvb");
      await createBackup({
        to: file,
        snapshot: (to) => src.store.snapshot(to),
        filesDir: src.filesDir,
        logsDir: src.logsDir,
        installation: src.installation,
      });
      const bytes = readFileSync(file);
      const changed = Buffer.from(bytes);
      const needle = Buffer.from(src.installation);
      const index = changed.lastIndexOf(needle);
      expect(index).toBeGreaterThan(0);
      changed[index + 5] = 88;
      const bad = join(base, "changed.rvb");
      writeFileSync(bad, changed);
      expect(verifyBackup(bad, { allowUnsealed: true }).ok).toBe(false);
      expect(verifyBackup(file, { recoveryKey: newRecoveryKey(), allowUnsealed: true }).ok).toBe(
        false,
      );
      src.store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a missing artifact is recorded without preventing backup", async () => {
    const base = makeTemp();
    try {
      const src = setupSource(base);
      src.store.change((tx) =>
        tx.table("artifacts").add({
          id: "missing-artifact" as FileId,
          run: "run-1" as RunId,
          step: "s" as never,
          execution: "e" as ExecutionId,
          name: "a",
          size: 1,
          at: 1,
        }),
      );
      const file = join(base, "missing.rvb");
      const result = await createBackup({
        to: file,
        snapshot: (to) => src.store.snapshot(to),
        filesDir: src.filesDir,
        logsDir: src.logsDir,
      });
      expect(result.manifest.missing).toEqual(["missing-artifact"]);
      expect(verifyBackup(file, { allowUnsealed: true }).ok).toBe(true);
      src.store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("attachments of the chat are in the backup; one that is lost is marked after a restore", async () => {
    const base = makeTemp();
    try {
      const src = setupSource(base);
      const row = { conversation: "c" as ConversationId, at: 1, name: "a.txt", size: 2, hash: "h" };
      const add = (name: string, more: object = {}) =>
        src.store.change((tx) =>
          tx.table("chat_files").add({ ...row, id: name as FileId, ...more }),
        );
      add("kept");
      add("lost");
      add("coming", { hash: undefined });
      add("removed", { gone: true });
      for (const name of ["kept", "coming", "removed"])
        writeFileSync(join(src.filesDir, name), "ab");
      const file = join(base, "chat.rvb");
      const result = await createBackup({
        to: file,
        snapshot: (to) => src.store.snapshot(to),
        filesDir: src.filesDir,
        logsDir: src.logsDir,
      });
      expect(
        result.manifest.files.filter(({ kind }) => kind === "file").map(({ name }) => name),
      ).toEqual(["kept"]);
      expect(result.manifest.missing).toEqual(["lost"]);
      const extracted = join(base, "extracted");
      const verified = verifyBackup(file, { allowUnsealed: true, extractTo: extracted });
      if (!verified.ok) throw new Error("The backup is broken.");
      expect(readFileSync(join(extracted, "files", "kept"), "utf8")).toBe("ab");
      const database = join(extracted, "app", "app.db");
      expect(
        prepareRestoredStore({
          database,
          installation: "restored-chat",
          keysDir: join(base, "new-keys"),
          manifest: verified.value.manifest,
          now: 2000,
        }).ok,
      ).toBe(true);
      const restored = openStore(database, 1024 * 1024, "restored-chat");
      expect(restored.read((tx) => tx.table("chat_files").get("lost" as FileId)?.missing)).toBe(
        true,
      );
      expect(
        restored.read((tx) => tx.table("chat_files").get("kept" as FileId)?.missing),
      ).toBeUndefined();
      restored.close();
      src.store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a missing log is recorded without preventing backup", async () => {
    const base = makeTemp();
    try {
      const src = setupSource(base);
      src.store.change((tx) =>
        tx.table("executions").add({
          id: "missing-log" as ExecutionId,
          run: "run-1" as RunId,
          step: "s" as never,
          attempt: "a",
          epoch: 1,
          generation: 1,
          position: 1,
          logOver: true,
          cleaned: true,
          begin: 1,
        }),
      );
      const file = join(base, "missing-log.rvb");
      const result = await createBackup({
        to: file,
        snapshot: (to) => src.store.snapshot(to),
        filesDir: src.filesDir,
        logsDir: src.logsDir,
      });
      expect(result.manifest.missing).toEqual(["missing-log"]);
      const extracted = join(base, "extracted");
      const verified = verifyBackup(file, { allowUnsealed: true, extractTo: extracted });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        const restored = prepareRestoredStore({
          database: join(extracted, "app", "app.db"),
          installation: "restored-log-test",
          keysDir: join(base, "new-keys"),
          manifest: verified.value.manifest,
          now: 2000,
        });
        expect(restored.ok).toBe(true);
        const db = new Database(join(extracted, "app", "app.db"), { readonly: true });
        const query = db.prepare<{ body: string }, []>(
          "SELECT body FROM executions WHERE id = 'missing-log'",
        );
        const row = query.get();
        query.finalize();
        expect(JSON.parse(row?.body ?? "{}")).toMatchObject({
          logDeleted: true,
          logMissing: "Missing from backup.",
        });
        db.close(true);
      }
      src.store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("startup cleanup removes temporary files left by a killed backup", async () => {
    const base = makeTemp();
    try {
      const src = setupSource(base);
      const folder = join(base, "backups");
      mkdirSync(folder);
      const staleDb = join(folder, ".snapshot-dead.db");
      const staleArchive = join(folder, ".runvo-backup-dead.tmp");
      writeFileSync(staleDb, "stale");
      writeFileSync(staleArchive, "stale");
      cleanupBackupTemps(folder);
      expect(existsSync(staleDb)).toBe(false);
      expect(existsSync(staleArchive)).toBe(false);
      src.store.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

const migrationsDir = join(import.meta.dir, "migrations");
const migrations = readdirSync(migrationsDir).sort();
for (const count of migrations.keys()) {
  if (count === 0) continue;
  // An update makes its backup with the new program, before it changes the old database.
  test(`the database of version ${count} can be backed up by this version, and restored`, async () => {
    const base = mkdtempSync(join(tmpdir(), "runvo-old-"));
    try {
      const file = join(base, "app.db");
      const db = new Database(file, { create: true });
      for (const name of migrations.slice(0, count))
        db.run(readFileSync(join(migrationsDir, name), "utf8"));
      db.run(`PRAGMA user_version = ${count}`);
      db.run("INSERT INTO projects (id, body) VALUES ('p1', '{}')");
      db.run("INSERT INTO sessions (id, body) VALUES ('s1', '{}')");
      const to = join(base, "old.backup");
      await createBackup({
        to,
        snapshot: async (at) => void db.run(`VACUUM INTO '${at}'`),
        filesDir: base,
        logsDir: base,
        installation: "one",
      });
      db.close(true);
      const extractTo = join(base, "restored");
      const checked = verifyBackup(to, { allowUnsealed: true, extractTo });
      if (!checked.ok) throw new Error(checked.problems[0]?.text);
      const database = join(extractTo, "app", "app.db");
      expect(
        prepareRestoredStore({
          database,
          installation: "two",
          keysDir: join(base, "keys"),
          manifest: checked.value.manifest,
          now: 1,
        }).ok,
      ).toBe(true);
      const restored = new Database(database, { readonly: true });
      expect(
        restored
          .query(
            "SELECT (SELECT COUNT(*) FROM projects) AS projects, (SELECT COUNT(*) FROM sessions) AS sessions",
          )
          .get(),
      ).toEqual({ projects: 1, sessions: 0 });
      restored.close(false);
    } finally {
      rmSync(base, { recursive: true });
    }
  });
}

test("a portable backup keeps project footer approval and the GitLab host, account and custom tool definitions and requires sign-in after restore", async () => {
  const base = makeTemp();
  const src = setupSource(base);
  try {
    const login = id<"login">().parse(Bun.randomUUIDv7());
    const project = id<"project">().parse(Bun.randomUUIDv7());
    const footer = { template: "Runvo · {run}", comments: true, descriptions: false };
    const host = "gitlab.example.org:8443";
    const account = { id: `glab/${host}/42`, host, account: "team.bot" };
    const row = {
      id: login,
      tool: "glab" as const,
      host,
      account: account.account,
      accountId: "42",
      name: "work",
      revision: 0,
      projects: [project],
      defaults: [project],
    };
    const custom = {
      id: "probe",
      image: "example.org/probe:1",
      digest: `example.org/probe@sha256:${"a".repeat(64)}`,
      commands: ["probe"],
      hosts: [],
      enabled: true,
    };
    const customLogin = {
      ...row,
      id: id<"login">().parse(Bun.randomUUIDv7()),
      tool: custom.id,
      host: undefined,
    };
    src.store.change((tx) => {
      tx.table("projects").add({
        id: project,
        name: "Site",
        footer,
        footerHint: "seen",
        createdBy: { service: "app", id: "test" },
        createdAt: 500,
      });
      tx.table("tool_logins").add({ ...row, folder: "login-folder", enabled: true });
      tx.table("tool_accounts").add(account);
      tx.table("tool_definitions").add(custom);
      tx.table("tool_logins").add({ ...customLogin, folder: "custom-folder", enabled: true });
    });
    const file = join(base, "gitlab.rvb");
    await createBackup({
      to: file,
      snapshot: (to) => src.store.snapshot(to),
      filesDir: src.filesDir,
      logsDir: src.logsDir,
      installation: src.installation,
    });
    const extracted = join(base, "extracted");
    const verified = verifyBackup(file, { allowUnsealed: true, extractTo: extracted });
    if (!verified.ok) throw new Error("Could not read the backup");
    const database = join(extracted, "app", "app.db");
    const installation = "restored";
    expect(
      prepareRestoredStore({
        database,
        installation,
        keysDir: join(base, "new-keys"),
        manifest: verified.value.manifest,
        now: 1000,
      }).ok,
    ).toBe(true);
    const store = openStore(database, 0, installation);
    try {
      expect(store.read((tx) => tx.table("projects").get(project))).toMatchObject({
        footer,
        footerHint: "seen",
      });
      expect(store.read((tx) => tx.table("tool_logins").get(login))).toEqual({
        ...row,
        enabled: false,
      });
      expect(store.read((tx) => tx.table("tool_accounts").get(account.id))).toEqual(account);
      expect(store.read((tx) => tx.table("tool_definitions").get(custom.id))).toEqual(custom);
      expect(store.read((tx) => tx.table("tool_logins").get(customLogin.id))).toEqual({
        ...customLogin,
        enabled: false,
      });
    } finally {
      store.close();
    }
  } finally {
    src.store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("backup and restore keep knowledge, including a done idea and its removed run and answer", async () => {
  const base = makeTemp();
  const src = setupSource(base);
  const project = id<"project">().parse(Bun.randomUUIDv7());
  const first = id<"knowledge">().parse(Bun.randomUUIDv7());
  const second = id<"knowledge">().parse(Bun.randomUUIDv7());
  const run = id<"run">().parse(Bun.randomUUIDv7());
  const attempt = id<"attempt">().parse(Bun.randomUUIDv7());
  const actor = { service: "app", id: "test" } as const;
  try {
    src.store.change((tx) => {
      tx.table("projects").add({ id: project, name: "Cache", createdAt: 1, createdBy: actor });
      for (const item of [first, second]) {
        tx.table("knowledge_items").add({
          id: item,
          project_id: project,
          kind: item === first ? "idea" : "finding",
          state: "in_use",
          topic: "packing",
          version: 1,
          created_at: 1,
          ...(item === first && { done_at: 2 }),
        });
        tx.table("knowledge_versions").add({
          id: `${item}/1`,
          item_id: item,
          version: 1,
          title: "Compress records",
          body: "Use the tar archive.",
          applies_when: "When making a snapshot.",
          actor,
          created_at: 1,
        });
      }
      tx.table("knowledge_sources").add({
        id: "source",
        item_id: first,
        kind: "link",
        ref: "https://example.com/archives",
        version: 1,
        seen_at: 1,
      });
      tx.table("knowledge_links").add({
        id: "link",
        from_id: first,
        to_id: second,
        relation: "supports",
      });
      const pull = "https://github.com/runvo/runvo/pull/13";
      tx.table("idea_runs").add({
        id: run,
        run_id: run,
        item_id: first,
        published_refs: [pull],
        change_edits: [[pull, "https://github.com/runvo/runvo/pull/14"]],
      });
      tx.table("idea_merges").add({ id: pull, at: 2 });
      tx.table("idea_answers").add({
        id: "answer",
        item_id: first,
        version: 1,
        verdict: "not_sure",
        sentence: "Too soon to tell.",
        at: 3,
      });
      tx.table("knowledge_uses").add({
        id: "use",
        item_id: first,
        version: 1,
        run_id: run,
        attempt_id: attempt,
        step_id: "build",
        at: 2,
        how: "given",
        verdict: "helped",
        sentence: "The archive was smaller.",
      });
    });
    const file = join(base, "knowledge.rvb");
    await createBackup({
      to: file,
      snapshot: (to) => src.store.snapshot(to),
      filesDir: src.filesDir,
      logsDir: src.logsDir,
      installation: src.installation,
    });
    const extracted = join(base, "extracted");
    const verified = verifyBackup(file, { allowUnsealed: true, extractTo: extracted });
    if (!verified.ok) throw new Error("Could not read the backup");
    const database = join(extracted, "app", "app.db");
    expect(
      prepareRestoredStore({
        database,
        installation: "restored",
        keysDir: join(base, "new-keys"),
        manifest: verified.value.manifest,
        now: 1000,
      }).ok,
    ).toBe(true);
    const store = openStore(database, 0, "restored");
    try {
      store.read((tx) => {
        expect(
          tx
            .searchKnowledge?.({ project, words: "packing compress", limit: 10 })
            .map(({ id }) => id)
            .sort(),
        ).toEqual([first, second].sort());
        expect(tx.table("knowledge_sources").get("source")?.item_id).toBe(first);
        expect(tx.table("knowledge_links").get("link")?.to_id).toBe(second);
        expect(tx.table("knowledge_uses").get("use")?.verdict).toBe("helped");
        expect(tx.table("knowledge_items").get(first)?.done_at).toBe(2);
        expect(tx.table("runs").get(run)).toBeUndefined();
        expect(tx.table("idea_runs").get(run)).toMatchObject({
          item_id: first,
          published_refs: ["https://github.com/runvo/runvo/pull/13"],
          change_edits: [
            ["https://github.com/runvo/runvo/pull/13", "https://github.com/runvo/runvo/pull/14"],
          ],
        });
        expect(tx.table("idea_merges").get("https://github.com/runvo/runvo/pull/13")?.at).toBe(2);
        expect(tx.table("idea_answers").find({ item_id: first })).toMatchObject([
          { verdict: "not_sure", sentence: "Too soon to tell.", at: 3 },
        ]);
      });
    } finally {
      store.close();
    }
  } finally {
    src.store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("backup retains run triggers and their history, and restore switches them off", async () => {
  const base = makeTemp();
  const src = setupSource(base);
  try {
    const project = id<"project">().parse(Bun.randomUUIDv7());
    const trigger = id<"trigger">().parse(Bun.randomUUIDv7());
    const target = id<"pipeline">().parse(Bun.randomUUIDv7());
    const source = id<"pipeline">().parse(Bun.randomUUIDv7());
    const follows = id<"run">().parse(Bun.randomUUIDv7());
    const settings = {
      source,
      endings: ["succeeded"],
      inputs: { pull_request: { from: "steps.pr.output.number" } },
    };
    const startKey = `run:${trigger}:${follows}`;
    src.store.change((tx) => {
      tx.table("triggers").add({
        id: trigger,
        project,
        pipeline: target,
        kind: "run",
        on: true,
        runSource: source,
        settings,
        by: { service: "app", id: "test" },
      });
      tx.table("start_requests").add({
        id: startKey,
        startKey,
        pipeline: target,
        version: 1,
        runTrigger: trigger,
        follows,
        followDepth: 1,
        inputs: { pull_request: 42 },
        at: 100,
        state: "pending",
        by: { service: "trigger", id: trigger },
        origin: { starter: "owner", code: { none: true }, text: [] },
      });
    });
    const file = join(base, "run-triggers.rvb");
    await createBackup({
      to: file,
      snapshot: (to) => src.store.snapshot(to),
      filesDir: src.filesDir,
      logsDir: src.logsDir,
      installation: src.installation,
    });
    const extracted = join(base, "extracted");
    const verified = verifyBackup(file, { allowUnsealed: true, extractTo: extracted });
    if (!verified.ok) throw new Error("Could not read the backup");
    const database = join(extracted, "app", "app.db");
    const installation = "restored";
    expect(
      prepareRestoredStore({
        database,
        installation,
        keysDir: join(base, "new-keys"),
        manifest: verified.value.manifest,
        now: 1000,
      }).ok,
    ).toBe(true);
    const store = openStore(database, 0, installation);
    try {
      expect(store.read((tx) => tx.table("triggers").get(trigger))).toMatchObject({
        on: false,
        kind: "run",
        runSource: source,
        settings,
      });
      expect(store.read((tx) => tx.table("start_requests").get(startKey))).toMatchObject({
        follows,
        state: "refused",
        problem: expect.stringContaining("restored"),
      });
    } finally {
      store.close();
    }
  } finally {
    src.store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("automatic backups compress data and skip unchanged contents without opening an archive", async () => {
  const base = makeTemp();
  const src = setupSource(base, { withRecovery: true });
  try {
    const artifact = "repeated" as FileId;
    const content = Buffer.from("This is a line of agent output.\n".repeat(8192));
    writeFileSync(join(src.filesDir, artifact), content);
    src.store.change((tx) =>
      tx.table("artifacts").add({
        id: artifact,
        run: "run-1" as RunId,
        step: "build" as never,
        execution: "ex" as ExecutionId,
        name: "out.txt",
        size: content.length,
        at: 1000,
      }),
    );
    const options = { ...src, snapshot: (to: string) => src.store.snapshot(to), now: 1000 };
    const first = await createBackup({
      ...options,
      to: join(base, "first.rvb"),
      automatic: { maxBytes: 1_000_000 },
    });
    expect(first?.size).toBeLessThan(content.length / 5);
    expect(first?.fingerprint).toBeDefined();
    const next = await createBackup({
      ...options,
      to: join(base, "next.rvb"),
      automatic: { maxBytes: 1_000_000, previous: first?.fingerprint },
      onPhase: (phase) => {
        if (phase === "manifest") throw new Error("An unchanged backup wrote an archive.");
      },
    });
    expect(next).toBeUndefined();
    expect(existsSync(join(base, "next.rvb"))).toBe(false);
  } finally {
    src.store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("legacy archives still extract, and an oversized zstd block is refused before writing its bytes", async () => {
  const base = makeTemp();
  const src = setupSource(base);
  try {
    const legacyDb = readFileSync(src.dbPath);
    const header = (data: object) => {
      const text = Buffer.from(JSON.stringify(data));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(text.length);
      return Buffer.concat([size, text]);
    };
    const legacy = join(base, "legacy.rvb");
    const entry = { kind: "db", name: "app.db", size: legacyDb.length };
    const manifest = {
      kind: "manifest",
      version: 2,
      createdAt: 1,
      originals: [],
      files: [{ ...entry, sha256: createHash("sha256").update(legacyDb).digest("hex") }],
      sealed: false,
    };
    writeFileSync(
      legacy,
      Buffer.concat([
        Buffer.from(BACKUP_MAGIC),
        header(entry),
        legacyDb,
        header(manifest),
        Buffer.alloc(4),
        createHash("sha256").update(JSON.stringify(manifest)).digest(),
      ]),
    );
    const restored = join(base, "legacy-extract");
    expect(verifyBackup(legacy, { allowUnsealed: true, extractTo: restored }).ok).toBe(true);
    expect(readFileSync(join(restored, "app", "app.db"))).toEqual(legacyDb);

    const compressed = join(base, "compressed.rvb");
    await createBackup({
      to: compressed,
      snapshot: (to) => src.store.snapshot(to),
      filesDir: src.filesDir,
      logsDir: src.logsDir,
    });
    const original = readFileSync(compressed);
    const firstHeader = BACKUP_MAGIC.length;
    const block = firstHeader + 4 + original.readUInt32BE(firstHeader);
    const oldLength = original.readUInt32BE(block);
    const packed = Bun.zstdCompressSync(Buffer.alloc(64 * 1024 + 1));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(packed.length);
    const body = Buffer.concat([
      original.subarray(0, block),
      length,
      packed,
      original.subarray(block + 4 + oldLength),
    ]);
    body.writeBigUInt64BE(
      original.readBigUInt64BE(original.length - 8) + BigInt(packed.length - oldLength),
      body.length - 8,
    );
    writeFileSync(compressed, body);
    const extracted = join(base, "oversized-extract");
    expect(verifyBackup(compressed, { allowUnsealed: true, extractTo: extracted }).ok).toBe(false);
    expect(readFileSync(join(extracted, "app", "app.db")).length).toBe(0);
  } finally {
    src.store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("failure after verification leaves the old final file intact and cleans the new attempt", async () => {
  const base = makeTemp();
  const src = setupSource(base, { withRecovery: true });
  try {
    const target = join(base, "safe.rvb");
    const options = {
      to: target,
      snapshot: (to: string) => src.store.snapshot(to),
      filesDir: src.filesDir,
      logsDir: src.logsDir,
      keysDir: src.keysDir,
    };
    await createBackup(options);
    const old = readFileSync(target);
    await expect(
      createBackup({
        ...options,
        now: 2,
        beforePublish: () => {
          throw new Error("ENOSPC");
        },
      }),
    ).rejects.toThrow("ENOSPC");
    expect(readFileSync(target)).toEqual(old);
    expect(readdirSync(base).filter((name) => name.startsWith("."))).toEqual([]);
  } finally {
    src.store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("a stopped backup cannot enter while the server owns the database", async () => {
  const base = makeTemp();
  const src = setupSource(base);
  try {
    const result = Bun.spawnSync([
      process.execPath,
      "-e",
      `
      import { snapshotStoppedStore } from "./packages/db/src/index.ts";
      await snapshotStoppedStore(Bun.argv[1], () => { throw new Error("Entered the backup"); });
    `,
      "--",
      src.dbPath,
    ]);
    expect(result.stderr.toString()).toContain("The app database is already open.");
    expect(result.stderr.toString()).not.toContain("Error: Entered the backup");
  } finally {
    src.store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("a restored chat keeps messages and the main agent choice but needs a new sign-in", async () => {
  const base = makeTemp();
  const src = setupSource(base);
  try {
    const conversation = id<"conversation">().parse(Bun.randomUUIDv7());
    const execution = id<"execution">().parse(Bun.randomUUIDv7());
    const login = id<"login">().parse(Bun.randomUUIDv7());
    src.store.change((tx) => {
      tx.table("logins").add({
        id: login,
        agent: "claude",
        main: true,
        folder: `main/login/${execution}`,
      });
      tx.table("settings").add({
        id: "main_agent",
        value: { agent: "claude", model: "cli-model" },
      });
      tx.table("conversations").add({
        id: conversation,
        title: "Chat from backup",
        request: "open",
        at: 5000,
        box: {
          id: execution,
          generation: 1,
          agent: "claude",
          folder: `main/login/${execution}`,
          login,
          model: "cli-model",
          cursor: 3,
          turn: 1,
          idleAt: 5000,
          message: "one",
        },
        sessions: { claude: execution },
        resume: {
          id: "provider-session",
          agent: "claude",
          folder: `main/login/${execution}`,
          model: "cli-model",
          check: { turns: [] },
        },
      });
      tx.table("chat_messages").add({
        id: "one",
        conversation,
        request: "send-one",
        at: 5000,
        text: "First message",
        via: "app",
        state: "running",
        order: "one",
        answer: "Partial reply",
      });
      tx.table("chat_messages").add({
        id: "two",
        conversation,
        request: "send-two",
        at: 5001,
        text: "Second message",
        via: "app",
        state: "waiting",
        order: "two",
      });
    });
    const file = join(base, "chat.rvb");
    await createBackup({
      to: file,
      snapshot: (to) => src.store.snapshot(to),
      filesDir: src.filesDir,
      logsDir: src.logsDir,
      installation: src.installation,
    });
    const extracted = join(base, "extracted");
    const verified = verifyBackup(file, { allowUnsealed: true, extractTo: extracted });
    if (!verified.ok) throw new Error("Could not read the backup.");
    const database = join(extracted, "app", "app.db");
    const installation = "restored-chat";
    expect(
      prepareRestoredStore({
        database,
        installation,
        keysDir: join(base, "new-keys"),
        manifest: verified.value.manifest,
        now: 6000,
      }).ok,
    ).toBe(true);
    const store = openStore(database, 0, installation);
    try {
      expect(store.read((tx) => tx.table("settings").get("main_agent")?.value)).toEqual({
        agent: "claude",
        model: "cli-model",
      });
      expect(store.read((tx) => tx.table("logins").get(login))).toBeUndefined();
      const found = store.read((tx) => tx.table("conversations").get(conversation));
      expect(found).toMatchObject({ title: "Chat from backup", restored: true });
      expect(found?.box).toBeUndefined();
      expect(found?.resume).toBeUndefined();
      expect(found?.sessions).toBeUndefined();
      expect(
        store.read((tx) => tx.table("chat_messages").find({ conversation }).reverse()),
      ).toMatchObject([
        { text: "First message", state: "interrupted", answer: "Partial reply" },
        { text: "Second message", state: "not_sent" },
      ]);
    } finally {
      store.close();
    }
  } finally {
    src.store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
