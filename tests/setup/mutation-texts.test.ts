import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lockMutations, mutations } from "../crash/mutation";

test("crash mutations each replace one source fragment and leave valid TypeScript", () => {
  const repo = resolve(import.meta.dir, "../..");
  const files = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: repo,
    },
  );
  expect(files.exitCode).toBe(0);
  const paths = files.stdout.toString().split("\0");
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const problems: string[] = [];

  for (const [name, [filter, before, after = ""]] of [
    ...Object.entries(mutations),
    ...lockMutations.map((mutation) => ["c2-log-lock-all", mutation] as const),
  ] as const) {
    const matching = paths.filter((path) => filter.test(resolve(repo, path)));
    if (matching.length !== 1 || !matching[0]) {
      problems.push(`${name}: expected one file for ${filter}, found ${matching.length}`);
      continue;
    }
    const path = matching[0];
    const source = readFileSync(resolve(repo, path), "utf8");
    const count = source.split(before).length - 1;
    if (count !== 1) {
      problems.push(`${name}: expected one match in ${path}, found ${count}`);
      continue;
    }
    try {
      transpiler.transformSync(source.replace(before, () => after));
    } catch (error) {
      problems.push(`${name}: changed ${path} does not parse: ${error}`);
    }
  }
  expect(problems).toEqual([]);
});
