import type { Operations, RunStart } from "@runvo/api";
import {
  type Caller,
  type InputRule,
  id,
  ok,
  pipelineText,
  type RunTriggerEnding,
  reached,
  readJsonObject,
  readPath,
  readRunTrigger,
  refuse,
  runInputRef,
  type Value,
  value,
} from "@runvo/core";
import type { Clock, Ports, ReadTx, Row, Tx } from "@runvo/ports";
import type { Services } from "../interfaces";
import { projectOf } from "../projects";
import { recordTriggerTrust, startRun } from "../starts/request";
import { changed, pausedIn } from "../system";

type Run = Row<"runs">;
type Request = Row<"start_requests">;
type Settings = Extract<ReturnType<typeof readRunTrigger>, { ok: true }>["value"];

export function missingTriggerInput(
  rules: Record<string, InputRule>,
  mappings: Record<string, unknown>,
) {
  const missing = Object.entries(rules).find(
    ([name, rule]) => rule.required && rule.default === undefined && !Object.hasOwn(mappings, name),
  );
  if (missing) return `Choose a value or source field for input "${missing[0]}".`;
}

export function runTriggerLoops(
  tx: ReadTx,
  project: Row<"pipelines">["project"],
  pipeline: Run["pipeline"],
  source: Run["pipeline"],
  before?: Row<"triggers">["id"],
) {
  const edges = tx
    .table("triggers")
    .find({ project, kind: "run" })
    .filter((row) => row.removedAt === undefined && row.id !== before);
  const visited = new Set<string>();
  const next = [pipeline];
  for (const downstream of next) {
    if (downstream === source) return true;
    if (visited.has(downstream)) continue;
    visited.add(downstream);
    for (const edge of edges) if (edge.runSource === downstream) next.push(edge.pipeline);
  }
  return false;
}

export function saveRunTrigger(
  tx: Tx,
  clock: Clock,
  who: Caller,
  input: Operations["trigger.save"]["in"],
) {
  const parsed = readRunTrigger(input.settings);
  if (!parsed.ok) return parsed;
  const pipeline = tx.table("pipelines").get(input.pipeline);
  const source = tx.table("pipelines").get(parsed.value.source);
  if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, pipeline.project))
    return refuse("not_found", "There is no such pipeline.");
  if (!source || source.removedAt !== undefined || source.project !== pipeline.project)
    return refuse("invalid", "Choose a source pipeline from this project.");
  const before = input.id ? tx.table("triggers").get(input.id) : undefined;
  if (
    input.id &&
    (!before ||
      before.removedAt !== undefined ||
      before.kind !== "run" ||
      before.pipeline !== pipeline.id)
  )
    return refuse("not_found", "There is no such run trigger.");

  const rules =
    tx.table("pipeline_versions").get(`${pipeline.id}/${pipeline.version}`)?.compiled.pipeline
      .inputs ?? {};
  const missing = missingTriggerInput(rules, parsed.value.inputs);
  if (missing) return refuse("invalid", missing);

  if (runTriggerLoops(tx, pipeline.project, pipeline.id, source.id, before?.id))
    return refuse("invalid", "This trigger would make a loop between pipelines.");

  const row: Row<"triggers"> = {
    id: before?.id ?? id<"trigger">().parse(clock.newId()),
    kind: "run",
    revision: (before?.revision ?? 0) + 1,
    on: input.on ?? before?.on ?? true,
    project: pipeline.project,
    pipeline: pipeline.id,
    runSource: source.id,
    settings: parsed.value,
    by: before?.by ?? who.actor,
  };
  if (before) tx.table("triggers").replace(before, row);
  else tx.table("triggers").add(row);
  changed(tx, clock.now(), "triggers", who.actor);
  return ok(row);
}

function readBinding(run: Run, current: RunTriggerEnding, path: string): unknown {
  const parsed = runInputRef(path);
  if (!parsed.ok) return undefined;
  const ref = parsed.value;
  if (ref.kind === "id") return run.id;
  if (ref.kind === "state") return current;
  if (ref.kind === "input")
    return Object.getOwnPropertyDescriptor(run.facts.inputs, ref.name)?.value;
  if (ref.kind !== "output") return undefined;
  const { attempts, compiled } = run.facts;
  const latest = (step: string) => attempts.findLast((entry) => entry.step === step);
  const rechecks = compiled.steps.filter(({ recheck }) => recheck?.original === ref.step);
  const attempt =
    rechecks
      .toReversed()
      .map(({ step }) => latest(step.id))
      .find(
        (entry) =>
          entry?.state === "succeeded" || entry?.state === "failed" || entry?.state === "lost",
      ) ?? latest(ref.step);
  if (attempt?.state !== "succeeded" || !attempt.output) return undefined;
  if (ref.path.length === 0) return attempt.output;
  const json = readJsonObject(attempt.output);
  const hit = json && readPath(json, ref.path);
  return hit?.found ? hit.value : undefined;
}

function mapInputs(
  run: Run,
  state: RunTriggerEnding,
  settings: Settings,
  saved: Row<"pipeline_versions">,
) {
  const entries: [string, Value][] = [];
  for (const [name, mapping] of Object.entries(settings.inputs)) {
    const found = typeof mapping === "object" ? readBinding(run, state, mapping.from) : mapping;
    if (found === undefined)
      return refuse(
        "invalid",
        `No value was available for input "${name}" from ${typeof mapping === "object" ? mapping.from : "the trigger"}.`,
      );
    const checked = value.safeParse(found);
    if (!checked.success)
      return refuse("invalid", `Input "${name}" needs a text, number, or on/off value.`);
    entries.push([name, checked.data]);
  }
  const checked = pipelineText.inputs(saved.compiled.pipeline, Object.fromEntries(entries));
  if (!checked.ok && checked.problems[0]?.text.endsWith("must be a number"))
    return refuse(
      "invalid",
      `${checked.problems[0].text}. For a step output, put the number in a JSON field and map that field.`,
    );
  return checked;
}

/** Records what followed the ending before the transaction that saves it can commit. */
export function followRun(
  tx: Tx,
  clock: Clock,
  run: Run,
  state: RunTriggerEnding,
  past: ReadonlySet<RunTriggerEnding>,
) {
  const triggers = tx.table("triggers").find({ kind: "run", runSource: run.pipeline, on: true });
  if (triggers.length === 0) return;
  const at = clock.now();
  const followDepth = (run.followDepth ?? 0) + 1;
  const paused = pausedIn(tx, run.project, at);
  const held = run.trust !== "trusted";
  const reason = held ? "The source run was untrusted." : paused ? "Runvo was paused." : undefined;
  for (const trigger of triggers) {
    if (trigger.removedAt !== undefined || trigger.project !== run.project) continue;
    const parsed = readRunTrigger(trigger.settings);
    if (
      !parsed.ok ||
      !parsed.value.endings.includes(state) ||
      parsed.value.endings.some((one) => past.has(one))
    )
      continue;
    const startKey = `run:${trigger.id}:${run.id}`;
    if (tx.table("start_requests").get(startKey)) continue;
    const pipeline = tx.table("pipelines").get(trigger.pipeline);
    if (!pipeline || pipeline.removedAt !== undefined) continue;
    const saved = tx.table("pipeline_versions").get(`${pipeline.id}/${pipeline.version}`);
    if (!saved) continue;
    const inputs = mapInputs(run, state, parsed.value, saved);
    const problem =
      followDepth > 5
        ? "This run already follows five runs in a row."
        : !inputs.ok
          ? (inputs.problems[0]?.text ?? "Check the trigger inputs.")
          : undefined;
    const request: Request = {
      id: startKey,
      startKey,
      pipeline: pipeline.id,
      version: saved.version,
      runTrigger: trigger.id,
      follows: run.id,
      followDepth,
      by: { service: "trigger", id: trigger.id },
      origin: { starter: "owner", code: { none: true }, text: held ? [{ by: "unknown" }] : [] },
      inputs: inputs.ok ? inputs.value : {},
      at,
      untapped: true,
      state: problem ? "refused" : reason ? "held" : "pending",
      ...(problem ? { problem } : reason ? { reason } : {}),
      ...(paused && { runPaused: true }),
    };
    tx.table("start_requests").add(request);
    if (!problem && held) recordTriggerTrust(tx, clock, request, false);
    if (!problem && !reason)
      tx.jobs.add({ key: `dispatch:${startKey}`, job: { do: "run_dispatch", start: startKey } });
    changed(tx, at, "triggers");
  }
}

export function runStarts(tx: ReadTx, trigger: Row<"triggers">): RunStart[] {
  return tx
    .table("start_requests")
    .find({ runTrigger: trigger.id })
    .sort((a, b) => b.at - a.at)
    .filter((row, index) => index < 10 || row.state === "held")
    .flatMap((row) =>
      row.follows
        ? [
            {
              id: row.id,
              follows: row.follows,
              at: row.at,
              state: row.state,
              run: row.run,
              reason: row.problem ?? row.reason,
              canStart: canStartRunTrigger(row),
            },
          ]
        : [],
    );
}

export const canStartRunTrigger = (row: Request) =>
  row.state === "held" && row.runPaused === true && row.origin.text.length === 0;

export function runStartChanged(tx: Tx, clock: Clock, row: Request, run?: Run["id"]) {
  if (!row.runTrigger) return;
  const now = clock.now();
  changed(tx, now, "triggers");
  const parent = run && row.follows && tx.table("runs").get(row.follows);
  if (parent)
    tx.events.add({
      at: now,
      about: { run: parent.id, project: parent.project },
      is: "run",
      data: null,
    });
}

export function dispatchRun({ clock, store }: Ports, services: Services, key: string) {
  reached("server.run_trigger_saved");
  store.change((tx) => {
    const row = tx.table("start_requests").get(key);
    if (!row?.runTrigger || row.state !== "pending") return;
    const trigger = tx.table("triggers").get(row.runTrigger);
    if (!trigger?.on) {
      tx.table("start_requests").replace(row, {
        ...row,
        state: "refused",
        problem: "The run trigger was switched off.",
      });
      return runStartChanged(tx, clock, row);
    }
    if (pausedIn(tx, trigger.project, clock.now())) {
      tx.table("start_requests").replace(row, {
        ...row,
        state: "held",
        runPaused: true,
        reason: "Runvo was paused.",
      });
      return runStartChanged(tx, clock, row);
    }
    launchRunTrigger(tx, clock, services, row, false);
  });
}

export function launchRunTrigger(
  tx: Tx,
  clock: Clock,
  services: Services,
  row: Request,
  tapped: boolean,
) {
  const result = startRun(tx, clock, services, { ...row, tapped }, row.version);
  if (!result.ok && tx.table("start_requests").get(row.id)?.state === "pending") {
    tx.table("start_requests").replace(row, {
      ...row,
      state: "refused",
      problem: result.problems[0]?.text,
    });
  }
  runStartChanged(tx, clock, row, result.ok ? result.value.run : undefined);
}
