import { type AttemptId, type ExecutionId, ok, type Result, type RunEvent, type RunFacts, type RunId, type RunJob, refuse, runRules } from "@runvo/core";
import { type Clock, given, type ReadTx, type Row, type Tx } from "@runvo/ports";
import { unfinished } from "../projects";
import { advanceQueue } from "../queue";
import { syncPins } from "../retention";

export type ExecutionFacts = NonNullable<Row<"executions">["facts"]>;

const AFTER_LOG: RunJob["do"][] = ["collect", "cleanup", "release_files"];

/** Saves new facts together with everything that follows from them. */
export function save(tx: Tx, clock: Clock, was: Row<"runs">, facts: RunFacts, jobs: RunJob[], event?: RunEvent) {
  const now = clock.now();
  const { end = now, ...rest } = was;
  const waiting = was.queueState === "waiting";
  const state = waiting ? "queued" : facts.state;
  const finished = !waiting && !unfinished(facts.state);
  const next = { ...rest, facts, state, ...(finished && { end }) };
  tx.table("runs").replace(was, next);
  syncPins(tx, next);
  tx.events.add({ at: now, about: { run: was.id, project: was.project }, is: "run", data: null, ...(event?.is === "tap" && { by: event.by }) });
  if (tx.table("settings").get("stop_all")) {
    tx.events.add({ at: now, about: {}, is: "changed", data: { what: "system" } });
  }
  addJobs(tx, clock, facts, jobs);
  if (was.queueKey) advanceQueue(tx, clock, was.queueKey);
}

export function addJobs(tx: Tx, clock: Clock, facts: RunFacts, jobs: RunJob[]) {
  for (const job of jobs) {
    const attempt = "attempt" in job ? facts.attempts.find((entry) => entry.id === job.attempt) : undefined;
    // The execution gets its id here, so that a repeated request to the runner is always the same one.
    const before = executionOf(tx, attempt?.id);
    if (job.do === "launch" && before) mark(tx, before.id, { logOver: false, end: undefined });
    else if (job.do === "launch" && attempt) {
      tx.table("executions").add({
        id: clock.newId() as ExecutionId,
        run: facts.id,
        step: attempt.step,
        attempt: attempt.id,
        epoch: attempt.epoch,
        generation: 1,
        position: 0,
        logOver: false,
        cleaned: false,
        begin: clock.now(),
      });
    }
    // What needs the whole log is due only once that is saved: `logEnded` adds it then.
    if (AFTER_LOG.includes(job.do) && before && !before.logOver) continue;
    const at = "at" in job ? job.at : undefined;
    tx.jobs.add({ key: keyOf(job, attempt?.id ?? facts.id), run: facts.id, ...(at !== undefined && { notBefore: at }), job });
  }
}

const keyOf = (job: RunJob, about: string) => [job.do, about, "at" in job ? job.at : "launchVersion" in job ? job.launchVersion : undefined].join(":");

/** Adds what had to wait for the log. Which of the two is right follows from the attempt; asking twice changes nothing. */
export function logEnded(tx: Tx, clock: Clock, { run, attempt: id }: Row<"executions">) {
  const facts = tx.table("runs").get(run)?.facts;
  const attempt = facts?.attempts.find((entry) => entry.id === id);
  if (!facts || !attempt?.quiet) return;
  if (attempt.state === "collecting") {
    if (!attempt.publication) addJobs(tx, clock, facts, [{ do: "collect", attempt: attempt.id }]);
  } else addJobs(tx, clock, facts, [{ do: "cleanup", attempt: attempt.id }]);
}

/** The only way in which a run changes: the rules decide, this saves. */
export function apply(tx: Tx, clock: Clock, run: RunId, event: RunEvent): Result<null> {
  const row = tx.table("runs").get(run);
  if (!row) return refuse("not_found", "There is no such run.");
  // Only time starts steps, so a run that waits in line stands still. Whoever gets the key is looked at again.
  if (event.is === "time" && row.queueState === "waiting") return ok(null);
  const next = runRules.next(row.facts, event, given(clock));
  if (!next.ok) return next;
  if (next.value.facts !== row.facts) save(tx, clock, row, next.value.facts, next.value.jobs, event);
  else if (row.queueKey) advanceQueue(tx, clock, row.queueKey);
  return ok(null);
}

/** Changes one execution as it is now. A step that no longer needs its slot, or its place in the line, lets the next one start. */
export function mark(tx: Tx, id: ExecutionId, fields: Partial<Row<"executions">>) {
  const row = tx.table("executions").get(id);
  if (!row) return;
  const next = { ...row, ...fields };
  tx.table("executions").replace(row, next);
  if (placeOf(next) !== placeOf(row) && placeOf(next) !== "running") startWaiting(tx);
}

const DEFAULT_MAX_SCRIPTS = 4;

export function scriptLimit(tx: ReadTx): number {
  const raw = (tx.table("settings").get("app")?.value as { maxScripts?: unknown } | undefined)?.maxScripts;
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_SCRIPTS;
}

/** Checkouts and source checks are no executions, so they never take a slot. */
function placeOf({ logOver, slotAt, facts, waitReason }: Row<"executions">): "running" | "waiting" | undefined {
  if (logOver || facts?.state === "over" || facts?.state === "never_started") return undefined;
  if (facts || slotAt !== undefined) return "running";
  return waitReason === undefined ? undefined : "waiting";
}

/** The free slots, and who waits for one, the oldest first. */
function line(tx: ReadTx) {
  const open = tx.table("executions").find({ logOver: false });
  const waiting = open.filter((row) => placeOf(row) === "waiting").sort((a, b) => (isOlder(a, b) ? -1 : 1));
  return { free: scriptLimit(tx) - open.filter((row) => placeOf(row) === "running").length, waiting };
}

const isOlder = (a: Row<"executions">, b: Row<"executions">) => a.begin < b.begin || (a.begin === b.begin && a.id < b.id);

/** Whether a slot is left for this step after all older ones that wait. */
export function hasSlot(tx: ReadTx, row: Row<"executions">): boolean {
  const { free, waiting } = line(tx);
  return waiting.filter((other) => isOlder(other, row)).length < free;
}

/** Gives the oldest waiting steps their launch job back, one for each free slot. */
export function startWaiting(tx: Tx) {
  const { free, waiting } = line(tx);
  for (const row of waiting.slice(0, Math.max(0, free))) {
    const run = tx.table("runs").get(row.run);
    const attempt = run?.facts.attempts.find((entry) => entry.id === row.attempt);
    if (!attempt) continue;
    const job: RunJob = { do: "launch", attempt: attempt.id, ...(attempt.launchVersion !== undefined && { launchVersion: attempt.launchVersion }) };
    tx.jobs.add({ key: keyOf(job, attempt.id), run: row.run, job });
  }
}

export const executionOf = (tx: ReadTx, attempt: AttemptId | undefined) => (attempt ? tx.table("executions").find({ attempt }, { limit: 1 })[0] : undefined);
export const unfinishedRuns = (tx: ReadTx) => (["running", "queued", "waiting"] as const).flatMap((state) => tx.table("runs").find({ state }));
