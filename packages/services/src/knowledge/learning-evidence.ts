import {
  type AttemptId,
  id,
  type KnowledgeId,
  type ProjectId,
  type RunId,
  utf8Length,
} from "@runvo/core";
import type { Ports, ReadTx, Row } from "@runvo/ports";
import { explainerMask, maskRunText, UNREADABLE } from "../connections";
import { unfinished } from "../projects";
import { executionOf } from "../runs/change";
import { tail, unreadableTail } from "../runs/explainer";
import { type Item, textOf, versionOf } from ".";

const LIMIT = 60_000;
type Run = Row<"runs">;
type FinishedRun = Run & { end: number };

const finished = (run: Run | undefined, now: number): run is FinishedRun =>
  !!run &&
  run.trust === "trusted" &&
  !unfinished(run.state) &&
  run.end !== undefined &&
  run.end <= now;

type Evidence = {
  at: number;
  runs: RunId[];
  record: object;
  lesson?: { id: KnowledgeId; version: number };
  maskRuns?: RunId[];
  failedAttempt?: AttemptId;
};

export function trustedSources(tx: ReadTx, item: Item, now: number, seen = new Set<KnowledgeId>()) {
  if (seen.has(item.id)) return [];
  seen.add(item.id);
  const runs = new Set<RunId>();
  const proposal = tx.table("knowledge_proposals").get(item.id);
  for (const ref of [proposal?.target_id, proposal?.other_id]) {
    if (!ref) continue;
    const target = tx.table("knowledge_items").get(ref);
    const sources = target && trustedSources(tx, target, now, seen);
    if (!sources) return;
    for (const run of sources) runs.add(run);
  }
  for (const version of tx.table("knowledge_versions").find({ item_id: item.id }))
    if (version.run_id) runs.add(version.run_id);
  for (const source of tx.table("knowledge_sources").find({ item_id: item.id, kind: "run" })) {
    const ref = id<"run">().safeParse(source.ref);
    if (!ref.success) return;
    runs.add(ref.data);
  }
  if ([...runs].some((run) => !finished(tx.table("runs").get(run), now))) return;
  return [...runs];
}

function firstRepair(run: FinishedRun, candidates: FinishedRun[] = []) {
  let start = 0;
  let end = candidates.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if ((candidates[middle]?.end ?? Infinity) <= run.end) start = middle + 1;
    else end = middle;
  }
  for (let index = start; index < candidates.length; index++) {
    const candidate = candidates[index];
    if (candidate && candidate.begin > run.begin) return candidate;
  }
}

function repairs(run: FinishedRun, successes: Map<string, FinishedRun[]>, since: number) {
  const { attempts, compiled } = run.facts;
  const steps = new Map(compiled.steps.map((entry) => [entry.step.id, entry]));
  const rows: Evidence[] = [];
  for (const [index, failed] of attempts.entries()) {
    if (
      failed.state !== "failed" ||
      failed.approval ||
      (run.end <= since && !successes.has(failed.step))
    )
      continue;
    const later = attempts.slice(index + 1);
    const original = steps.get(failed.step)?.recheck?.original ?? failed.step;
    const recheck = later.find(
      (attempt) =>
        attempt.state === "succeeded" &&
        (attempt.step === failed.step || steps.get(attempt.step)?.recheck?.original === original),
    );
    const repaired = recheck ? run : firstRepair(run, successes.get(failed.step));
    if (!repaired || repaired.end <= since) continue;
    const check = recheck && steps.get(recheck.step)?.recheck;
    const fix =
      check &&
      later.slice(0, later.indexOf(recheck)).findLast((attempt) => {
        const repair = steps.get(attempt.step)?.repair;
        return (
          attempt.state === "succeeded" && repair?.of === check.of && repair.round === check.round
        );
      });
    rows.push({
      at: repaired.end,
      runs: repaired === run ? [run.id] : [run.id, repaired.id],
      record: {
        type: "repaired step",
        step: failed.step,
        reason: failed.reason,
        repair: fix ? "fix" : repaired === run ? "later attempt" : "later run",
        fixAnswer: fix?.output ?? fix?.agent?.lastText,
      },
      failedAttempt: failed.id,
    });
  }
  return rows;
}

function ownerAnswer(tx: ReadTx, run: Run, ask: Row<"asks">) {
  const messages =
    run.facts.attempts
      .find(({ id }) => id === ask.attempt)
      ?.agent?.messages.filter(({ kind }) => kind === "answer") ?? [];
  const linked = messages.findLast(({ ask: answered }) => answered === ask.id);
  if (linked) return linked.text;
  const matches = messages.filter((message) => !message.ask && message.about === ask.text);
  if (matches.length !== 1) return;
  const questions = tx.table("asks").find({
    run: run.id,
    attempt: ask.attempt,
    state: "answered",
    kind: "question",
    text: ask.text,
  });
  if (questions.length === 1) return matches[0]?.text;
}

function snapshot(tx: ReadTx, project: ProjectId, since: number, now: number) {
  const finishedHere = (run: Run | undefined): run is FinishedRun =>
    finished(run, now) && run.project === project;
  const recent = tx.learningRuns(project, since, now);
  const runs = recent.filter(finishedHere);
  const byId = new Map(runs.map((run) => [run.id, run]));
  const getRun = (id: RunId | undefined) => {
    if (!id) return;
    const run = byId.get(id) ?? tx.table("runs").get(id);
    if (!finishedHere(run)) return;
    byId.set(id, run);
    return run;
  };
  const rows: Evidence[] = [];
  const items = tx.table("knowledge_items");
  const owner = tx.table("users").find()[0]?.id;
  const reviews = tx.learningReviews(project, since, now);
  const asks = new Map(reviews.asks.map((ask) => [ask.id, ask]));
  const explanations = new Map(reviews.explanations.map((row) => [row.id, row]));
  const decisions = new Map(reviews.decisions.map((decision) => [decision.id, decision]));
  const pipelines = new Map<Run["pipeline"], typeof runs>();
  for (const run of runs) {
    const group = pipelines.get(run.pipeline) ?? [];
    group.push(run);
    pipelines.set(run.pipeline, group);
    rows.push({ at: run.end, runs: [run.id], record: { type: "finished run", state: run.state } });
    for (const row of tx.table("executions").find({ run: run.id }))
      if (row.explanation?.acceptedAt !== undefined) explanations.set(row.id, row);
    for (const ask of tx.table("asks").find({ run: run.id, state: "answered" }))
      asks.set(ask.id, ask);
    const related = new Set([
      ...tx
        .table("knowledge_versions")
        .find({ run_id: run.id })
        .map(({ item_id }) => item_id),
      ...tx
        .table("knowledge_sources")
        .find({ kind: "run", ref: run.id })
        .map(({ item_id }) => item_id),
    ]);
    for (const item of related) {
      for (const decision of tx.table("knowledge_decisions").find({ item_id: item }))
        decisions.set(decision.id, decision);
    }
  }
  for (const [pipeline, group] of pipelines) {
    const succeeded = new Set(
      group.flatMap((run) =>
        [...new Map(run.facts.attempts.map((attempt) => [attempt.step, attempt.state]))]
          .filter(([, state]) => state === "succeeded")
          .map(([step]) => step),
      ),
    );
    const older = succeeded.size
      ? tx.learningRuns(project, -Infinity, since, pipeline).filter(finishedHere)
      : [];
    const history = [...group, ...older].sort(
      (a, b) => a.end - b.end || a.begin - b.begin || a.id.localeCompare(b.id),
    );
    const successes = new Map<string, typeof runs>();
    for (const run of history) {
      const latest = new Map(run.facts.attempts.map((attempt) => [attempt.step, attempt.state]));
      for (const [step, state] of latest) {
        if (state !== "succeeded" || !succeeded.has(step)) continue;
        const choices = successes.get(step) ?? [];
        choices.push(run);
        successes.set(step, choices);
      }
    }
    for (const run of history) rows.push(...repairs(run, successes, since));
  }
  for (const row of explanations.values()) {
    const run = getRun(row.run);
    const explanation = row.explanation;
    const accepted = explanation?.acceptedAt;
    if (!run || accepted === undefined || accepted > now || explanation?.result?.state !== "done")
      continue;
    const at = Math.max(accepted, run.end);
    if (at <= since) continue;
    const { cause, lines, sure, suggestion } = explanation.result.answer;
    rows.push({
      at,
      runs: [run.id],
      record: {
        type: "accepted explanation",
        step: row.step,
        cause,
        lines,
        sure,
        suggestion: suggestion?.text,
      },
    });
  }
  for (const ask of asks.values()) {
    const run = getRun(ask.run);
    if (!run || !ask.by || !("user" in ask.by) || ask.by.user !== owner) continue;
    const at = Math.max(ask.at ?? 0, run.end);
    if (at <= since || at > now) continue;
    if (ask.kind === "approval" && ask.answer === "rejected") {
      rows.push({
        at,
        runs: [run.id],
        record: { type: "rejected approval", text: ask.text, reason: ask.comment },
      });
    }
    if (ask.kind === "question") {
      const answer = ownerAnswer(tx, run, ask);
      if (answer !== undefined)
        rows.push({
          at,
          runs: [run.id],
          record: { type: "question and answer", question: ask.text, answer },
        });
    }
  }
  for (const decision of decisions.values()) {
    if (!("user" in decision.actor) || decision.actor.user !== owner) continue;
    if (
      decision.decision !== "reject" &&
      decision.decision !== "edit" &&
      !(decision.decision === "approve" && decision.version > 1)
    )
      continue;
    const item = items.get(decision.item_id);
    if (item?.project_id !== project) continue;
    const sourceRuns = trustedSources(tx, item, now);
    if (!sourceRuns?.length) continue;
    const sources = sourceRuns.map(getRun);
    if (sources.some((run) => !run)) continue;
    const version = versionOf(tx, item.id, 1);
    if ("user" in version.actor) continue;
    const at = Math.max(decision.at, ...sources.map((run) => run?.end ?? 0));
    if (at <= since || at > now) continue;
    rows.push({
      at,
      runs: sourceRuns,
      record: {
        type: "suggestion reviewed",
        before: textOf(version),
        decision: decision.decision,
        reason: decision.reason,
        correction:
          decision.version > 1 ? textOf(versionOf(tx, item.id, decision.version)) : undefined,
      },
    });
  }
  let unsafe = 0;
  if (rows.length) {
    for (const scope of [project, null]) {
      for (const item of items.find({ project_id: scope, state: "in_use" })) {
        if (item.kind === "idea") continue;
        const sources = trustedSources(tx, item, now);
        if (!sources) {
          unsafe++;
          continue;
        }
        rows.push({
          at: item.confirmed_at ?? item.created_at,
          runs: [],
          maskRuns: sources,
          lesson: { id: item.id, version: item.version },
          record: {
            type: "lesson in use",
            global: scope === null,
            kind: item.kind,
            ...textOf(versionOf(tx, item.id, item.version)),
          },
        });
      }
    }
  }
  return {
    rows,
    unsafe,
    untrusted: recent.filter((run) => run.trust !== "trusted" && !unfinished(run.state)).length,
  };
}

function masked(data: unknown, hide: (text: string) => string): unknown {
  if (typeof data === "string") {
    if (data.includes(UNREADABLE)) throw new Error(UNREADABLE);
    const safe = hide(data);
    if (safe === UNREADABLE) throw new Error(UNREADABLE);
    return safe;
  }
  if (Array.isArray(data)) return data.map((value) => masked(value, hide));
  if (data && typeof data === "object")
    return Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, masked(value, hide)]),
    );
  return data;
}

export async function learningEvidence(
  { store, vault, logs, clock }: Pick<Ports, "store" | "vault" | "logs" | "clock">,
  project: ProjectId,
  since: number,
  wanted: () => boolean,
) {
  const through = clock.now();
  const { rows, hide, untrusted, unsafe } = store.read((tx) => ({
    ...snapshot(tx, project, since, through),
    hide: explainerMask(tx, vault),
  }));
  const parts: { order: number; line: string }[] = [];
  const runs = new Set<RunId>();
  const lessons: NonNullable<Row<"learning_sessions">["input"]>["lessons"] = [];
  let bytes = 0;
  let hidden = unsafe;
  const masks = new Map<RunId, (text: string) => string>();
  let leftOut = 0;
  rows.sort((a, b) => b.at - a.at || Number(!!a.lesson) - Number(!!b.lesson));
  const ordered = rows.map((evidence, order) => ({ evidence, order }));
  const firstRun = ordered.find(({ evidence }) => evidence.runs.length > 0);
  // Keep some new evidence and give the lesson catalog first claim on the remaining space.
  const priority = [
    ...(firstRun ? [firstRun] : []),
    ...ordered.filter(({ evidence }) => evidence.lesson),
    ...ordered.filter((row) => !row.evidence.lesson && row !== firstRun),
  ];
  for (const { evidence, order } of priority) {
    if (!wanted()) return;
    if (bytes >= LIMIT - 400) {
      leftOut++;
      continue;
    }
    const { failedAttempt, runs: ids, record, lesson } = evidence;
    try {
      if (ids.some((id) => hide(id) !== id) || (lesson && hide(lesson.id) !== lesson.id)) {
        hidden++;
        continue;
      }
      const localMask = (text: string) => {
        for (const run of evidence.maskRuns ?? ids) {
          let mask = masks.get(run);
          if (!mask) {
            mask = store.read((tx) => maskRunText(tx, vault, run));
            masks.set(run, mask);
          }
          text = mask(text);
          if (text === UNREADABLE) return text;
        }
        return hide(text);
      };
      const safe = masked(record, localMask);
      const log =
        failedAttempt &&
        store.read((tx) => ({
          source: executionOf(tx, failedAttempt),
          activity: tx.table("activities").find({ attempt: failedAttempt }),
        }));
      const end =
        log &&
        (await tail(logs, log.source, log.activity, localMask, 6000, 80, "container").catch(
          unreadableTail,
        ));
      const lines = end?.lines
        .toReversed()
        .sort((a, b) => b.at - a.at)
        .flatMap(({ text }) => {
          if (!text.includes(UNREADABLE)) return [text];
          hidden++;
          return [];
        });
      const line = JSON.stringify({
        at: evidence.at,
        runs: ids,
        lesson: lesson?.id,
        evidence: safe,
        ...(end && { logNewestFirst: lines, note: masked(end.note, localMask) }),
      });
      const length = utf8Length(line) + 1;
      if (bytes + length > LIMIT - 400) {
        leftOut++;
        continue;
      }
      bytes += length;
      parts.push({ order, line });
      for (const id of ids) runs.add(id);
      if (lesson) lessons.push(lesson);
    } catch {
      hidden++;
    }
  }
  const summary = `Omitted: ${untrusted} untrusted runs, ${hidden} records or log lines that could not be included safely, and ${leftOut} records over the size limit.`;
  return {
    text: [...parts.sort((a, b) => a.order - b.order).map(({ line }) => line), summary].join("\n"),
    runs: [...runs],
    lessons,
    through,
  };
}

export function evidenceStillSafe(text: string, hide: (text: string) => string) {
  try {
    return text
      .split("\n")
      .slice(0, -1)
      .every((line) => {
        const record: unknown = JSON.parse(line);
        return JSON.stringify(masked(record, hide)) === line;
      });
  } catch {
    return false;
  }
}
