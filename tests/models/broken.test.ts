import { test } from "bun:test";
import { equal, match, ok } from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokenCopy, brokenRules } from "./broken";

test("each broken copy is caught by a replay, regression, or run law", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runvo-broken-"));
  try {
    for (let start = 0; start < brokenRules.length; start += 4) {
      const results = await Promise.allSettled(
        brokenRules.slice(start, start + 4).map(async (broken, offset) => {
          const file = await brokenCopy("runs", join(dir, `broken-${start + offset}`), broken);
          const child = Bun.spawn(
            [
              process.execPath,
              "test",
              join(import.meta.dir, `${broken.test}.test.ts`),
              "--test-name-pattern",
              broken.matches,
            ],
            {
              env: { RUNVO_BROKEN_RULES: file, RUNVO_RANDOM_ROUNDS: "2000" },
              stderr: "pipe",
              stdout: "pipe",
            },
          );
          const [out, err, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          equal(code, 1, `${broken.law}: ${out}${err}`);
          match(out + err, /1 fail/, broken.law);
          ok((out + err).includes(`(fail) ${broken.matches}`), `${broken.law}: ${out}${err}`);
        }),
      );
      const failed = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failed.length) throw new AggregateError(failed, failed.map(String).join("\n"));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 40_000);
