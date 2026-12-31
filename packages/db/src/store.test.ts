import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConversationId, id } from "@runvo/core";
import { storeContract } from "@runvo/fakes/store.contract";
import { createStore, migrateApp, openStore, unusedKnowledgePage } from "./store";

const small = 1024 * 1024;

const folders: string[] = [];

const fresh = () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-store-"));
  folders.push(folder);
  return join(folder, "app.db");
};

function oldSchema(file: string, newest: string): Database {
  const db = new Database(file);
  const dir = join(import.meta.dir, "migrations");
  const files = readdirSync(dir)
    .filter((name) => /^\d{3}\.sql$/.test(name) && name <= newest)
    .sort();
  for (const name of files) db.run(readFileSync(join(dir, name), "utf8"));
  db.run(`PRAGMA user_version = ${files.length}`);
  return db;
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

storeContract("SQLite", () => {
  const file = fresh();
  createStore(file, undefined, small);
  return openStore(file, small);
});

test("only setup creates the database and keeps its reserved space", () => {
  const file = fresh();
  expect(() => openStore(file)).toThrow();
  expect(statSync(file, { throwIfNoEntry: false })).toBeUndefined();
  createStore(file);
  const reserved = 256 * 1024 * 1024;
  expect(statSync(file).size).toBeGreaterThanOrEqual(reserved);
  expect(statSync(`${file}-wal`).size).toBeGreaterThanOrEqual(reserved);
}, 30_000);

test("webhook recovery needs no table beyond the schema through migration 036", () => {
  const file = fresh();
  using database = oldSchema(file, "036.sql");
  const tables = database.query(
    "SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
  );
  expect(tables.get()).toEqual({ count: 68 });
});

test("the desktop notification table retains only the newest 256 events", () => {
  const file = fresh();
  createStore(file, undefined, small);
  using db = new Database(file);
  const insert = db.prepare("INSERT INTO desktop_notifications (id, body) VALUES (?, ?)");
  db.transaction(() => {
    for (let index = 1; index <= 300; index++)
      insert.run(String(index).padStart(16, "0"), JSON.stringify({ user: "owner" }));
  })();
  expect(
    db
      .query(
        "SELECT count(*) AS count, min(id) AS oldest, max(id) AS newest FROM desktop_notifications",
      )
      .get(),
  ).toEqual({
    count: 256,
    oldest: "0000000000000045",
    newest: "0000000000000300",
  });
});

test("a snapshot contains committed data and stays independent of later writes", async () => {
  const file = fresh();
  const backup = `${file}.backup`;
  createStore(file, undefined, small);
  const store = openStore(file, small);
  try {
    store.change((tx) => tx.table("settings").add({ id: "one", value: 1 }));
    await store.snapshot(backup);
    store.change((tx) => tx.table("settings").remove("one"));
    const saved = openStore(backup, small);
    try {
      expect(saved.read((tx) => tx.table("settings").get("one"))).toEqual({ id: "one", value: 1 });
    } finally {
      saved.close();
    }
  } finally {
    store.close();
  }
});

const runChild = (body: string, ...args: string[]) =>
  Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { openStore } from ${JSON.stringify(join(import.meta.dir, "store.ts"))};\n${body}`,
      "--",
      ...args,
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    },
  );

test("a second process cannot open the database until the owner closes", async () => {
  const file = fresh();
  createStore(file, undefined, small);
  const store = openStore(file, small);
  const probe = `
    try {
      openStore(process.argv[1], 1024 * 1024).close();
      console.log("opened");
    } catch (error) {
      console.log(error.code);
    }
  `;
  try {
    const child = runChild(probe, file);
    expect((await new Response(child.stdout).text()).trim()).toBe("SQLITE_BUSY");
    expect(await child.exited).toBe(0);
  } finally {
    store.close();
  }
  const child = runChild(probe, file);
  expect((await new Response(child.stdout).text()).trim()).toBe("opened");
  expect(await child.exited).toBe(0);
});

async function killWriters(rounds: number): Promise<number> {
  const file = fresh();
  createStore(file, undefined, small);
  let committed = 0;
  for (let index = 0; index < rounds; index++) {
    const child = runChild(
      `
        const [file, key] = process.argv.slice(1);
        const store = openStore(file, 1024 * 1024);
        store.change((tx) => {
          tx.events.add({ at: 1, about: {}, is: key, data: null });
          process.stdout.write("writing");
          tx.jobs.add({ key, job: { do: "tidy_up" } });
          for (let i = 0; i < 48; i++) tx.table("settings").add({ id: key + "/" + i, value: key.repeat(1024) });
        });
        setInterval(() => {}, 1000);
      `,
      file,
      String(index),
    );
    const reader = child.stdout.getReader();
    try {
      const signal = await reader.read();
      expect(new TextDecoder().decode(signal.value)).toBe("writing");
      const delay = Math.floor(Math.random() * 7);
      if (delay > 0) await Bun.sleep(delay);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      await reader.cancel();
    }
    expect(child.signalCode).toBe("SIGKILL");
    const store = openStore(file, small);
    try {
      store.change((tx) => {
        const key = String(index);
        const event = tx.events.after(committed, 2);
        const rows = tx.table("settings").find({ value: key.repeat(1024) });
        const job = tx.jobs.take(1, 1);
        if (event.length === 0) {
          expect(rows).toEqual([]);
          expect(job).toBeUndefined();
        } else {
          committed++;
          expect(event).toEqual([{ number: committed, at: 1, about: {}, is: key, data: null }]);
          expect(rows.map((row) => row.id).sort()).toEqual(
            Array.from({ length: 48 }, (_, i) => `${key}/${i}`).sort(),
          );
          if (!job) throw new Error("A committed transaction lost its job.");
          expect(job.key).toBe(key);
          expect(tx.jobs.done(job.id, job.lease)).toBe(true);
          for (const row of rows) tx.table("settings").remove(row.id);
        }
      });
    } finally {
      store.close();
    }
  }
  return committed;
}

test("200 random process kills preserve whole transactions and their jobs", async () => {
  const [a, b] = await Promise.all([killWriters(100), killWriters(100)]);
  expect(a + b).toBeGreaterThan(0);
  expect(a + b).toBeLessThan(200);
}, 180_000);

test("a caught SQLite rollback cannot save more work", () => {
  const file = fresh();
  createStore(file, undefined, small);
  const raw = new Database(file);
  raw.run(
    "CREATE TRIGGER stop BEFORE INSERT ON settings WHEN NEW.id = 'stop' BEGIN SELECT RAISE(ROLLBACK, 'rolled back'); END",
  );
  raw.close(true);
  const store = openStore(file, small);
  try {
    expect(() =>
      store.change((tx) => {
        const table = tx.table("settings");
        table.add({ id: "before", value: 1 });
        expect(() => table.add({ id: "stop", value: 1 })).toThrow("rolled back");
        expect(() => table.add({ id: "after", value: 1 })).toThrow();
        expect(() => store.change(() => 1)).toThrow();
      }),
    ).toThrow();
    expect(store.read((tx) => tx.table("settings").find())).toEqual([]);
  } finally {
    store.close();
  }
});

test("a snapshot refuses an existing destination or SQLite sidecar", async () => {
  const file = fresh();
  createStore(file, undefined, small);
  const store = openStore(file, small);
  try {
    for (const ending of ["", "-wal", "-shm", "-journal"]) {
      const to = `${file}.backup${ending || "-existing"}`;
      const existing = to + ending;
      writeFileSync(existing, "keep");
      await expect(store.snapshot(to)).rejects.toThrow();
      expect(readFileSync(existing, "utf8")).toBe("keep");
    }
  } finally {
    store.close();
  }
});

test.each(["PRAGMA wal_checkpoint(PASSIVE)", "DELETE FROM reserve"])(
  "a reserve failure at %s leaves no padding and the write still fits",
  (fault) => {
    const file = fresh();
    createStore(file, undefined, small);
    const store = openStore(file, small);
    try {
      store.change((tx) =>
        tx.table("settings").add({ id: "consume", value: "x".repeat(2 * small) }),
      );
      const run = Database.prototype.run;
      let interrupted = false;
      const spy = spyOn(Database.prototype, "run").mockImplementation(function (
        this: Database,
        ...args: Parameters<Database["run"]>
      ) {
        if (!interrupted && args[0] === fault) {
          interrupted = true;
          throw new Error("refill ran out of space");
        }
        return run.apply(this, args);
      });
      try {
        store.change((tx) => tx.table("settings").add({ id: "fits", value: true }));
      } finally {
        spy.mockRestore();
      }
      expect(interrupted).toBe(true);
      expect(store.read((tx) => tx.table("settings").get("fits")?.value)).toBe(true);
    } finally {
      store.close();
    }
    const raw = new Database(file);
    try {
      expect(raw.query("SELECT count(*) AS total FROM reserve").get()).toEqual({ total: 0 });
    } finally {
      raw.close(true);
    }
  },
);

test("opening releases padding left by a process killed after the padding commit", async () => {
  const file = fresh();
  createStore(file, undefined, small);
  const child = runChild(
    `
      const { Database } = await import("bun:sqlite");
      const { writeSync } = await import("node:fs");
      const run = Database.prototype.run;
      Database.prototype.run = function (sql, ...args) {
        if (sql === "PRAGMA wal_checkpoint(PASSIVE)") {
          writeSync(1, "padding saved");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return run.call(this, sql, ...args);
      };
      openStore(process.argv[1], 4 * 1024 * 1024);
    `,
    file,
  );
  const reader = child.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("padding saved");
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await reader.cancel();
  }
  expect(child.signalCode).toBe("SIGKILL");
  const raw = new Database(file);
  try {
    expect(raw.query("SELECT count(*) AS total FROM reserve").get()).toEqual({ total: 4 });
  } finally {
    raw.close(true);
  }
  const store = openStore(file, 0);
  try {
    store.change((tx) => tx.table("settings").add({ id: "after", value: true }));
  } finally {
    store.close();
  }
  const recovered = new Database(file);
  try {
    expect(recovered.query("SELECT count(*) AS total FROM reserve").get()).toEqual({ total: 0 });
  } finally {
    recovered.close(true);
  }
});

test("executions by attempt and open logs are found with an index", () => {
  const file = fresh();
  createStore(file, undefined, small);
  const store = openStore(file, small);
  const asked: string[] = [];
  const prepare = Database.prototype.prepare;
  const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["prepare"]>
  ) {
    asked.push(args[0]);
    return prepare.apply(this, args);
  } as typeof prepare);
  try {
    store.read((tx) => tx.table("executions").find({ attempt: "a" }, { limit: 1 }));
    store.read((tx) => tx.table("executions").find({ logOver: false }));
  } finally {
    spy.mockRestore();
    store.close();
  }
  const raw = new Database(file);
  try {
    const plans = asked
      .filter((sql) => sql.includes("FROM executions"))
      .map(
        (sql) =>
          raw.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql.replaceAll("?", "1")}`).get()
            ?.detail,
      );
    expect(plans).toEqual([
      expect.stringContaining("USING INDEX executions_attempt"),
      expect.stringContaining("USING INDEX executions_open_log"),
    ]);
  } finally {
    raw.close(true);
  }
});

test("item 2b: app.db stores the installation id and rejects a foreign one without writing", async () => {
  const { storeProblem } = await import("./store");
  const file = fresh();
  createStore(file, "install-a", small);
  expect(storeProblem(file, "install-a")).toBeUndefined();
  expect(storeProblem(file, "install-b")).toContain("installation");
  expect(storeProblem(`${file}-missing`, "install-a")).toContain("missing");
});

test("the previous app database migrates with its saved data and opens with browser push tables", () => {
  const file = fresh();
  const old = new Database(file);
  try {
    const dir = join(import.meta.dir, "migrations");
    const previous = readdirSync(dir)
      .filter((name) => /^\d{3}\.sql$/.test(name) && name < "012.sql")
      .sort();
    for (const migration of previous) old.run(readFileSync(join(dir, migration), "utf8"));
    old.run(`PRAGMA user_version = ${previous.length}`);
    old.run("INSERT INTO settings (id, body) VALUES (?, ?)", [
      "owner_set_up",
      '{"id":"owner_set_up","value":true}',
    ]);
  } finally {
    old.close(true);
  }
  migrateApp(file);
  const store = openStore(file, small);
  try {
    expect(store.read((tx) => tx.table("settings").get("owner_set_up")?.value)).toBe(true);
    expect(store.read((tx) => tx.table("push_subscriptions").find())).toEqual([]);
    expect(store.read((tx) => tx.table("push_batches").find())).toEqual([]);
  } finally {
    store.close();
  }
});

test("an app database from before shared skills migrates and reopens with the owner's data", () => {
  const file = fresh();
  const old = new Database(file);
  try {
    const dir = join(import.meta.dir, "migrations");
    const previous = readdirSync(dir)
      .filter((name) => /^\d{3}\.sql$/.test(name) && name < "013.sql")
      .sort();
    for (const migration of previous) old.run(readFileSync(join(dir, migration), "utf8"));
    old.run(`PRAGMA user_version = ${previous.length}`);
    old.run("INSERT INTO settings (id, body) VALUES (?, ?)", [
      "owner_set_up",
      '{"id":"owner_set_up","value":true}',
    ]);
  } finally {
    old.close(true);
  }

  migrateApp(file);
  const store = openStore(file, small);
  try {
    expect(store.read((tx) => tx.table("settings").get("owner_set_up")?.value)).toBe(true);
    expect(store.read((tx) => tx.table("skills").find())).toEqual([]);
    expect(store.read((tx) => tx.table("skill_revisions").find())).toEqual([]);
  } finally {
    store.close();
  }
});

test("a database with shared skills migrates to memories and keeps them in snapshots", async () => {
  const file = fresh();
  const old = new Database(file);
  try {
    const dir = join(import.meta.dir, "migrations");
    const previous = readdirSync(dir)
      .filter((name) => /^\d{3}\.sql$/.test(name) && name < "014.sql")
      .sort();
    for (const migration of previous) old.run(readFileSync(join(dir, migration), "utf8"));
    old.run(`PRAGMA user_version = ${previous.length}`);
    old.run("INSERT INTO settings (id, body) VALUES (?, ?)", [
      "owner_set_up",
      '{"id":"owner_set_up","value":true}',
    ]);
  } finally {
    old.close(true);
  }
  migrateApp(file);
  const store = openStore(file, small);
  const memory = id<"knowledge">().parse(Bun.randomUUIDv7());
  const actor = { service: "app", id: "app" } as const;
  const version = {
    id: `${memory}/1`,
    item_id: memory,
    version: 1,
    title: "DB changes",
    applies_when: "When running tests.",
    body: "Use a temporary file.",
    actor,
    created_at: 1,
  };
  const backup = `${file}.backup`;
  try {
    expect(store.read((tx) => tx.table("settings").get("owner_set_up")?.value)).toBe(true);
    store.change((tx) => {
      const items = tx.table("knowledge_items");
      const item = {
        id: memory,
        project_id: null,
        kind: "lesson",
        state: "suggested",
        version: 1,
        created_at: 1,
      } as const;
      items.add(item);
      tx.table("knowledge_versions").add(version);
      expect(items.replace(item, { ...item, state: "in_use" })).toBe(true);
      tx.table("knowledge_decisions").add({
        id: "decision",
        item_id: memory,
        version: 1,
        decision: "approve",
        actor,
        at: 2,
      });
    });
    expect(() =>
      store.change((tx) =>
        tx.table("knowledge_versions").replace(version, { ...version, body: "Changed" }),
      ),
    ).toThrow("versions never change");
    await store.snapshot(backup);
  } finally {
    store.close();
  }
  const restored = openStore(backup, small);
  try {
    expect(restored.read((tx) => tx.table("knowledge_versions").get(version.id))).toEqual(version);
    expect(
      restored
        .read((tx) => tx.table("knowledge_items").find({ project_id: null, state: "in_use" }))
        .map(({ id }) => id),
    ).toEqual([memory]);
    expect(
      restored.read((tx) => tx.table("knowledge_decisions").find({ item_id: memory })[0]?.decision),
    ).toBe("approve");
  } finally {
    restored.close();
  }
});

test("the tool login and saved agent migrations open the older database and preserve existing settings", () => {
  const file = fresh();
  const db = oldSchema(file, "014.sql");
  db.query("INSERT INTO settings (id, body) VALUES (?, ?)").run(
    "tool-migration-test",
    JSON.stringify({ id: "tool-migration-test", value: "kept" }),
  );
  db.close(true);
  migrateApp(file);
  const store = openStore(file, small);
  try {
    const login = id<"login">().parse(Bun.randomUUIDv7());
    store.change((tx) =>
      tx.table("tool_logins").add({
        id: login,
        tool: "gh",
        name: "work",
        projects: [],
        defaults: [],
        enabled: false,
        revision: 0,
      }),
    );
    expect(store.read((tx) => tx.table("tool_logins").get(login)?.name)).toBe("work");
    const saved = {
      id: "reviewer@1",
      name: "reviewer",
      version: 1,
      purpose: "Review changes",
      definition: { cli: "claude" },
    };
    store.change((tx) => tx.table("saved_agent_versions").add(saved));
    expect(() =>
      store.change((tx) =>
        tx.table("saved_agent_versions").replace(saved, { ...saved, purpose: "Changed" }),
      ),
    ).toThrow("versions never change");
    expect(store.read((tx) => tx.table("saved_agent_versions").get(saved.id))).toEqual(saved);
    expect(store.read((tx) => tx.table("settings").get("tool-migration-test")?.value)).toBe("kept");
  } finally {
    store.close();
  }
});

test("the GitLab migration keeps GitHub login folders and an in-flight account check", () => {
  const file = fresh();
  const db = oldSchema(file, "016.sql");
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const execution = id<"execution">().parse(Bun.randomUUIDv7());
  const check = id<"execution">().parse(Bun.randomUUIDv7());
  const project = id<"project">().parse(Bun.randomUUIDv7());
  const selection = {
    tool: "gh",
    id: login,
    name: "work",
    account: "github-bot",
    accountId: "42",
    folder: "saved-folder",
  } as const;
  const loginRow = {
    ...selection,
    enabled: true,
    projects: [project],
    defaults: [project],
    revision: 3,
  };
  db.query("INSERT INTO tool_logins (id, body) VALUES (?, ?)").run(login, JSON.stringify(loginRow));
  db.query("INSERT INTO tool_accounts (id, body) VALUES (?, ?)").run(
    "gh/42",
    JSON.stringify({ id: "gh/42", account: "github-bot" }),
  );
  db.query("INSERT INTO executions (id, body) VALUES (?, ?)").run(
    execution,
    JSON.stringify({ id: execution, tool: { ...selection, check }, notStarted: "Checking" }),
  );
  db.close(true);

  migrateApp(file);
  const store = openStore(file, small);
  try {
    expect(store.read((tx) => tx.table("tool_logins").get(login))).toEqual(loginRow);
    expect(store.read((tx) => tx.table("tool_accounts").get("gh/42"))?.account).toBe("github-bot");
    expect(store.read((tx) => tx.table("executions").get(execution))).toMatchObject({
      id: execution,
      tools: [{ ...selection, check }],
      notStarted: "Checking",
    });
  } finally {
    store.close();
  }
});

test("019 indexes existing approved lessons and keeps the index transactional and scoped", () => {
  const file = fresh();
  const old = oldSchema(file, "018.sql");
  const memory = id<"knowledge">().parse(Bun.randomUUIDv7());
  const project = id<"project">().parse(Bun.randomUUIDv7());
  const foreign = id<"project">().parse(Bun.randomUUIDv7());
  const actor = { service: "app", id: "migration" } as const;
  old.run("INSERT INTO projects VALUES (?, ?)", [
    project,
    JSON.stringify({ id: project, name: "Cache", createdAt: 1, createdBy: actor }),
  ]);
  old.run(
    "INSERT INTO knowledge_items (id, project_id, kind, state, version, created_at) VALUES (?, ?, 'lesson', 'in_use', 1, 1)",
    [memory, project],
  );
  old.run(
    "INSERT INTO knowledge_versions (item_id,version,title,applies_when,body,actor,created_at) VALUES (?,1,'Caching','During builds','Start Redis',?,1)",
    [memory, JSON.stringify(actor)],
  );
  old.close(true);
  migrateApp(file);
  const store = openStore(file, small);
  try {
    const search = (words: string, scope = project) =>
      store.read((tx) =>
        tx.searchKnowledge?.({ project: scope, words, limit: 10 }).map(({ id }) => id),
      );
    expect(search("cache")).toEqual([memory]);
    expect(search("Redis", foreign)).toEqual([]);
    store.change((tx) => {
      const table = tx.table("knowledge_items");
      const item = table.get(memory);
      if (!item) throw new Error("Missing migrated lesson");
      expect(item).toMatchObject({ kind: "lesson", topic: "", from_internet: 0, always_given: 1 });
      const version = tx.table("knowledge_versions").get(`${memory}/1`);
      if (!version) throw new Error("Missing migrated version");
      tx.table("knowledge_versions").add({
        ...version,
        id: `${memory}/2`,
        version: 2,
        title: "Database",
        body: "Start PostgreSQL",
      });
      expect(table.replace(item, { ...item, version: 2, topic: "Development" })).toBe(true);
    });
    expect(search("Redis")).toEqual([]);
    expect(search("development")).toEqual([memory]);
    expect(() =>
      store.change((tx) => {
        const item = tx.table("knowledge_items").get(memory);
        if (!item) throw new Error("Missing lesson");
        tx.table("knowledge_items").replace(item, { ...item, state: "still_true" });
        expect(tx.searchKnowledge?.({ project, words: "development", limit: 10 })).toEqual([]);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(search("development")).toEqual([memory]);
    const proposal = id<"knowledge">().parse(Bun.randomUUIDv7());
    store.change((tx) => {
      const item = tx.table("knowledge_items").get(memory);
      const version = tx.table("knowledge_versions").get(`${memory}/2`);
      if (!item || !version) throw new Error("Missing version");
      tx.table("knowledge_items").add({
        ...item,
        id: proposal,
        project_id: foreign,
        state: "suggested",
        version: 1,
      });
      tx.table("knowledge_versions").add({
        ...version,
        id: `${proposal}/1`,
        item_id: proposal,
        version: 1,
      });
      tx.table("knowledge_proposals").add({
        id: proposal,
        target_id: memory,
        target_version: 2,
        action: "wrong",
        reason: "Old advice",
      });
      tx.table("knowledge_items").remove(memory);
      expect(tx.table("knowledge_items").get(proposal)).toBeUndefined();
      expect(tx.table("knowledge_versions").get(`${proposal}/1`)).toBeUndefined();
      tx.table("knowledge_items").add({ ...item, version: 1 });
      tx.table("knowledge_versions").add({ ...version, id: `${memory}/1`, version: 1 });
    });
    store.change((tx) => {
      const row = tx.table("projects").get(project);
      if (!row) throw new Error("Missing project");
      tx.table("projects").replace(row, { ...row, removedAt: 2 });
    });
    expect(search("development")).toEqual([]);
    expect(store.read((tx) => tx.table("knowledge_versions").get(`${memory}/1`))).toBeUndefined();
  } finally {
    store.close();
  }
});

test("search ranks 5,000 entries in under 100 ms", () => {
  const file = fresh();
  createStore(file, undefined, small);
  const store = openStore(file, small);
  const project = id<"project">().parse(Bun.randomUUIDv7());
  try {
    store.change((tx) => {
      for (let i = 0; i < 5000; i++) {
        const item = id<"knowledge">().parse(Bun.randomUUIDv7());
        tx.table("knowledge_items").add({
          id: item,
          project_id: project,
          kind: "finding",
          state: "in_use",
          version: 1,
          created_at: 1,
          topic: i % 2 ? "Build" : "Tests",
        });
        tx.table("knowledge_versions").add({
          id: `${item}/1`,
          item_id: item,
          version: 1,
          title: `Run checks ${i}`,
          body: "Cache build artifacts",
          applies_when: "Before building.",
          actor: { service: "app", id: "test" },
          created_at: 1,
        });
      }
    });
    const begin = performance.now();
    const found = store.read((tx) =>
      tx.searchKnowledge?.({
        project,
        words: "Build cache",
        kind: "finding",
        topic: "Build",
        limit: 10,
      }),
    );
    expect(performance.now() - begin).toBeLessThan(100);
    expect(found).toHaveLength(10);
    expect(found?.every(({ topic }) => topic === "Build")).toBe(true);
  } finally {
    store.close();
  }
});

test("migration adds the versioned building model list", () => {
  const file = fresh();
  oldSchema(file, "020.sql").close(true);
  migrateApp(file);
  const store = openStore(file, small);
  try {
    expect(store.read((tx) => tx.table("model_lists").find())).toEqual([
      {
        id: "building",
        version: 1,
        levels: [
          [
            { agent: "claude", model: "opus", effort: "medium" },
            { agent: "codex", model: "gpt-6.2-sol", effort: "medium" },
          ],
          [{ agent: "agy", model: "gemini-4-neon", effort: "medium" }],
        ],
      },
    ]);
  } finally {
    store.close();
  }
});

test("every conversation and each message that waits keeps the main agent's choice of before", () => {
  for (const choice of [{ agent: "claude", model: "opus", effort: "high" }, undefined]) {
    const file = fresh();
    const old = oldSchema(file, "038.sql");
    const add = (table: string, row: { id: string }) =>
      old.query(`INSERT INTO ${table} (id, body) VALUES (?, ?)`).run(row.id, JSON.stringify(row));
    add("conversations", { id: "c" });
    if (choice) add("settings", { id: "main_agent", value: choice } as { id: string });
    const login = {
      id: "l",
      agent: "claude",
      main: true,
      models: [{ id: "opus", name: "Opus 5.6" }],
    };
    add("logins", login);
    for (const state of ["waiting", "answered"])
      add("chat_messages", { id: state, conversation: "c", request: state, state } as {
        id: string;
      });
    old.close(true);
    migrateApp(file);
    const store = openStore(file, small);
    try {
      expect(
        store.read((tx) => tx.table("conversations").get("c" as ConversationId)?.choice),
      ).toEqual(choice as never);
      const choices = store.read((tx) =>
        ["waiting", "answered"].map((id) => tx.table("chat_messages").get(id)?.choice),
      );
      expect(choices).toEqual([choice && { ...choice, name: "Opus 5.6" }, undefined]);
      expect(store.read((tx) => tx.table("chat_files").find())).toEqual([]);
    } finally {
      store.close();
    }
  }
});

test("owner Knowledge text search combines the existing word rules with filters and a cursor", () => {
  const file = fresh();
  const old = oldSchema(file, "022.sql");
  const existing = id<"knowledge">().parse(Bun.randomUUIDv7());
  old.run(
    "INSERT INTO knowledge_items (id, kind, state, topic, version, created_at) VALUES (?, 'finding', 'retired', 'Cache', 1, 1)",
    [existing],
  );
  old.run(
    "INSERT INTO knowledge_versions (item_id, version, title, applies_when, body, actor, created_at) VALUES (?, 1, 'Café', 'While building', 'Start the service.', ?, 1)",
    [existing, JSON.stringify({ service: "app", id: "fixture" })],
  );
  old.close(true);
  migrateApp(file);
  const store = openStore(file, small);
  try {
    const project = id<"project">().parse(Bun.randomUUIDv7());
    const add = (
      state: "in_use" | "still_true" | "rejected" | "retired",
      kind: "finding" | "lesson",
      topic: string,
      title: string,
      project_id: typeof project | null = null,
    ) =>
      store.change((tx) => {
        const item = id<"knowledge">().parse(Bun.randomUUIDv7());
        tx.table("knowledge_items").add({
          id: item,
          project_id,
          state,
          kind,
          topic,
          version: 1,
          created_at: 1,
        });
        tx.table("knowledge_versions").add({
          id: `${item}/1`,
          item_id: item,
          version: 1,
          title,
          applies_when: "While building",
          body: "Start the service.",
          actor: { service: "app", id: "fixture" },
          created_at: 1,
        });
        return item;
      });
    add("in_use", "finding", "Cache", "Redis");
    add("in_use", "finding", "Cache", "MySQL");
    const rank = () =>
      store.read((tx) =>
        tx.searchKnowledge?.({ project, words: "redis mysql", limit: 10 })?.map(({ id }) => id),
      );
    const before = rank();
    expect(before).toHaveLength(2);
    for (let i = 0; i < 5; i++) add("retired", "finding", "Cache", "MySQL");
    expect(rank()).toEqual(before);

    const first = add("in_use", "finding", "Cache", "Cafés");
    const last = add("in_use", "finding", "Cache", "Café");
    add("in_use", "lesson", "Cache", "Café");
    add("in_use", "finding", "Build", "Café");
    add("in_use", "finding", "Cache", "Café", project);
    add("in_use", "finding", "Cache", "Database");
    const retired = add("retired", "finding", "Cache", "Café");
    const rejected = add("rejected", "finding", "Cache", "Café");
    const checkAgain = add("still_true", "finding", "Cache", "Café");
    const search = (
      state: "in_use" | "retired" | "rejected" | "still_true",
      next?: string,
      words = 'CAFÉ-"unrelated"',
    ) =>
      store.read((tx) =>
        tx
          .searchKnowledge?.({
            words,
            owner: { project: null, state, next },
            kind: "finding",
            topic: "Cache",
            limit: 1,
          })
          ?.map(({ id }) => id),
      );
    expect(search("in_use")).toEqual([last]);
    expect(search("in_use", last)).toEqual([first]);
    expect(search("retired")).toEqual([retired]);
    expect(search("retired", retired)).toEqual([existing]);
    expect(search("rejected")).toEqual([rejected]);
    expect(search("still_true")).toEqual([checkAgain]);
    expect(search("in_use", undefined, "!!!")).toEqual([]);
    expect(
      store.read((tx) =>
        tx.searchKnowledge?.({ words: "cafe", project, limit: 20 })?.map(({ id }) => id),
      ),
    ).not.toContain(retired);
  } finally {
    store.close();
  }
});

test("an earlier migration can still run after 028 has been applied", () => {
  const file = fresh();
  const early = oldSchema(file, "021.sql");
  early.run(readFileSync(join(import.meta.dir, "migrations", "028.sql"), "utf8"));
  const version =
    early.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  early.run(`PRAGMA user_version = ${version + 1}`);
  early.run("INSERT INTO pipeline_proposals VALUES ('existing', '{}')");
  early.close(true);
  migrateApp(file);
  migrateApp(file);
  const db = new Database(file, { readonly: true });
  try {
    expect(db.query("SELECT id FROM pipeline_proposals").all()).toEqual([{ id: "existing" }]);
    expect(
      db.query("SELECT name FROM sqlite_schema WHERE name = 'starts_run_trigger'").get(),
    ).toEqual({ name: "starts_run_trigger" });
  } finally {
    db.close(true);
  }
});

test("migration 028 adds durable pipeline proposals to the previous database", () => {
  const file = fresh();
  oldSchema(file, "027.sql").close(true);
  migrateApp(file);
  const proposal = {
    id: id<"proposal">().parse(Bun.randomUUIDv7()),
    project: id<"project">().parse(Bun.randomUUIDv7()),
    key: "test key id",
    keyName: "Laptop",
    baseYaml: "",
    yaml: "version: 1",
    why: "Show the new YAML.",
    state: "open" as const,
    problems: [],
  };
  const store = openStore(file, small);
  try {
    store.change((tx) => tx.table("pipeline_proposals").add(proposal));
  } finally {
    store.close();
  }
  const again = openStore(file, small);
  try {
    expect(
      again.read((tx) => tx.table("pipeline_proposals").find({ key: proposal.key, state: "open" })),
    ).toEqual([proposal]);
  } finally {
    again.close();
  }
});

test("the comparison reads one pipeline and two indexed time windows out of 50,000 runs", () => {
  const file = fresh();
  createStore(file, undefined, small);
  const seed = new Database(file);
  const date = Date.UTC(2027, 0, 8);
  const week = 7 * 86_400_000;
  try {
    seed.run(
      `WITH RECURSIVE numbers(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 50000)
      INSERT INTO runs(id, body) SELECT 'history-' || n, json_object('pipeline', 'chosen', 'begin', ?1, 'end', ?1 + n, 'state', 'succeeded') FROM numbers`,
      [date - week - 1],
    );
    seed.run(
      "INSERT INTO asks(id, body) SELECT id, json_object('run', id, 'kind', 'approval') FROM runs",
    );
    const record = seed.prepare("INSERT INTO runs(id, body) VALUES (?, ?)");
    for (const [side, first, count] of [
      ["before", date - week, 5],
      ["after", date, 6],
    ] as const) {
      for (let i = 0; i < count; i++) {
        const run = `${side}-${i}`;
        const begin = first + i;
        record.run(
          run,
          JSON.stringify({
            pipeline: "chosen",
            begin,
            end: begin + 1000 * (i + 1),
            state: i % 2 ? "failed" : "succeeded",
          }),
        );
        if (i === 0) {
          for (const kind of ["approval", "permission"])
            seed.run("INSERT INTO asks(id, body) VALUES (?, ?)", [
              `${run}/${kind}`,
              JSON.stringify({ run, kind }),
            ]);
        }
        if (i === 1)
          seed.run("INSERT INTO asks(id, body) VALUES (?, ?)", [
            `${run}/knowledge`,
            JSON.stringify({ run, kind: "knowledge" }),
          ]);
      }
    }
    record.run(
      "outside",
      JSON.stringify({ pipeline: "chosen", begin: date + week, state: "succeeded" }),
    );
    record.run("other", JSON.stringify({ pipeline: "other", begin: date, state: "succeeded" }));
    record.run("active", JSON.stringify({ pipeline: "chosen", begin: date, state: "running" }));
    seed.run("INSERT INTO asks(id, body) VALUES (?, ?)", [
      "busy",
      JSON.stringify({ run: "after-2", kind: "tool_busy", state: "closed" }),
    ]);
    seed.run("INSERT INTO asks(id, body) VALUES (?, ?)", [
      "usage",
      JSON.stringify({ run: "after-3", kind: "model_pick", until: date + 1000, state: "answered" }),
    ]);
  } finally {
    seed.close();
  }
  const store = openStore(file, small);
  const asked: string[] = [];
  const prepare = Database.prototype.prepare;
  const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["prepare"]>
  ) {
    asked.push(args[0]);
    return prepare.apply(this, args);
  } as typeof prepare);
  const raw = new Database(file, { readonly: true });
  try {
    const after = store.read((tx) => tx.ideaNumbers?.("chosen", date, date + week));
    const sql = asked.find((statement) => statement.includes("WITH relevant AS MATERIALIZED"));
    if (!sql) throw new Error("Run comparison query was not prepared.");
    const plan = raw
      .query<{ detail: string }, [string, number, number]>("EXPLAIN QUERY PLAN " + sql)
      .all("chosen", date, date + week)
      .map(({ detail }) => detail);
    expect(plan).toContainEqual(expect.stringContaining("USING INDEX runs_pipeline_begin"));
    expect(plan).toContainEqual(expect.stringContaining("USING INDEX asks_run"));
    expect.soft(after).toEqual({ runs: 6, succeeded: 3, medianMs: 3500, neededPerson: 1 });
    expect(store.read((tx) => tx.ideaNumbers?.("chosen", date - week - 1, date - week))).toEqual({
      runs: 50_000,
      succeeded: 50_000,
      medianMs: 25_000.5,
      neededPerson: 50_000,
    });
    expect(store.read((tx) => tx.ideaNumbers?.("chosen", date - week, date))).toEqual({
      runs: 5,
      succeeded: 3,
      medianMs: 3000,
      neededPerson: 1,
    });
    expect(
      store.read((tx) => tx.ideaNumbers?.("chosen", date + week + 1, date + 2 * week)),
    ).toEqual({ runs: 0, succeeded: 0, medianMs: null, neededPerson: 0 });
  } finally {
    spy.mockRestore();
    raw.close();
    store.close();
  }
});

test("the 90-day page uses the scope and last-use indexes with 50,000 entries", () => {
  const file = fresh();
  createStore(file, undefined, small);
  const db = new Database(file);
  const day = 24 * 60 * 60 * 1000;
  const cutoff = 90 * day;
  const project = id<"project">().parse("01890000-0000-7000-8000-000000000071");
  const key = (i: number) =>
    id<"knowledge">().parse(`01900000-0000-7000-8000-${String(i).padStart(12, "0")}`);
  try {
    db.run(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 50000)
      INSERT INTO knowledge_items (id, project_id, kind, state, version, created_at, confirmed_at, topic)
      SELECT printf('01900000-0000-7000-8000-%012d', i), CASE WHEN i <= 45000 THEN ? ELSE 'other' END, 'lesson', 'in_use', 1, 0, 0, 'Build' FROM n`,
      [project],
    );
    db.run(`INSERT INTO knowledge_versions(item_id, version, title, applies_when, body, actor, created_at)
      SELECT id, version, 'Cache', 'Build', 'Use a cache.', '{}', 0 FROM knowledge_items`);
    db.run(
      `INSERT INTO knowledge_uses (id, item_id, version, run_id, step_id, attempt_id, how, at)
      SELECT 'a' || id, id, version, 'run', 'step', 'attempt', 'given', CASE WHEN id = ? THEN ? ELSE ? END FROM knowledge_items WHERE id >= ?`,
      [key(3), cutoff + 1, cutoff + day, key(3)],
    );
    db.run(
      `INSERT INTO knowledge_uses (id, item_id, version, run_id, step_id, attempt_id, how, at)
      SELECT 'b' || id, id, version, 'run', 'step', 'attempt', 'searched', ? FROM knowledge_items WHERE id BETWEEN ? AND ?`,
      [cutoff - 1, key(2), key(3)],
    );
    const plan = db
      .query<
        { detail: string },
        [string, string, null, null, null, null, number, number, number, number]
      >(`EXPLAIN QUERY PLAN ${unusedKnowledgePage(true, false, true)}`)
      .all(project, key(40000), null, null, null, null, cutoff, cutoff, cutoff, 51)
      .map(({ detail }) => detail);
    expect(
      plan.some(
        (line) =>
          line.includes("SEARCH i USING INDEX knowledge_unused_by_scope") &&
          line.includes("unused_since<?"),
      ),
    ).toBe(true);
    expect(
      plan.some((line) => line.includes("SEARCH u USING COVERING INDEX knowledge_last_use")),
    ).toBe(true);
    expect(plan.some((line) => /SCAN [iu]\b/.test(line))).toBe(false);
  } finally {
    db.close();
  }
  const store = openStore(file, small);
  try {
    const page = (unusedBefore: number, words = "", next?: string, limit = 51) =>
      store.read((tx) => ({
        entries: tx
          .searchKnowledge?.({ words, owner: { project, unusedBefore, next }, limit })
          ?.map(({ id, last_used }) => [id, last_used]),
        topics: tx.knowledgeTopics?.(project),
      }));
    const topics = [{ topic: "Build", count: 45_000 }];
    expect(page(-1)).toEqual({ entries: [], topics });
    expect(page(cutoff)).toEqual({
      entries: [
        [key(2), cutoff - 1],
        [key(1), null],
      ],
      topics,
    });
    expect(page(cutoff, "cache", undefined, 1)).toEqual({
      entries: [[key(2), cutoff - 1]],
      topics,
    });
    expect(page(cutoff, "", key(2), 1)).toEqual({ entries: [[key(1), null]], topics });
    store.change((tx) => {
      for (const item of [key(1), key(2)]) {
        for (const at of [0, cutoff + 1]) {
          tx.table("knowledge_decisions").add({
            id: `${item}/${at}`,
            item_id: item,
            version: 1,
            decision: "approve",
            actor: { service: "app", id: "test" },
            at,
          });
        }
      }
    });
    expect(page(cutoff)).toEqual({ entries: [], topics });
  } finally {
    store.close();
  }
});

test("migration preserves a pending wrong-feedback review and its two reports", () => {
  const file = fresh();
  const memory = id<"knowledge">().parse("01900000-0000-7000-8000-000000000010");
  const review = id<"knowledge">().parse("01900000-0000-7000-8000-000000000011");
  const old = oldSchema(file, "033.sql");
  try {
    old.run(
      "INSERT INTO knowledge_items(id, kind, state, version, created_at) VALUES (?, 'lesson', 'still_true', 1, 0), (?, 'lesson', 'suggested', 1, 1)",
      [memory, review],
    );
    old.run(
      "INSERT INTO knowledge_versions(item_id, version, title, applies_when, body, actor, created_at) VALUES (?, 1, 'Cache', 'Build', 'Use a cache.', '{}', 0)",
      [memory],
    );
    old.run(`INSERT INTO runs VALUES ('r1', '{"trust":"trusted"}'), ('r2', '{"trust":"trusted"}')`);
    old.run(
      `INSERT INTO knowledge_uses(id, item_id, version, run_id, step_id, attempt_id, how, verdict, sentence, at)
      VALUES ('u1', ?, 1, 'r1', 'test', 'a1', 'given', 'wrong', 'The cache was removed.', 1),
      ('u2', ?, 1, 'r2', 'test', 'a2', 'searched', 'wrong', 'This cache no longer exists.', 2)`,
      [memory, memory],
    );
    old.run(
      `INSERT INTO knowledge_proposals(id, target_id, target_version, action, reason)
      VALUES (?, ?, 1, 'confirm', 'Two different runs reported that this entry was wrong.')`,
      [review, memory],
    );
  } finally {
    old.close();
  }
  migrateApp(file);
  const store = openStore(file, small);
  try {
    expect(store.read((tx) => tx.table("knowledge_items").get(memory)?.state)).toBe("still_true");
    expect(store.read((tx) => tx.table("knowledge_proposals").get(review))).toMatchObject({
      action: "feedback",
      feedback: [
        { id: "u2", run: "r2", sentence: "This cache no longer exists." },
        { id: "u1", run: "r1", sentence: "The cache was removed." },
      ],
    });
  } finally {
    store.close();
  }
});

test("migration leaves one new wrong report after an earlier owner confirmation", () => {
  const file = fresh();
  const memory = "01900000-0000-7000-8000-000000000010";
  const old = oldSchema(file, "033.sql");
  try {
    old.run(
      "INSERT INTO knowledge_items(id, kind, state, version, created_at, confirmed_at) VALUES (?, 'lesson', 'in_use', 1, 0, 20)",
      [memory],
    );
    old.run(
      `INSERT INTO knowledge_decisions (id, item_id, version, decision, actor, at) VALUES ('confirm', ?, 1, 'still_true', '{}', 20)`,
      [memory],
    );
    old.run(
      `INSERT INTO knowledge_uses(id, item_id, version, run_id, step_id, attempt_id, how, verdict, sentence, at, feedback_at)
      VALUES ('answered', ?, 1, 'r1', 'test', 'a1', 'given', 'wrong', 'Already answered.', 1, 10),
      ('new', ?, 1, 'r2', 'test', 'a2', 'searched', 'wrong', 'A new report.', 2, 30)`,
      [memory, memory],
    );
  } finally {
    old.close();
  }
  migrateApp(file);
  const store = openStore(file, small);
  try {
    expect(
      store.read((tx) =>
        tx
          .table("knowledge_uses")
          .find({ verdict: "wrong" })
          .filter(({ reviewed }) => !reviewed)
          .map(({ sentence }) => sentence),
      ),
    ).toEqual(["A new report."]);
  } finally {
    store.close();
  }
});

test("migration 036 persists learning sessions and identifies their Inbox suggestions", () => {
  const database = fresh();
  oldSchema(database, "034").close();
  migrateApp(database);
  const store = openStore(database, small);
  try {
    const project = id<"project">().parse(Bun.randomUUIDv7());
    const execution = id<"execution">().parse(Bun.randomUUIDv7());
    const lesson = id<"knowledge">().parse(Bun.randomUUIDv7());
    const settings = { on: true, time: "09:00", zone: "UTC", choice: { kind: "default" as const } };
    const result = {
      id: execution,
      state: "done" as const,
      at: 1,
      runs: 2,
      suggestions: [{ id: lesson, title: "Use the cache" }],
    };
    store.change((tx) => {
      tx.table("learners").add({ id: project, settings, since: 1, last: result });
      tx.table("learning_sessions").add({
        id: execution,
        execution,
        project,
        active: false,
        at: 1,
        settings,
        result,
        log: [],
      });
      tx.table("knowledge_items").add({
        id: lesson,
        project_id: project,
        state: "suggested",
        kind: "lesson",
        version: 1,
        created_at: 1,
        learning_id: execution,
      });
    });
    expect(store.read((tx) => tx.table("learners").get(project))).toMatchObject({
      settings,
      last: result,
    });
    expect(
      store.read((tx) => tx.table("learning_sessions").find({ project, active: false })),
    ).toMatchObject([{ id: execution, result }]);
    expect(store.read((tx) => tx.table("knowledge_items").get(lesson))).toMatchObject({
      learning_id: execution,
      state: "suggested",
    });
  } finally {
    store.close();
  }
});

test("learning finds new runs and late reviews without reading older project history", () => {
  const file = fresh();
  createStore(file, undefined, small);
  const project = id<"project">().parse(Bun.randomUUIDv7());
  const pipeline = id<"pipeline">().parse(Bun.randomUUIDv7());
  const memory = id<"knowledge">().parse(Bun.randomUUIDv7());
  const other = id<"project">().parse(Bun.randomUUIDv7());
  const raw = new Database(file);
  try {
    for (const [run, scope, end, trust] of [
      ["old", project, 2, "trusted"],
      ["new", project, 4, "trusted"],
      ["unsafe", project, 4, "untrusted"],
      ["other", other, 4, "trusted"],
    ] as const) {
      raw.run("INSERT INTO runs(id, body) VALUES (?, ?)", [
        run,
        JSON.stringify({ id: run, project: scope, pipeline, end, trust }),
      ]);
      raw.run("INSERT INTO asks(id, body) VALUES (?, ?)", [
        run,
        JSON.stringify({
          id: run,
          run,
          project: scope,
          state: "answered",
          at: run === "unsafe" ? 1 : 5,
        }),
      ]);
      raw.run("INSERT INTO executions(id, body) VALUES (?, ?)", [
        run,
        JSON.stringify({ id: run, run, explanation: { acceptedAt: run === "unsafe" ? 1 : 5 } }),
      ]);
    }
  } finally {
    raw.close(true);
  }
  const store = openStore(file, small);
  try {
    const actor = { service: "app" as const, id: "fixture" };
    store.change((tx) => {
      tx.table("knowledge_items").add({
        id: memory,
        project_id: project,
        state: "rejected",
        kind: "lesson",
        version: 1,
        created_at: 1,
      });
      tx.table("knowledge_versions").add({
        id: `${memory}/1`,
        item_id: memory,
        version: 1,
        title: "Old lesson",
        body: "Old advice.",
        applies_when: "During builds",
        actor,
        created_at: 1,
      });
      tx.table("knowledge_decisions").add({
        id: "late",
        item_id: memory,
        version: 1,
        decision: "reject",
        at: 5,
        actor,
      });
    });
    const asked: string[] = [];
    const prepare = Database.prototype.prepare;
    const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database,
      ...args: Parameters<Database["prepare"]>
    ) {
      asked.push(args[0]);
      return prepare.apply(this, args);
    } as typeof prepare);
    try {
      store.read((tx) => {
        expect(
          tx
            .learningRuns(project, 2, 5)
            .map(({ id }) => String(id))
            .sort(),
        ).toEqual(["new", "unsafe"]);
        expect(
          tx.learningRuns(project, -Infinity, 2, pipeline).map(({ id }) => String(id)),
        ).toEqual(["old"]);
        const { asks, explanations, decisions } = tx.learningReviews(project, 2, 5);
        expect(asks.map(({ id }) => String(id)).sort()).toEqual(["new", "old"]);
        expect(explanations.map(({ id }) => String(id)).sort()).toEqual(["new", "old"]);
        expect(decisions).toMatchObject([{ id: "late", actor }]);
      });
    } finally {
      spy.mockRestore();
    }
    const inspection = new Database(file);
    try {
      const plans = asked
        .filter((sql) => sql.includes(" > ?"))
        .map((sql) =>
          inspection
            .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql.replaceAll("?", "1")}`)
            .all()
            .map(({ detail }) => detail)
            .join("\n"),
        )
        .join("\n");
      for (const index of [
        "learning_runs_end",
        "learning_pipeline_end",
        "learning_answers_at",
        "learning_explanations_at",
        "learning_decisions_at",
      ])
        expect(plans).toContain(index);
    } finally {
      inspection.close(true);
    }
  } finally {
    store.close();
  }
});

test("migration 044 keeps a conversation's existing CLI session when switching becomes available", () => {
  const file = fresh();
  const db = oldSchema(file, "042.sql");
  const conversation = id<"conversation">().parse(Bun.randomUUIDv7());
  const resume = {
    id: "native-session",
    check: { turns: [{ message: "first", ended: true }] },
    agent: "codex",
    folder: "main/login/original",
    model: "offered",
  };
  const row = { id: conversation, title: "Migration fixture", request: "fixture", at: 1, resume };
  db.query("INSERT INTO conversations (id, body) VALUES (?, ?)").run(
    conversation,
    JSON.stringify(row),
  );
  db.close(true);
  migrateApp(file);
  const store = openStore(file, small);
  try {
    expect(store.read((tx) => tx.table("conversations").get(conversation))).toEqual({
      ...row,
      resumes: { codex: resume },
    });
  } finally {
    store.close();
  }
});
