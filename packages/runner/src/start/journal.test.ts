import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id } from "@runvo/core";
import { createJournal, journalProblem, makeJournal } from "./journal";

const folder = mkdtempSync(join(tmpdir(), "runvo-journal-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const ID = "installation-1";
const execution = id<"execution">().parse(Bun.randomUUIDv7());

test("a missing database is a problem and isn't made again", () => {
  const database = join(folder, "missing.db");
  expect(() => makeJournal({ database, installation: ID }, 1)).toThrow("missing");
  expect(() => makeJournal({ database, installation: ID }, 1)).toThrow("missing");
});

test("a setup that was killed halfway starts again, a finished database is kept", () => {
  const database = join(folder, "setup.db");
  writeFileSync(`${database}.new`, "half of a database");
  createJournal(database, ID, 1);
  const journal = makeJournal({ database, installation: ID }, 1);
  journal.note("lock", "yes");
  createJournal(database, ID, 1);
  expect(journal.noted("lock")).toBe("yes");
});

test("rows, epochs and notes are kept, with room for more", () => {
  const database = join(folder, "rows.db");
  createJournal(database, ID, 1);
  const journal = makeJournal({ database, installation: ID }, 1);
  expect(journal.epoch("run/build")).toBe(0);
  journal.note("epoch/run/build", "3");
  expect(journal.epoch("run/build")).toBe(3);
  const row = {
    execution,
    key: "k",
    epoch: 3,
    state: "created",
    containerId: "c",
    uses: ["secret/1/2"],
    cleaned: false,
  } as const;
  journal.write({ ...row, uses: [...row.uses] });
  expect(journal.row(execution)).toEqual({ ...row, uses: [...row.uses] });
  expect(journal.withKey("k")?.execution).toBe(execution);
  expect(journal.open()).toHaveLength(1);
  journal.write({ ...row, uses: [], outcome: "{}" });
  expect(journal.open()).toHaveLength(0);
  expect(journal.hasRoom()).toBe(true);
});

test("a decision and its fences are saved together or not at all", () => {
  const database = join(folder, "together.db");
  createJournal(database, ID, 1);
  const journal = makeJournal({ database, installation: ID }, 1);
  expect(() =>
    journal.together(() => {
      journal.note("lock", "yes");
      throw new Error("broken");
    }),
  ).toThrow("broken");
  expect(journal.noted("lock")).toBeUndefined();
});

test("a database of another installation, or without an id, is refused and stays untouched", () => {
  const own = join(folder, "other");
  mkdirSync(own);
  const database = join(own, "runner.db");
  createJournal(database, "installation-2", 1);
  const state = () =>
    readdirSync(own).map((name) => [name, Bun.hash(readFileSync(join(own, name)))]);
  const before = state();
  expect(journalProblem({ database, installation: ID })).toContain("another installation");
  expect(() => makeJournal({ database, installation: ID }, 1)).toThrow("another installation");
  expect(state()).toEqual(before);
  expect(journalProblem({ database, installation: "installation-2" })).toBeUndefined();
  for (const content of ["", "not a database"]) {
    writeFileSync(database, content);
    expect(journalProblem({ database, installation: ID })).toBeDefined();
    expect(readFileSync(database, "utf8")).toBe(content);
  }
});
