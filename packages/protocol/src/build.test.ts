import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import root from "../../../package.json";
import { ownBuild } from "./build";

test("a program knows its version, and what it was built from only by the file in its image", () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-build-"));
  try {
    const file = join(folder, "build.json");
    const { version } = root;
    expect(ownBuild(file)).toEqual({ version });
    const stamp = {
      commit: "a".repeat(40),
      date: "2027-01-04T09:00:00Z",
      after: 12,
      modified: true,
    } as const;
    writeFileSync(file, JSON.stringify({ version: "0.0.7", ...stamp }));
    expect(ownBuild(file)).toEqual({ version, ...stamp });
    for (const wrong of [
      "",
      "{}",
      '{"version":"1","date":"sometime"}',
      '{"version":"1","commit":"<b>"}',
    ]) {
      writeFileSync(file, wrong);
      expect(ownBuild(file)).toEqual({ version });
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
