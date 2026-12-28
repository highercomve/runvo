import { test } from "bun:test";
import { equal, match, ok } from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type BrokenCase = {
  target: "runs" | "queue";
  law: string;
  before: string;
  after: string;
  test: "group" | "queue";
  matches: string;
};

const brokenP1: BrokenCase[] = [
  {
    target: "runs",
    law: "next step does not wait for every group member",
    before: "deps(facts, attempt.step).every((dep) => {",
    after: "deps(facts, attempt.step).slice(0, 1).every((dep) => {",
    test: "group",
    matches: "replays every group-model move across all setups",
  },
  {
    target: "runs",
    law: "stop_step on a group member does not block the next step",
    before: "return entry !== undefined && good(entry) && !entry.held;",
    after: "return entry !== undefined && good(entry);",
    test: "group",
    matches: "replays every group-model move across all setups",
  },
  {
    target: "runs",
    law: "fail_fast stops a sibling when the failure is tolerated by continue_on_error",
    before: 'if (entry?.group && !good(attempt) && !mayFail && (outcome === "failed" || outcome === "lost")) {',
    after: 'if (entry?.group && (outcome === "failed" || outcome === "lost")) {',
    test: "group",
    matches: "replays every group-model move across all setups",
  },
  {
    target: "runs",
    law: "fail_fast forgets stopRequested so sibling retries after Stop",
    before: "sibling.stopRequested = true;",
    after: "sibling.stopRequested = false;",
    test: "group",
    matches: "row 88: fail_fast stops a sibling with retry that fails by itself at the same moment",
  },
  {
    target: "runs",
    law: "fail_fast does not stop a running sibling",
    before: "if (!group?.fail_fast) return;",
    after: "return;",
    test: "group",
    matches: "row 88: fail_fast stops a sibling with retry that fails by itself at the same moment",
  },
  {
    target: "runs",
    law: "restart of a group member also touches its sibling",
    before: 'const set = new Set(typeof roots === "string" ? [roots] : roots);',
    after:
      'const rootList = typeof roots === "string" ? [roots] : roots; const set = new Set([...rootList, ...rootList.flatMap((r) => { const g = entryOf(facts, r)?.group; return g ? membersOf(facts, g) : []; })]);',
    test: "group",
    matches: "row 38: resume of a tolerated group member while its sibling runs and after followers run",
  },
  {
    target: "runs",
    law: "resume_run only restarts the first blocked member of a group",
    before: "return blockedSteps.filter((entry) => deps(facts, entry.step).every((dep) => !blockedIds.has(dep)));",
    after: "return blockedSteps.slice(0, 1);",
    test: "group",
    matches: "replays every group-model move across all setups",
  },
  {
    target: "runs",
    law: "group when skips only the first member instead of the whole group",
    before: 'for (const member of pending) {\n      if (member.state !== "pending") continue;\n      member.when = { run: false, saw };\n      member.state = "skipped";\n    }',
    after: 'const first = pending.find((m) => m.state === "pending"); if (first) { first.when = { run: false, saw }; first.state = "skipped"; }',
    test: "group",
    matches: "row 65: group when is decided once per epoch and skips all members together",
  },
  {
    target: "runs",
    law: "runsAgain omits followers of a group member",
    before: "const runningAgain = (facts: RunFacts, steps: Attempt[], roots: string | string[]) =>\n  affected(facts, steps, roots)",
    after: "const runningAgain = (facts: RunFacts, steps: Attempt[], roots: string | string[]) =>\n  affected(facts, steps, roots).slice(0, 1)",
    test: "group",
    matches: "row 38: resume of a tolerated group member while its sibling runs and after followers run",
  },
  {
    target: "queue",
    law: "two holders of one key on cancel_previous",
    before: "return { hold: holder === undefined || holder === arriving, replace, skip: false };",
    after: "return { hold: true, replace, skip: false };",
    test: "queue",
    matches: "replays every queue-model move across all modes",
  },
  {
    target: "queue",
    law: "queue mode overtakes a waiting run",
    before: "return { hold: !busy, replace: [], skip: false };",
    after: "return { hold: holder === undefined, replace: [], skip: false };",
    test: "queue",
    matches: "queueRules rejects overtaking, double holding, and skipping when idle",
  },
  {
    target: "queue",
    law: "skip mode drops the arriving run even when idle",
    before: 'if (mode === "skip") return busy ? { hold: false, replace: [], skip: true } : { hold: true, replace: [], skip: false };',
    after: 'if (mode === "skip") return { hold: false, replace: [], skip: true };',
    test: "queue",
    matches: "replays every queue-model move across all modes",
  },
  {
    target: "queue",
    law: "cancel_previous forgets to replace waiting runs",
    before: "const replace = [...(holder !== undefined && holder !== arriving ? [holder] : []), ...waiting.filter((run) => run !== arriving)];",
    after: "const replace = holder !== undefined && holder !== arriving ? [holder] : [];",
    test: "queue",
    matches: "replays every queue-model move across all modes",
  },
];

test("each P1 broken copy is caught by group or queue replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runvo-broken-p1-"));
  const sourceDir = resolve(import.meta.dir, "../../packages/core/src");
  const runsOriginal = await readFile(join(sourceDir, "runs/index.ts"), "utf8");
  const queueOriginal = await readFile(join(sourceDir, "queue/index.ts"), "utf8");
  try {
    for (let start = 0; start < brokenP1.length; start += 4) {
      const results = await Promise.allSettled(
        brokenP1.slice(start, start + 4).map(async (broken, offset) => {
          const original = broken.target === "runs" ? runsOriginal : queueOriginal;
          equal(original.split(broken.before).length, 2, broken.law);
          const file = join(dir, `broken-p1-${start + offset}.ts`);
          const source = original
            .replace(broken.before, broken.after)
            .replace('"../agents"', JSON.stringify(join(sourceDir, "agents/index.ts")))
            .replace('"../pipeline"', JSON.stringify(join(sourceDir, "pipeline/index.ts")))
            .replace('"../types"', JSON.stringify(join(sourceDir, "types/index.ts")));
          await writeFile(file, source);
          const env = broken.target === "runs" ? { RUNVO_BROKEN_RULES: file } : { RUNVO_BROKEN_QUEUE: file };
          const child = Bun.spawn([process.execPath, "test", join(import.meta.dir, `${broken.test}.test.ts`), "--test-name-pattern", broken.matches], {
            env,
            stderr: "pipe",
            stdout: "pipe",
          });
          const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
          equal(code, 1, `${broken.law}: ${out}${err}`);
          match(out + err, /1 fail/, broken.law);
          ok((out + err).includes(`(fail) ${broken.matches}`), `${broken.law}: ${out}${err}`);
        }),
      );
      const failed = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
      if (failed.length) throw new AggregateError(failed, failed.map(String).join("\n"));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 40_000);
