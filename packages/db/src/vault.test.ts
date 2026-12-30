import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id } from "@runvo/core";
import { openLogs } from "./logs";
import { createStore, openStore } from "./store";
import { openVault } from "./vault";

const folders: string[] = [];

function fresh() {
  const folder = mkdtempSync(join(tmpdir(), "runvo-vault-test-"));
  folders.push(folder);
  const database = join(folder, "app.db");
  createStore(database, undefined, 1024 * 1024);
  return { folder, database, store: openStore(database, 1024 * 1024) };
}
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

test("each value has a different key, is bound to its row and version, and the database has no value", () => {
  const { folder, database, store } = fresh();
  try {
    const result = openVault(store, folder);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const vault = result.value;
    const value = "test-only-private-value-42";
    const first = vault.seal(value, "row-a", 1);
    const second = vault.seal(value, "row-a", 1);
    expect(first).not.toBe(second);
    expect(vault.open(first, "row-a", 1)).toBe(value);
    expect(() => vault.open(first, "row-b", 1)).toThrow();
    expect(() => vault.open(first, "row-a", 2)).toThrow();
    store.change((tx) => tx.table("settings").add({ id: "sample_box", value: first }));
    expect(readFileSync(database).includes(value)).toBe(false);
    expect(readFileSync(`${database}-wal`).includes(value)).toBe(false);
    expect(readFileSync(database).includes(Buffer.from(value).toString("base64"))).toBe(false);
    const multi = "first-long-line\nsecond-long-line";
    const encoded = new URLSearchParams({ value: multi }).toString().slice(6);
    const masked = vault
      .mask([multi])
      .text(
        `${multi} ${Buffer.from(multi).toString("base64")} ${encodeURIComponent(multi)} ${encoded} first-long-line`,
      );
    expect(masked).not.toContain("first-long-line");
    expect(masked).not.toContain("second-long-line");
    expect(masked).not.toContain(Buffer.from(multi).toString("base64"));
    expect(masked).not.toContain(encodeURIComponent(multi));
    expect(masked).not.toContain(encoded);
  } finally {
    store.close();
  }
});

test("overlapping secret forms are covered from the original text", () => {
  const { folder, store } = fresh();
  try {
    const opened = openVault(store, folder);
    if (!opened.ok) throw new Error("No vault.");
    expect(opened.value.mask(["abcd-1234", "abcd-1234-REST"]).text("abcd-1234-REST")).toBe(
      "*".repeat(14),
    );
  } finally {
    store.close();
  }
});

test("a crash after the key file but before the database row resumes; a missing saved key never gets replaced", () => {
  const { folder, store } = fresh();
  try {
    const original = store.change;
    store.change = () => {
      throw new Error("killed before database commit");
    };
    expect(() => openVault(store, folder)).toThrow("killed before database commit");
    store.change = original;
    expect(existsSync(join(folder, "master.1"))).toBe(true);
    const result = openVault(store, folder);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const sealed = result.value.seal("test-only-value", "row-a", 1);
    expect(openVault(store, folder).ok).toBe(true);
    unlinkSync(join(folder, "master.1"));
    const missing = openVault(store, folder);
    expect(missing).toMatchObject({
      ok: false,
      problems: [{ text: expect.stringContaining("missing") }],
    });
    expect(existsSync(join(folder, "master.1"))).toBe(false);
    expect(sealed).not.toContain("test-only-value");
  } finally {
    store.close();
  }
});

test("a confirmed recovery key opens the master and a crash before seal promotion resumes", () => {
  const { folder, store } = fresh();
  try {
    const opened = openVault(store, folder);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const vault = opened.value;
    const made = vault.makeRecovery();
    expect(vault.stageRecovery(made.sealed, "wrong key").ok).toBe(false);
    const staged = vault.stageRecovery(made.sealed, made.key);
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    store.change((tx) => {
      tx.table("settings").add({
        id: "recovery",
        value: { publicKey: made.publicKey, sealed: made.sealed, version: 1, confirmedAt: 1 },
      });
      tx.table("settings").add({ id: "seal_hash", value: staged.value });
    });
    expect(existsSync(join(folder, "seal"))).toBe(false);
    expect(openVault(store, folder).ok).toBe(true);
    expect(readFileSync(join(folder, "seal")).length).toBe(32);
    expect(existsSync(join(folder, `seal.${staged.value}`))).toBe(false);
  } finally {
    store.close();
  }
});

test("a missing backup seal leaves existing secrets available", () => {
  const { folder, store } = fresh();
  try {
    const opened = openVault(store, folder);
    if (!opened.ok) throw new Error("No vault.");
    const sealed = opened.value.seal("private-value-42", "row-a", 1);
    store.change((tx) => tx.table("settings").add({ id: "seal_hash", value: "missing-seal" }));
    const reopened = openVault(store, folder);
    expect(reopened.ok).toBe(true);
    if (reopened.ok) expect(reopened.value.open(sealed, "row-a", 1)).toBe("private-value-42");
  } finally {
    store.close();
  }
});

test("real database and log files hide encoded and split secret forms", async () => {
  const { folder, database, store } = fresh();
  try {
    const opened = openVault(store, folder);
    if (!opened.ok) throw new Error("No vault.");
    const vault = opened.value;
    const values = [
      "abcd",
      'päss word "quoted"\nsecond-long-line',
      "dollar$and\\json",
      "abcd-1234-REST",
    ];
    const sealed = values.map((value, index) => vault.seal(value, `row-${index}`, 1));
    store.change((tx) => {
      sealed.forEach((value, index) => {
        tx.table("settings").add({ id: `private_test_box_${index}`, value });
      });
    });
    const logsFolder = join(folder, "logs");
    const logs = openLogs(logsFolder);
    const execution = id<"execution">().parse("01900000-0000-7000-8000-000000000011");
    await logs.create(execution);
    const forms = values.flatMap((value) => {
      const bytes = Buffer.from(value);
      const encoded = encodeURIComponent(value);
      return [
        value,
        JSON.stringify(value).slice(1, -1),
        value.replace(/\s/g, ""),
        ...value.split(/\r?\n/).filter((line) => line.length >= 8),
        bytes.toString("base64"),
        bytes.toString("base64url"),
        bytes.toString("hex"),
        bytes.toString("hex").toUpperCase(),
        encoded,
        encoded.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()),
        new URLSearchParams({ value }).toString().slice(6),
      ];
    });
    const hidden: string[] = [];
    for (const form of forms) {
      if (form.length < 4) continue;
      for (let split = 0; split <= form.length; split++) {
        const stream = vault.mask(values).stream();
        for (const piece of [`before ${form.slice(0, split)}`, `${form.slice(split)} after`])
          stream.add(piece);
        stream.end();
        const text = `${stream.take()}${stream.take()}`;
        expect(text).not.toContain(form);
      }
      hidden.push(vault.mask(values).text(`before ${form} after`));
    }
    await logs.append(
      execution,
      hidden.map((text, position) => ({
        position,
        text,
        at: 1,
        stream: position % 2 ? "err" : "out",
      })),
    );
    await logs.confirm(execution, hidden.length);
    const disk = [
      database,
      `${database}-wal`,
      ...readdirSync(logsFolder).map((name) => join(logsFolder, name)),
    ]
      .filter(existsSync)
      .map((file) => readFileSync(file));
    for (const form of forms)
      if (form.length >= 4) for (const bytes of disk) expect(bytes.includes(form)).toBe(false);
  } finally {
    store.close();
  }
});
