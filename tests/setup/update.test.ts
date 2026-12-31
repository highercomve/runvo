import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createStore, openStore } from "../../packages/db/src/store";
import { RUNNER_PROTOCOL_VERSION } from "../../packages/protocol/src/runner";
import { createJournal, runnerVersion } from "../../packages/runner/src/start/journal";

const root = resolve(import.meta.dir, "../..");
const installation = "update-test";

const migration =
  "CREATE TABLE update_proof (item TEXT NOT NULL); INSERT INTO update_proof VALUES ('saved');";

test("an update accepts a runner of every version so far, also the newest", async () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-update-versions-"));
  const unix = join(folder, "runner.sock");
  let protocolVersion = 0;
  const runner = Bun.serve({ unix, fetch: () => Response.json({ protocolVersion }) });
  try {
    const code =
      /ask_runner\(\) \{[\s\S]*? bun -e '([\s\S]*?)' "\$1"/.exec(
        await Bun.file(join(root, "update")).text(),
      )?.[1] ?? "";
    const accepted = async (version: number) => {
      protocolVersion = version;
      return (
        (await Bun.spawn([process.execPath, "-e", code, "check"], {
          env: { ...process.env, RUNVO_RUNNER_SOCKET: unix },
          stderr: "ignore",
        }).exited) === 0
      );
    };
    for (let version = 1; version <= RUNNER_PROTOCOL_VERSION; version++)
      expect([version, await accepted(version)]).toEqual([version, true]);
    expect(await accepted(RUNNER_PROTOCOL_VERSION + 1)).toBe(false);
  } finally {
    runner.stop(true);
    rmSync(folder, { recursive: true, force: true });
  }
});

test.each(["cancel", "resume"])(
  "an interrupted update can %s with an older plan and a new shared volume",
  (action) => {
    const folder = mkdtempSync(join(tmpdir(), "runvo-update-plan-"));
    try {
      for (const part of ["docker", "packages", "apps", "tests/fakes", "bin", ".runvo"])
        mkdirSync(join(folder, part), { recursive: true });
      for (const part of [
        "update",
        "docker/agent-home.sh",
        "docker/backup-folder.sh",
        "docker/stamp.sh",
        "package.json",
        "bun.lock",
      ])
        cpSync(join(root, part), join(folder, part));
      writeFileSync(
        join(folder, ".runvo.env"),
        "RUNVO_INSTALLATION=update-test\nRUNVO_PROJECT=update-test\n",
      );
      writeFileSync(join(folder, ".runvo/installation.json"), '{"ready":true}');
      writeFileSync(join(folder, ".runvo/update"), action === "cancel" ? "drain\n" : "install\n");
      writeFileSync(join(folder, ".runvo/update-plan"), "old 13 1 13 1 0 0 0 stamp 0\n");
      writeFileSync(
        join(folder, "bin/docker"),
        `#!/bin/bash
case "$1 $2" in
  'image inspect')
    if [[ "\${*: -1}" = *:old ]]; then [ "$RUNVO_TEST_ACTION" = cancel ]; exit; fi
    if [[ "\${*: -1}" = *-setup:* ]]; then test -f .runvo/setup-built; exit; fi
    if [[ "$*" = *--format* ]]; then echo sha256:helper; fi ;;
  build*) touch .runvo/setup-built ;;
  'volume inspect')
    if [ "$3" = -f ]; then
      if [[ "$4" = *runvo.volume* ]]; then echo update-test/tool-logins; elif [[ "$4" = *runvo.installation* ]]; then echo update-test; else echo service; fi
    fi ;;
  'run --rm')
    case "\${*: -2}" in
      'agent-shared mark')
        if [[ "\${*: -5:1}" = *:old ]]; then echo 'The database is required.' >&2; exit 1; fi
        test -f .runvo/setup-built || exit 1
        touch .runvo/shared-marked ;;
      'app finish') ;;
      *) printf '13\\n1\\n' ;;
    esac ;;
  'ps -q') if [[ "$*" = *service=runner* ]]; then echo runner; fi ;;
  compose*) test -f .runvo/shared-marked ;;
esac
`,
        { mode: 0o755 },
      );
      const run = Bun.spawnSync(["bash", "./update", ...(action === "cancel" ? ["cancel"] : [])], {
        cwd: folder,
        env: {
          ...process.env,
          PATH: `${join(folder, "bin")}:${process.env.PATH}`,
          RUNVO_TEST_ACTION: action,
        },
      });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      expect(run.stdout.toString()).toContain(
        action === "cancel" ? "Update cancelled." : "Runvo is up to date.",
      );
      if (action === "resume")
        expect(run.stderr.toString()).toContain("Enable Docker's containerd image store");
      expect(existsSync(join(folder, ".runvo/shared-marked"))).toBe(true);
      expect(existsSync(join(folder, ".runvo/update"))).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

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
      const run = (at: string) =>
        Bun.spawnSync([process.execPath, driver, database, installation, at], { cwd: folder });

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
        expect(() => openStore(database, 0, installation)).toThrow(
          "This database needs a newer version of Runvo.",
        );
      } else expect(runnerVersion(database)).toBe((before ?? 0) + 1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
}
