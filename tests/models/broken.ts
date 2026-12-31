import { equal } from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

type Broken = { law: string; before: string; after: string; test: string; matches: string };

export const brokenRules: Broken[] = [
  {
    law: "no epoch confirmation",
    before: "attempt.epochConfirmed !== false && facts.attempts.every",
    after: "facts.attempts.every",
    test: "rules",
    matches: "a quiet restart still waits",
  },
  {
    law: "Stop request forgotten",
    before: "attempt.stopRequested = true;",
    after: "attempt.stopRequested = false;",
    test: "review",
    matches: "Stop suppresses retry",
  },
  {
    law: "cancelled Restart does not hold the successor",
    before:
      'else target = following.find((entry) => active(entry) || entry.state === "pending") ?? target;',
    after: "",
    test: "review",
    matches: "cancelling a restart holds a later",
  },
  {
    law: "run always running",
    before: "next.state = state(next);",
    after: 'next.state = "running";',
    test: "run",
    matches: "replays every run-model move",
  },
  {
    law: "no Resume expiry",
    before: 'jobs.push({ do: "expire_resume", attempt: attempt.id, at: attempt.resumeUntil });',
    after: "",
    test: "run",
    matches: "replays every run-model move",
  },
  {
    law: "no cleanup after failure",
    before: 'if (attempt.mayHaveRun) jobs.push({ do: "cleanup", attempt: attempt.id });',
    after: "",
    test: "run",
    matches: "replays every run-model move",
  },
  {
    law: "extra stop",
    before: 'jobs.push({ do: "stop", attempt: attempt.id });',
    after: 'jobs.push({ do: "stop", attempt: attempt.id }, { do: "stop", attempt: attempt.id });',
    test: "review",
    matches: "Stop suppresses retry",
  },
  {
    law: "Resume sources never released",
    before: "if (source) release(source, jobs);",
    after: "",
    test: "review",
    matches: "stopping a resumed attempt before launch",
  },
  {
    law: "unclear is success",
    before: 'attempt.state === "succeeded" || attempt.state === "skipped"',
    after:
      'attempt.state === "succeeded" || attempt.state === "lost" || attempt.state === "skipped"',
    test: "random",
    matches: "random runner preserves the run laws",
  },
  {
    law: "retry after Stop",
    before:
      "!facts.wantStop && !attempt.held && !attempt.stopRequested && !willBeReplaced(facts, attempt) && (outcome",
    after: "!willBeReplaced(facts, attempt) && (outcome",
    test: "review",
    matches: "Stop suppresses retry",
  },
  {
    law: "buttons omit the steps that run again",
    before: 'add("restart_step", attempt, runningAgain(facts, steps, attempt.step));',
    after: 'add("restart_step", attempt);',
    test: "review",
    matches: "restart names a step",
  },
  {
    law: "launch without ready",
    before:
      'const readySteps = steps.filter((attempt) => attempt.state === "pending" && !attempt.held && ready(facts, steps, attempt));',
    after:
      'const readySteps = steps.filter((attempt) => attempt.state === "pending" && !attempt.held);',
    test: "random",
    matches: "random runner preserves the run laws",
  },
  {
    law: "tolerated step Resume omits followers",
    before: "reruns ? runningAgain(facts, steps, attempt.step) : [],",
    after: "reruns ? runningAgain(facts, steps, attempt.step).slice(0, 1) : [],",
    test: "random",
    matches: "seeded resumes of tolerated steps",
  },
];

const sourceDir = resolve(import.meta.dir, "../../packages/core/src");

/**
 * Copies a folder of core with one text replaced, and returns the entry of the copy. The text must
 * be there exactly once.
 */
export async function brokenCopy(
  folder: "runs" | "queue",
  to: string,
  { law, before, after }: Pick<Broken, "law" | "before" | "after">,
) {
  const names = (await readdir(join(sourceDir, folder))).filter(
    (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
  );
  const files = await Promise.all(
    names.map(async (name) => ({
      name,
      text: await readFile(join(sourceDir, folder, name), "utf8"),
    })),
  );
  equal(
    files.reduce((found, { text }) => found + text.split(before).length - 1, 0),
    1,
    law,
  );
  await mkdir(to);
  for (const { name, text } of files) {
    const source = text
      .replace(before, after)
      .replace(/"\.\.\/(\w+)"/g, (_, other: string) =>
        JSON.stringify(join(sourceDir, other, "index.ts")),
      );
    await writeFile(join(to, name), source);
  }
  return join(to, "index.ts");
}
