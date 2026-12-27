import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeContract } from "@runvo/fakes/store.contract";
import { createStore, openStore } from "./index";

const folders: string[] = [];
const fresh = () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-store-"));
  folders.push(folder);
  return join(folder, "app.db");
};
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

storeContract("SQLite", () => {
  const file = fresh();
  createStore(file);
  return openStore(file);
});

test("only setup creates the database and keeps its reserved space", () => {
  const file = fresh();
  expect(() => openStore(file)).toThrow();
  expect(statSync(file, { throwIfNoEntry: false })).toBeUndefined();
  createStore(file);
  const reserved = 256 * 1024 * 1024;
  expect(statSync(file).size).toBeGreaterThanOrEqual(reserved);
  expect(statSync(`${file}-wal`).size).toBeGreaterThanOrEqual(reserved);
});

test("a snapshot contains committed data and stays independent of later writes", async () => {
  const file = fresh();
  const backup = `${file}.backup`;
  createStore(file);
  const store = openStore(file);
  try {
    store.change((tx) => tx.table("settings").add({ id: "one", value: 1 }));
    await store.snapshot(backup);
    store.change((tx) => tx.table("settings").remove("one"));
    const saved = openStore(backup);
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
  Bun.spawn([process.execPath, "-e", `import { openStore } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};\n${body}`, "--", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });

test("a second process cannot open the database until the owner closes", async () => {
  const file = fresh();
  createStore(file);
  const store = openStore(file);
  const probe = `
    try {
      openStore(process.argv[1]).close();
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

test("200 random process kills preserve whole transactions and their jobs", async () => {
  const file = fresh();
  createStore(file);
  let committed = 0;
  for (let index = 0; index < 200; index++) {
    const child = runChild(
      `
        const [file, key] = process.argv.slice(1);
        const store = openStore(file);
        store.change((tx) => {
          tx.events.add({ at: 1, about: {}, is: key, data: null });
          process.stdout.write("writing");
          tx.jobs.add({ key, job: { do: "tidy_up" } });
          for (let i = 0; i < 128; i++) tx.table("settings").add({ id: key + "/" + i, value: key.repeat(1024) });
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
    const store = openStore(file);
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
          expect(rows.map((row) => row.id).sort()).toEqual(Array.from({ length: 128 }, (_, i) => `${key}/${i}`).sort());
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
  expect(committed).toBeGreaterThan(0);
  expect(committed).toBeLessThan(200);
}, 60_000);
