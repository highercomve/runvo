import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createStore, openStore } from "../../packages/db/src/store";
import { createJournal, runnerVersion } from "../../packages/runner/src/start/journal";

const root = resolve(import.meta.dir, "../..");
const installation = "update-test";
const migration = "CREATE TABLE update_proof (item TEXT NOT NULL); INSERT INTO update_proof VALUES ('saved');";

for (const kind of ["runner", "app"] as const) {
  test(`row 27: ${kind} migration survives a kill before, inside and after its transaction`, () => {
    const folder = mkdtempSync(join(tmpdir(), "runvo-schema-"));
    try {
      symlinkSync(join(root, "node_modules"), join(folder, "node_modules"));
      const src = kind === "app" ? "packages/db/src" : "packages/runner/src/start";
      const updated = join(folder, "updated");
      cpSync(join(root, src), updated, { recursive: true });
      const migrations = join(updated, "migrations");
      mkdirSync(migrations, { recursive: true });
      writeFileSync(join(migrations, "099.sql"), migration);
      const module = join(updated, kind === "app" ? "store.ts" : "journal.ts");
      const driver = join(folder, "migrate.ts");
      writeFileSync(
        driver,
        `
        import { onPoint } from "@runvo/core";
        import { ${kind === "app" ? "migrateApp, openStore" : "migrateJournal, makeJournal"} } from ${JSON.stringify(module)};
        const [file, installation, when] = process.argv.slice(2);
        onPoint((point) => { if (point === "update.${kind}_" + when) process.kill(process.pid, "SIGKILL"); });
        if (when === "open") ${kind === "app" ? "openStore(file, 0, installation).close()" : "makeJournal({ database: file, installation }, 1)"};
        else ${kind === "app" ? "migrateApp(file, installation, () => { if (when === 'cancel') throw new Error('cancelled'); })" : "migrateJournal({ database: file, installation })"};
      `,
      );
      const database = join(folder, `${kind}.db`);
      if (kind === "app") {
        createStore(database, installation, 0);
        const store = openStore(database, 0, installation);
        store.change((tx) => tx.table("settings").add({ id: "proof", value: "original" }));
        store.close();
      } else createJournal(database, installation, 1);
      const run = (at: string) => Bun.spawnSync([process.execPath, driver, database, installation, at], { cwd: folder });
      const version = () => {
        const db = new Database(database, { readonly: true });
        try {
          return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
        } finally {
          db.close(true);
        }
      };
      const before = version();
      const unopened = run("open");
      expect(unopened.exitCode).not.toBe(0);
      expect(unopened.stderr.toString()).toContain("Run ./update");
      if (kind === "app") {
        const cancelled = run("cancel");
        expect(cancelled.stderr.toString()).toContain("cancelled");
        expect(version()).toBe(before);
      }
      for (const when of ["before", "inside", "after"]) {
        const killed = run(when);
        expect(killed.signalCode, killed.stderr.toString()).toBe("SIGKILL");
        expect(version()).toBe((before ?? 0) + (when === "after" ? 1 : 0));
      }
      expect(run("again").exitCode).toBe(0);
      const db = new Database(database, { readonly: true });
      try {
        expect(db.query("SELECT item FROM update_proof").all()).toEqual([{ item: "saved" }]);
      } finally {
        db.close(true);
      }
      if (kind === "app") {
        expect(() => openStore(database, 0, installation)).toThrow("This database needs a newer version of Runvo.");
      } else expect(runnerVersion(database)).toBe((before ?? 0) + 1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
}
