import { expect, test } from "bun:test";
import {
  containsMemorySecret,
  id,
  maySuggest,
  memoryIndex,
  memoryMove,
  memoryText,
  requestsFull,
} from "..";

const lesson = {
  title: "Use Redis",
  appliesWhen: "When running the integration tests.",
  body: "Use the local Redis service.",
};

test("only owner decisions move suggestions into use and retired or rejected memories stay out", () => {
  expect(memoryMove("suggested", "approve")).toBe("in_use");
  expect(memoryMove("suggested", "edit")).toBeUndefined();
  expect(memoryMove("suggested", "reject")).toBe("rejected");
  expect(memoryMove("rejected", "approve")).toBeUndefined();
  expect(memoryMove("in_use", "retire")).toBe("retired");
  expect(memoryMove("retired", "restore")).toBeUndefined();
  expect(maySuggest("suggest", "trusted")).toBe(true);
  expect(maySuggest("suggest", "run_as_trusted")).toBe(false);
  expect(maySuggest("suggest", "untrusted")).toBe(false);
  expect(maySuggest(undefined, "trusted")).toBe(false);
  expect(requestsFull(19, 199)).toBe(false);
  expect(requestsFull(20, 20)).toBe(true);
  expect(requestsFull(0, 200)).toBe(true);
});

test("memory fields and the UTF-8 index have hard limits", () => {
  expect(memoryText.safeParse(lesson).success).toBe(true);
  for (const broken of [
    { title: "one\ntwo" },
    { appliesWhen: "one\u2028two" },
    { body: "x".repeat(4001) },
    { title: "a".repeat(121) },
    { appliesWhen: "a".repeat(301) },
  ]) {
    expect(memoryText.safeParse({ ...lesson, ...broken }).success).toBe(false);
  }
  const entries = Array.from({ length: 200 }, (_, i) => ({
    ...lesson,
    id: id<"knowledge">().parse(Bun.randomUUIDv7()),
    project: null,
    title: i === 0 ? 'Newest "</notes>"' : `Older ${i}`,
    appliesWhen: "界".repeat(300),
  }));
  const index = memoryIndex(entries) ?? "";
  expect(Buffer.byteLength(index)).toBeLessThanOrEqual(16 * 1024);
  expect(index).toContain("Newest");
  expect(index).not.toContain("</notes>");
  expect(index).not.toContain("Older 199");
  expect(index).toMatch(/\d+ more approved memories in \/runvo\/memories\//);
  expect(index.split("\n").length).toBeLessThan(entries.length);
});

test("secret detection checks every field and refuses token shapes", () => {
  expect(containsMemorySecret(lesson, () => false)).toBe(false);
  expect(containsMemorySecret(lesson, (text) => text.includes("Redis"))).toBe(true);
  expect(
    containsMemorySecret(
      { ...lesson, body: ["-----BEGIN", "PRIVATE KEY-----"].join(" ") },
      () => false,
    ),
  ).toBe(true);
  for (const body of [
    "Use Bearer authentication for the API.",
    "Run skip-integration-tests-on-local-machines first",
    "Set npm_config_ignore_workspace_root_check=true",
    "npm-run-all-parallel-watch-mode",
    "Run sk-cache-integration-tests-locally",
  ]) {
    expect(containsMemorySecret({ ...lesson, body }, () => false)).toBe(false);
  }
  expect(
    containsMemorySecret({ ...lesson, body: ["Bearer", "Aa1.".repeat(8)].join(" ") }, () => false),
  ).toBe(true);
});
