import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LAWS } from "./laws";

// All at once: most of the time goes into the models, each in its own process.
const checks = Object.entries(LAWS).map(([name, law]) => ({ name, wrong: law.holds() }));
for (const { name, wrong } of checks) test(name, async () => expect(await wrong).toBeUndefined(), 120_000);

test("LAWS.md and the tests name the same laws", () => {
  const text = readFileSync(join(import.meta.dir, "../../LAWS.md"), "utf8");
  expect([...text.matchAll(/^### (.+)$/gm)].map((match) => match[1] ?? "").sort()).toEqual(Object.keys(LAWS).sort());
});
