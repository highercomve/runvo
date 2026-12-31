import { afterEach, describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onPoint, type Point } from "@runvo/core";
import { createStore } from "@runvo/db";
import { openInstallation } from "@runvo/installation";
import { APP_DB, RUNNER_DB, readSetupState, runSetup } from "./index";

const dirs: string[] = [];

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "runvo-setup-test-"));
  dirs.push(root);
  const stateDir = join(root, "state");
  const volumes = {
    app: join(root, "vol-app"),
    runner: join(root, "vol-runner"),
    files: join(root, "vol-files"),
    run: join(root, "vol-run"),
    keys: join(root, "vol-keys"),
  };
  for (const dir of Object.values(volumes)) Bun.spawnSync(["mkdir", "-p", dir]);
  return { root, stateDir, volumes };
}

/** The real one keeps 512 MB free for a full disk. */
const smallStore = (file: string, installation?: string): void =>
  createStore(file, installation, 1024 * 1024);

function fakeJournal(file: string): void {
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}

afterEach(() => {
  onPoint(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runSetup", () => {
  test("creates markers, both databases and marks installation ready", async () => {
    const ws = workspace();
    const sharedFolder = join(ws.root, "vol-agent-shared");
    Bun.spawnSync(["mkdir", sharedFolder]);
    const options = {
      id: "inst-1",
      stateDir: ws.stateDir,
      volumes: ws.volumes,
      sharedFolder,
      createStore: smallStore,
      createJournal: fakeJournal,
    };
    const res = await runSetup(options);
    expect(res).toEqual({ ok: true, value: { id: "inst-1", alreadyReady: false } });
    expect(readSetupState(ws.stateDir)).toEqual({ ok: true, value: { id: "inst-1", ready: true } });
    expect(existsSync(join(ws.volumes.app, APP_DB))).toBe(true);
    expect(existsSync(join(ws.volumes.runner, RUNNER_DB))).toBe(true);

    const inst = openInstallation("inst-1");
    for (const [name, folder] of Object.entries(ws.volumes) as [
      "app" | "runner" | "files" | "run" | "keys",
      string,
    ][]) {
      expect((await inst.check(name, folder)).ok).toBe(true);
    }

    expect((await inst.check("agent-shared", sharedFolder)).ok).toBe(true);
    const again = await runSetup(options);
    expect(again).toEqual({ ok: true, value: { id: "inst-1", alreadyReady: true } });
    unlinkSync(join(sharedFolder, ".runvo-installation"));
    writeFileSync(join(sharedFolder, "foreign"), "Do not use this volume");
    expect(await runSetup(options)).toMatchObject({ ok: false, problems: [{ code: "locked" }] });
  }, 60_000);

  test("updates a ready installation by marking its new empty shared skills volume", async () => {
    const ws = workspace();
    const options = {
      id: "inst-shared-upgrade",
      stateDir: ws.stateDir,
      volumes: ws.volumes,
      createStore: smallStore,
      createJournal: fakeJournal,
    };
    expect((await runSetup(options)).ok).toBe(true);
    const sharedFolder = join(ws.root, "vol-agent-shared");
    Bun.spawnSync(["mkdir", sharedFolder]);
    expect(await runSetup({ ...options, sharedFolder })).toEqual({
      ok: true,
      value: { id: options.id, alreadyReady: true },
    });
    expect((await openInstallation(options.id).check("agent-shared", sharedFolder)).ok).toBe(true);
  });

  test("updates a ready installation by marking a new empty keys volume", async () => {
    const ws = workspace();
    expect(
      (
        await runSetup({
          id: "inst-upgrade",
          stateDir: ws.stateDir,
          volumes: ws.volumes,
          createStore: smallStore,
          createJournal: fakeJournal,
        })
      ).ok,
    ).toBe(true);
    for (const name of readdirSync(ws.volumes.keys)) unlinkSync(join(ws.volumes.keys, name));
    const updated = await runSetup({
      id: "inst-upgrade",
      stateDir: ws.stateDir,
      volumes: ws.volumes,
      createStore: smallStore,
      createJournal: fakeJournal,
    });
    expect(updated).toEqual({ ok: true, value: { id: "inst-upgrade", alreadyReady: true } });
    expect((await openInstallation("inst-upgrade").check("keys", ws.volumes.keys)).ok).toBe(true);
  }, 60_000);

  test("an update asks to stop a running server before marking keys", async () => {
    const ws = workspace();
    expect(
      (
        await runSetup({
          id: "inst-busy",
          stateDir: ws.stateDir,
          volumes: ws.volumes,
          createStore: smallStore,
          createJournal: fakeJournal,
        })
      ).ok,
    ).toBe(true);
    for (const name of readdirSync(ws.volumes.keys)) unlinkSync(join(ws.volumes.keys, name));
    const { openStore } = await import("@runvo/db");
    const running = openStore(join(ws.volumes.app, APP_DB), "inst-busy", 1024 * 1024);
    try {
      const update = await runSetup({
        id: "inst-busy",
        stateDir: ws.stateDir,
        volumes: ws.volumes,
        createStore: smallStore,
        createJournal: fakeJournal,
      });
      expect(update).toMatchObject({
        ok: false,
        problems: [{ text: expect.stringContaining("./start stop") }],
      });
    } finally {
      running.close();
    }
  }, 60_000);

  test("a lost keys volume explains recovery", async () => {
    const ws = workspace();
    expect(
      (
        await runSetup({
          id: "inst-lost-keys",
          stateDir: ws.stateDir,
          volumes: ws.volumes,
          createStore: smallStore,
          createJournal: fakeJournal,
        })
      ).ok,
    ).toBe(true);
    const { openStore } = await import("@runvo/db");
    const db = openStore(join(ws.volumes.app, APP_DB), "inst-lost-keys", 1024 * 1024);
    db.change((tx) => tx.table("settings").add({ id: "keys", value: { version: 1 } }));
    db.close();
    for (const name of readdirSync(ws.volumes.keys)) unlinkSync(join(ws.volumes.keys, name));
    const update = await runSetup({
      id: "inst-lost-keys",
      stateDir: ws.stateDir,
      volumes: ws.volumes,
      createStore: smallStore,
      createJournal: fakeJournal,
    });
    expect(update).toMatchObject({
      ok: false,
      problems: [{ text: expect.stringContaining("Restore a backup into a new folder") }],
    });
  }, 60_000);

  test.each(["setup.markers", "setup.first_database", "setup.databases"] satisfies Point[])(
    "resumes cleanly when killed at %s (row 84)",
    async (stopAt) => {
      const ws = workspace();
      const boom = new Error(`killed at ${stopAt}`);
      onPoint((point) => {
        if (point === stopAt) throw boom;
      });

      await expect(
        runSetup({
          id: "inst-crash",
          stateDir: ws.stateDir,
          volumes: ws.volumes,
          createStore: smallStore,
          createJournal: fakeJournal,
        }),
      ).rejects.toThrow(boom.message);
      // Not ready yet!
      expect(readSetupState(ws.stateDir)).toEqual({
        ok: true,
        value: { id: "inst-crash", ready: false },
      });

      // Clear crash hook and resume setup.
      onPoint(() => {});
      const resumed = await runSetup({
        id: "inst-crash",
        stateDir: ws.stateDir,
        volumes: ws.volumes,
        createStore: smallStore,
        createJournal: fakeJournal,
      });
      expect(resumed).toEqual({ ok: true, value: { id: "inst-crash", alreadyReady: false } });
      expect(readSetupState(ws.stateDir)).toEqual({
        ok: true,
        value: { id: "inst-crash", ready: true },
      });
      expect(existsSync(join(ws.volumes.app, APP_DB))).toBe(true);
      expect(existsSync(join(ws.volumes.runner, RUNNER_DB))).toBe(true);
    },
    60_000,
  );

  test("finishes a half-made database when killed inside createStore", async () => {
    const ws = workspace();
    const appDb = join(ws.volumes.app, APP_DB);

    // Simulate a crash inside createStore that leaves an empty/partial app.db file behind.
    const halfCreateStore = (file: string): void => {
      writeFileSync(file, "");
      throw new Error("killed inside createStore");
    };
    await expect(
      runSetup({
        id: "inst-half",
        stateDir: ws.stateDir,
        volumes: ws.volumes,
        createStore: halfCreateStore,
        createJournal: fakeJournal,
      }),
    ).rejects.toThrow("killed inside createStore");
    expect(existsSync(appDb)).toBe(true);
    expect(readSetupState(ws.stateDir)).toEqual({
      ok: true,
      value: { id: "inst-half", ready: false },
    });

    // Re-running setup calls createStore again and finishes the database so openStore can open it.
    let called = false;
    const realFinish = (file: string): void => {
      called = true;
      smallStore(file);
    };
    const res = await runSetup({
      id: "inst-half",
      stateDir: ws.stateDir,
      volumes: ws.volumes,
      createStore: realFinish,
      createJournal: fakeJournal,
    });
    expect(res).toEqual({ ok: true, value: { id: "inst-half", alreadyReady: false } });
    expect(called).toBe(true);
    const { openStore } = await import("@runvo/db");
    const store = openStore(appDb, undefined, 1024 * 1024);
    store.close();
  }, 60_000);

  test("locks the installation if a database or marker goes missing after ready (row 84)", async () => {
    const ws = workspace();
    expect(
      (
        await runSetup({
          id: "inst-ready",
          stateDir: ws.stateDir,
          volumes: ws.volumes,
          createStore: smallStore,
          createJournal: fakeJournal,
        })
      ).ok,
    ).toBe(true);

    unlinkSync(join(ws.volumes.runner, RUNNER_DB));
    const missingDb = await runSetup({
      id: "inst-ready",
      stateDir: ws.stateDir,
      volumes: ws.volumes,
      createStore: smallStore,
      createJournal: fakeJournal,
    });
    expect(missingDb.ok).toBe(false);
    expect(existsSync(join(ws.volumes.runner, RUNNER_DB))).toBe(false);
  }, 60_000);

  test("refuses a volume belonging to another installation and writes nothing (row 85)", async () => {
    const ws1 = workspace();
    const ws2 = workspace();
    expect(
      (
        await runSetup({
          id: "inst-first",
          stateDir: ws1.stateDir,
          volumes: ws1.volumes,
          createStore: smallStore,
          createJournal: fakeJournal,
        })
      ).ok,
    ).toBe(true);

    const beforeApp = readdirSync(ws1.volumes.app);
    // Point the second installation at the first installation's app volume.
    const res = await runSetup({
      id: "inst-second",
      stateDir: ws2.stateDir,
      volumes: { ...ws2.volumes, app: ws1.volumes.app },
      createStore: smallStore,
      createJournal: fakeJournal,
    });
    expect(res.ok).toBe(false);
    expect(readdirSync(ws1.volumes.app)).toEqual(beforeApp);
    // Nothing written to the second installation's other volumes either.
    expect(readdirSync(ws2.volumes.runner)).toEqual([]);
  }, 60_000);

  test("refuses a different id in the same stateDir", async () => {
    const ws = workspace();
    expect(
      (
        await runSetup({
          id: "inst-a",
          stateDir: ws.stateDir,
          volumes: ws.volumes,
          createStore: smallStore,
          createJournal: fakeJournal,
        })
      ).ok,
    ).toBe(true);
    const res = await runSetup({
      id: "inst-b",
      stateDir: ws.stateDir,
      volumes: ws.volumes,
      createStore: smallStore,
      createJournal: fakeJournal,
    });
    expect(res.ok).toBe(false);
  }, 60_000);

  test("refuses non-empty volume without marker", async () => {
    const ws = workspace();
    writeFileSync(join(ws.volumes.files, "stray"), "x");
    const res = await runSetup({
      id: "inst-c",
      stateDir: ws.stateDir,
      volumes: ws.volumes,
      createStore: smallStore,
      createJournal: fakeJournal,
    });
    expect(res.ok).toBe(false);
  });
});
