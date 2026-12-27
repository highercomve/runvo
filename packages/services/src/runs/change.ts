import { type AttemptId, type ExecutionId, ok, type Result, type RunEvent, type RunFacts, type RunId, type RunJob, refuse, runRules } from "@runvo/core";
import { type Clock, given, type ReadTx, type Row, type Tx } from "@runvo/ports";
import { unfinished } from "../projects";
import { syncPins } from "../retention";

export type ExecutionFacts = NonNullable<Row<"executions">["facts"]>;

const AFTER_LOG: RunJob["do"][] = ["collect", "cleanup", "release_files"];

/** Saves new facts together with everything that follows from them. */
export function save(tx: Tx, clock: Clock, was: Row<"runs">, facts: RunFacts, jobs: RunJob[], event?: RunEvent) {
  const now = clock.now();
  const { end = now, ...rest } = was;
  const next = { ...rest, facts, state: facts.state, ...(!unfinished(facts.state) && { end }) };
  tx.table("runs").replace(was, next);
  syncPins(tx, next);
  tx.events.add({ at: now, about: { run: was.id, project: was.project }, is: "run", data: null, ...(event?.is === "tap" && { by: event.by }) });
  addJobs(tx, clock, facts, jobs);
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
    tx.jobs.add({ key: [job.do, attempt?.id ?? facts.id, at ?? ("launchVersion" in job ? job.launchVersion : undefined)].join(":"), run: facts.id, ...(at !== undefined && { notBefore: at }), job });
  }
}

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
  const next = runRules.next(row.facts, event, given(clock));
  if (!next.ok) return next;
  if (next.value.facts !== row.facts) save(tx, clock, row, next.value.facts, next.value.jobs, event);
  return ok(null);
}

/** Changes one execution as it is now. */
export function mark(tx: Tx, id: ExecutionId, fields: Partial<Row<"executions">>) {
  const row = tx.table("executions").get(id);
  if (row) tx.table("executions").replace(row, { ...row, ...fields });
}

export const executionOf = (tx: ReadTx, attempt: AttemptId | undefined) => (attempt ? tx.table("executions").find({ attempt }, { limit: 1 })[0] : undefined);
export const unfinishedRuns = (tx: ReadTx) => (["running", "queued", "waiting"] as const).flatMap((state) => tx.table("runs").find({ state }));
