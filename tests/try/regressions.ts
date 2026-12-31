import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { baseCopy } from "./base";

function gitFiles(...args: string[]) {
  const git = Bun.spawnSync(["git", ...args, "-z"]);
  if (git.exitCode !== 0) throw Error(git.stderr.toString());
  return git.stdout.toString().split("\0").filter(Boolean);
}

function testRun(cwd: string, files: string[], finding: string) {
  const run = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "--timeout",
      "60000",
      "-t",
      `^${finding} `,
      ...files.map((file) => `./${file}`),
    ],
    {
      cwd,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
    },
  );
  return { code: run.exitCode, log: run.stderr.toString() };
}

const findings = [
  ...new Set(
    [...(process.env.FIXED ?? "").matchAll(/^T[1-9]\d*:/gm)].map(([line]) => line.slice(0, -1)),
  ),
];
if (findings.length) {
  const changed = [
    ...new Set([
      ...gitFiles("diff", "--diff-filter=AM", "--name-only", "joined"),
      ...gitFiles("ls-files", "--others", "--exclude-standard"),
    ]),
  ].filter((file) => /\.test\.[jt]sx?$/.test(file));
  if (!changed.length)
    throw Error(`${findings.join(", ")}: Add a regression test for each browser repair.`);
  const folder = await mkdtemp(join(tmpdir(), "runvo-regression-"));
  try {
    const baseline = join(folder, "before");
    await baseCopy("joined", baseline);
    for (const file of changed) {
      const destination = join(baseline, file);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(file, destination);
    }
    for (const finding of findings) {
      const after = testRun(process.cwd(), changed, finding);
      // Counted, since Bun names the passed tests only for people, not for agents. Only tests of this finding run.
      if (after.code !== 0 || !/^\s+[1-9]\d* pass$/m.test(after.log)) {
        throw Error(
          `${finding}: A new or updated regression test named "${finding} …" must pass with the repair.\n${after.log}`,
        );
      }
      const before = testRun(baseline, changed, finding);
      if (
        before.code !== 1 ||
        !/^\s+[1-9]\d* fail$/m.test(before.log) ||
        !/^\s+0 pass$/m.test(before.log)
      ) {
        throw Error(
          `${finding}: The regression test must fail on joined before the repair.\n${before.log}`,
        );
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
