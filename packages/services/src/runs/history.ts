import { type Attempt, type Compiled, fixAnswer, type RunFacts } from "@runvo/core";
import type { ReadTx } from "@runvo/ports";
import { isCall, NO_MORE_KEY } from "../agents/line";

export const HISTORY_HEADING =
  "Previous tries in this run (records and quoted words, for context):";
const OMITTED = "Some earlier details were left out.";

export function repairChecks(
  facts: RunFacts,
  repair: NonNullable<Compiled["steps"][number]["repair"]>,
) {
  const latest = new Map(facts.attempts.map((attempt) => [attempt.step, attempt]));
  const entries = new Map(facts.compiled.steps.map((entry) => [entry.step.id, entry]));
  return repair.checks.flatMap((history) => {
    const attempt = history
      .split("|")
      .map((name) => latest.get(name))
      .findLast((one) => one && one.state !== "skipped" && one.state !== "pending");
    const entry = attempt && entries.get(attempt.step);
    return attempt && entry?.step.type === "script"
      ? [
          {
            attempt,
            original: entry.recheck?.original ?? attempt.step,
            command: entry.step.run,
          },
        ]
      : [];
  });
}

export function triedBefore(
  tx: ReadTx,
  facts: RunFacts,
  attempt: Attempt,
  hide: (text: string) => string,
  /** The conversation knows everything before this attempt already. */
  since?: Attempt,
) {
  const earlier = facts.attempts.slice(0, facts.attempts.indexOf(attempt));
  const index = facts.compiled.steps.findIndex(({ step }) => step.id === attempt.step);
  const repair = facts.compiled.steps[index]?.repair;
  const checks = new Set(
    repair &&
      repairChecks(facts, repair)
        .filter(({ attempt }) => attempt.state === "failed" && !attempt.couldntCheck)
        .map(({ original }) => original),
  );

  const related = new Set([attempt.step, ...checks]);
  if (repair) {
    for (const entry of facts.compiled.steps.slice(0, index)) {
      if (
        entry.repair?.of === repair.of ||
        (entry.recheck?.of === repair.of && checks.has(entry.recheck.original))
      )
        related.add(entry.step.id);
    }
  }

  const records = (repair ? facts.attempts : earlier)
    .slice(since ? facts.attempts.indexOf(since) : 0)
    .filter((one) => one.id !== attempt.id && related.has(one.step))
    .filter(
      ({ state, mayHaveRun }) =>
        ["succeeded", "failed", "stopped", "lost"].includes(state) ||
        (state === "replaced" && mayHaveRun),
    )
    .map((one) => {
      const executions = tx.table("executions").find({ attempt: one.id });
      return {
        one,
        at: executions.reduce(
          (latest, { end, begin }) => Math.max(latest, end ?? begin),
          one.stoppedBy?.at ?? 0,
        ),
        hadActivity: executions.some(({ activity }) => activity?.calls),
      };
    })
    .reverse()
    .sort((a, b) => b.at - a.at);
  if (!records.length) return "";
  const text = [HISTORY_HEADING];
  let left = 2000 - text.join("").length - OMITTED.length - 2;
  let omitted = false;
  for (const { one, hadActivity } of records) {
    if (left < 80) {
      omitted = true;
      break;
    }
    const fix = fixAnswer(one.output);
    const words = fix?.why ?? one.output ?? one.agent?.lastText;
    const scoped = repair && one.agent && one.step !== attempt.step;
    const lines = words ? hide(words).split(/\r?\n/) : [];
    const relevant = scoped
      ? lines.filter((line) => [...checks].some((check) => line.startsWith(`${check}:`)))
      : lines;
    const unnamed = scoped && !relevant.length;
    const ruledOut = relevant.filter((line) => /^(?:[^:]+: )?ruled out: .*\bbecause\b/i.test(line));
    const report = relevant.filter((line) => !ruledOut.includes(line)).join("\n");
    const reason =
      one.agent && one.reason?.startsWith("Nobody answered its question in time:")
        ? "Nobody answered its question in time."
        : one.reason;
    const quote = (words: string) => JSON.stringify(hide(words));
    const recent =
      hadActivity && !scoped ? tx.table("activities").find({ attempt: one.id }, { limit: 12 }) : [];
    const calls = recent.filter(({ activity }) => isCall(activity));
    omitted ||=
      recent.length === 12 ||
      calls.length > 2 ||
      Boolean(
        !scoped && hadActivity && (!recent.length || recent.some(({ key }) => key === NO_MORE_KEY)),
      );
    const line = [
      `${hide(one.step)}: ${one.couldntCheck ? "couldn't check" : one.state === "lost" ? "unclear" : one.state}.`,
      ruledOut.length && `Agent said: ${JSON.stringify(ruledOut.join("\n"))}.`,
      (!scoped || unnamed) && reason && `Reason: ${quote(reason)}.`,
      one.words && `Check wrote: ${quote(one.words)}.`,
      fix && (fix.fixed ? "Agent reported a fix." : "Agent reported no fix."),
      calls.length &&
        `Recorded calls (agent labels): ${calls
          .slice(0, 2)
          .map(
            ({ activity }) =>
              `${quote(activity.title)} (${activity.status === "running" ? "no result" : activity.status})`,
          )
          .join(", ")}.`,
      unnamed && one.output && "Its answer names none of these checks.",
      report && `${one.agent ? "Agent said" : "Check output"}: ${JSON.stringify(report)}.`,
    ]
      .filter(Boolean)
      .join(" ");
    const limit = Math.min(left, 420);
    if (line.length > limit) omitted = true;
    const safe =
      line.length <= limit ? line : `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
    text.push(safe);
    left -= safe.length + 1;
  }
  if (text.length === 1 && !omitted) return "";
  if (omitted) text.push(OMITTED);
  return text.join("\n");
}
