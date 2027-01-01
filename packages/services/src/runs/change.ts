import { createHash } from "node:crypto";
import {
  type AgentName,
  type AskId,
  type Attempt,
  type AttemptId,
  type ExecutionId,
  id,
  ok,
  type Result,
  type RunEvent,
  type RunFacts,
  type RunId,
  type RunJob,
  refuse,
  runRules,
} from "@runvo/core";
import { type Clock, given, type ReadTx, type Row, type Tx } from "@runvo/ports";
import { unclearAttempt, unclearText } from "../inbox/ignored";
import { askNotification, failureNotification } from "../notifications";
import { telegramClosed } from "../notifications/telegram/messages";
import { unfinished } from "../projects";
import { syncPins } from "../retention";
import { saveRun } from "./ending";
import { advanceQueue } from "./queue";

export type ExecutionFacts = NonNullable<Row<"executions">["facts"]>;

const AFTER_LOG: RunJob["do"][] = ["collect", "cleanup", "release_files"];

/** Saves new facts together with everything that follows from them. */
export function save(
  tx: Tx,
  clock: Clock,
  was: Row<"runs">,
  facts: RunFacts,
  jobs: RunJob[],
  event?: RunEvent,
  quiet = false,
) {
  const now = clock.now();
  const { end = now, ...rest } = was;
  const queueState =
    was.queueState === "waiting" && event?.is === "tap" && event.button === "stop_run"
      ? undefined
      : was.queueState;
  const waiting = queueState === "waiting";
  const state = waiting ? "queued" : facts.state;
  const finished = !waiting && !unfinished(facts.state);
  const next = { ...rest, queueState, facts, state, ...(finished && { end }) };
  saveRun(tx, clock, was, next);
  failureNotification(tx, clock, was, next);
  for (const job of jobs) {
    if (job.do === "agent_open") openAsk(tx, clock, next, job);
    if (job.do === "agent_close") closeAsk(tx, clock, job.ask, job.outcome);
  }
  syncApprovals(tx, clock, next);
  syncModelWait(tx, clock, next);
  syncUnclear(tx, clock, next);
  syncSignIn(tx, clock, next);
  syncToolWait(tx, clock, next);
  syncPins(tx, next);
  if (!quiet)
    tx.events.add({
      at: now,
      about: { run: was.id, project: was.project },
      is: "run",
      data: null,
      ...(event?.is === "tap" && { by: event.by }),
    });
  if (!quiet && tx.table("settings").get("stop_all")) {
    tx.events.add({ at: now, about: {}, is: "changed", data: { what: "system" } });
  }
  addJobs(
    tx,
    clock,
    facts,
    jobs.filter((job) => job.do !== "agent_open" && job.do !== "agent_close"),
  );
  if (was.queueKey) advanceQueue(tx, clock, was.queueKey);
}

const currentOf = (run: Row<"runs">) =>
  run.facts.compiled.steps
    .map(({ step }) => run.facts.attempts.findLast((entry) => entry.step === step.id))
    .filter((entry) => entry !== undefined);
const hash = (parts: unknown) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const everybody = (tx: Tx) =>
  tx
    .table("users")
    .find()
    .map((user) => user.id);

type AgentAsk = Pick<Row<"asks">, "id" | "kind" | "text" | "choices" | "until" | "tool">;
function putAsk(
  tx: Tx,
  clock: Clock,
  run: Row<"runs">,
  attempt: Attempt,
  { choices, until, ...ask }: AgentAsk,
) {
  const row: Row<"asks"> = {
    ...ask,
    run: run.id,
    attempt: attempt.id,
    step: attempt.step,
    project: run.project,
    title: attempt.step,
    // Lists show only its beginning. `inbox.get` gives all of it.
    parts: { message: ask.text, results: [], facts: [] },
    ...(choices && { choices }),
    ...(until !== undefined && { until }),
    mayAnswer: everybody(tx),
    basis: hash([ask.id, ask.text, choices]),
    state: "open",
  };
  const before = tx.table("asks").get(ask.id);
  if (before) tx.table("asks").replace(before, row);
  else tx.table("asks").add(row);
  if (before?.state !== "open") askNotification(tx, clock, row, run);
  tx.events.add({
    at: clock.now(),
    about: { run: run.id, project: run.project },
    is: "asks",
    data: null,
  });
}

/** What an agent asks. After a Resume the same question, with the same id, belongs to the new attempt. */
function openAsk(
  tx: Tx,
  clock: Clock,
  run: Row<"runs">,
  { attempt: of, wait }: Extract<RunJob, { do: "agent_open" }>,
) {
  const attempt = run.facts.attempts.find((entry) => entry.id === of);
  if (!attempt || wait.for === "sign_in") return;
  putAsk(tx, clock, run, attempt, {
    id: wait.ask,
    kind: wait.for === "quota" ? "work_limit" : wait.for,
    text: wait.text,
    choices: wait.choices,
    until: wait.until,
  });
}

function closeAsk(tx: Tx, clock: Clock, ask: AskId, state: "answered" | "expired" | "cancelled") {
  const row = tx.table("asks").get(ask);
  if (row?.state !== "open") return;
  tx.table("asks").replace(row, { ...row, state });
  telegramClosed(tx, clock, ask);
  tx.events.add({
    at: clock.now(),
    about: { ...(row.run && { run: row.run }), ...(row.project && { project: row.project }) },
    is: "asks",
    data: null,
  });
}

/** An unclear step waits for a decision through its buttons in the run. */
function syncUnclear(tx: Tx, clock: Clock, run: Row<"runs">) {
  for (const ask of tx.table("asks").find({ run: run.id, kind: "unclear", state: "open" })) {
    if (!unclearAttempt(run, ask)) closeAsk(tx, clock, ask.id, "cancelled");
  }
  for (const attempt of currentOf(run)) {
    const undecided =
      attempt.state === "lost" && !attempt.toleratedBy && !run.facts.restartsExpired;
    const ask = id<"ask">().parse(attempt.id);
    if (undecided && tx.table("asks").get(ask)?.kind !== "unclear")
      putAsk(tx, clock, run, attempt, {
        id: ask,
        kind: "unclear",
        text: unclearText(!!attempt.agent),
      });
    if (attempt.state === "lost" && !undecided) {
      for (const row of tx.table("asks").find({ attempt: attempt.id, state: "open" }))
        closeAsk(tx, clock, row.id, "cancelled");
    }
  }
}

function syncModelWait(tx: Tx, clock: Clock, run: Row<"runs">) {
  for (const attempt of currentOf(run)) {
    if (!attempt.modelPick) continue;
    const ask = id<"ask">().parse(attempt.id);
    const before = tx.table("asks").get(ask);
    if (attempt.state === "waiting_input" && !attempt.modelPick.choice) {
      const text = attempt.reason ?? "Open the step to see why it is waiting for a model.";
      const until = attempt.modelPickDeadline;
      if (
        before?.kind !== "model_pick" ||
        before.state !== "open" ||
        before.text !== text ||
        before.until !== until
      )
        putAsk(tx, clock, run, attempt, { id: ask, kind: "model_pick", text, until });
    } else if (before?.kind === "model_pick")
      closeAsk(
        tx,
        clock,
        ask,
        attempt.modelPick.choice
          ? "answered"
          : attempt.reason === "The usage limit wait expired."
            ? "expired"
            : "cancelled",
      );
  }
}

export function syncToolWait(tx: Tx, clock: Clock, run: Row<"runs">) {
  const open = tx.table("asks").find({ run: run.id, kind: "tool_busy", state: "open" });
  const waiting = currentOf(run).flatMap((attempt) => {
    if (attempt.state !== "starting" || attempt.stopRequested) return [];
    const execution = executionOf(tx, attempt.id);
    const text = execution?.toolWait?.notice;
    if (!execution || !text || execution.stopReason || execution.logOver) return [];
    return [{ id: id<"ask">().parse(execution.id), text, attempt }];
  });
  for (const ask of open)
    if (!waiting.some(({ id }) => id === ask.id)) closeAsk(tx, clock, ask.id, "cancelled");
  for (const { id, text, attempt } of waiting) {
    if (open.find((ask) => ask.id === id)?.text !== text)
      putAsk(tx, clock, run, attempt, { id, kind: "tool_busy", text });
  }
}

export function syncSignIn(tx: Tx, clock: Clock, run: Row<"runs">) {
  const waiting = currentOf(run).flatMap<{
    attempt: Attempt;
    until?: number;
    text?: string;
    tool?: Row<"asks">["tool"];
  }>((attempt) => {
    if (attempt.stopRequested) return [];
    const execution = attempt.state === "starting" ? executionOf(tx, attempt.id) : undefined;
    const tool = execution?.tools?.find(({ waiting }) => waiting);
    if (tool) return [{ attempt, text: execution?.notStarted, tool: tool.tool }];
    if (!attempt.agent) return [];
    const wait =
      attempt.state === "waiting_input" &&
      attempt.agent.waits.find((item) => item.for === "sign_in");
    if (wait) return [{ attempt, until: wait.until }];
    if (attempt.state !== "starting") return [];
    const step = run.facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
    const agent =
      attempt.modelPick?.choice?.agent ?? (step?.type === "agent" ? step.agent : undefined);
    return agent && !readyLogin(tx, agent) ? [{ attempt, until: undefined }] : [];
  });
  const open = tx.table("asks").find({ run: run.id, state: "open", kind: "sign_in" });
  const closed = open.filter(
    (ask) => !waiting.some(({ attempt, tool }) => attempt.id === ask.attempt && tool === ask.tool),
  );
  const opened = waiting.filter(
    ({ attempt, tool }) => !open.some((ask) => ask.attempt === attempt.id && ask.tool === tool),
  );
  for (const ask of closed) {
    closeAsk(
      tx,
      clock,
      ask.id,
      ask.until !== undefined && ask.until <= clock.now() ? "expired" : "cancelled",
    );
  }
  for (const { attempt, until, text, tool } of opened) {
    putAsk(tx, clock, run, attempt, {
      id: id<"ask">().parse(clock.newId()),
      kind: "sign_in",
      text: text ?? "Sign in to let this step go on.",
      until,
      tool,
    });
  }
  return closed.length > 0 || opened.length > 0;
}

export const approvalResults = (shown: NonNullable<Attempt["approval"]>["shown"]) =>
  shown.map(({ name, value }) => ({
    name: name.replace(/^(steps\.[\w-]+)(?:\|[\w-]+)+(?=\.)/, "$1"),
    value,
  }));

function syncApprovals(tx: Tx, clock: Clock, run: Row<"runs">) {
  const current = currentOf(run);
  for (const attempt of current) {
    const askId = id<"ask">().parse(attempt.id);
    const before = tx.table("asks").get(askId);
    if (attempt.agent) continue;
    if (attempt.state === "waiting_input" && attempt.approval && !before) {
      const approval = attempt.approval;
      const next = run.facts.compiled.steps
        .filter((entry) => entry.after.includes(attempt.step))
        .map((entry) => entry.step.id);
      const starter =
        "user" in run.by
          ? (tx.table("users").get(run.by.user)?.name ?? run.by.user)
          : run.by.service;
      const files = tx
        .table("artifacts")
        .find({ run: run.id })
        .filter((file) => file.removedAt === undefined)
        .map((file) => file.name);
      const parts = {
        message: approval.message,
        results: approvalResults(approval.shown),
        facts: [
          { name: "Started by", value: starter },
          ...(run.commit ? [{ name: "Commit", value: run.commit }] : []),
          { name: "Saved files", value: files.length ? files.join(", ") : "None" },
          ...(next.length ? [{ name: "Next", value: next.join(", ") }] : []),
        ],
      };
      const row: Row<"asks"> = {
        id: askId,
        run: run.id,
        attempt: attempt.id,
        step: attempt.step,
        project: run.project,
        kind: "approval",
        title: attempt.step,
        text: approval.message,
        parts,
        mayAnswer: everybody(tx),
        ...(approval.until !== undefined && { until: approval.until }),
        basis: hash([askId, parts]),
        state: "open",
      };
      tx.table("asks").add(row);
      askNotification(tx, clock, row, run);
      tx.events.add({
        at: clock.now(),
        about: { run: run.id, project: run.project },
        is: "asks",
        data: null,
      });
    } else if (
      before?.kind === "approval" &&
      before.state === "open" &&
      attempt.state !== "waiting_input"
    ) {
      const approval = attempt.approval;
      tx.table("asks").replace(before, {
        ...before,
        state: approval?.answer
          ? "answered"
          : attempt.reason === "Nobody answered the approval in time." ||
              attempt.reason === "Expired."
            ? "expired"
            : "cancelled",
        ...(approval?.answer && { answer: approval.answer }),
        ...(approval?.comment !== undefined && { comment: approval.comment }),
        ...(approval?.by && { by: approval.by }),
        ...(approval?.at !== undefined && { at: approval.at }),
      });
      telegramClosed(tx, clock, before.id);
      tx.events.add({
        at: clock.now(),
        about: { run: run.id, project: run.project },
        is: "asks",
        data: null,
      });
    }
  }
  for (const ask of tx.table("asks").find({ run: run.id, state: "open" })) {
    if (current.some((attempt) => attempt.id === ask.attempt)) continue;
    tx.table("asks").replace(ask, { ...ask, state: "cancelled" });
    telegramClosed(tx, clock, ask.id);
    tx.events.add({
      at: clock.now(),
      about: { run: run.id, project: run.project },
      is: "asks",
      data: null,
    });
  }
}

export function addJobs(tx: Tx, clock: Clock, facts: RunFacts, jobs: RunJob[]) {
  for (const job of jobs) {
    const attempt =
      "attempt" in job ? facts.attempts.find((entry) => entry.id === job.attempt) : undefined;
    // The execution gets its id here, so that a repeated request to the runner is always the same one.
    const before = executionOf(tx, attempt?.id);
    const step = facts.compiled.steps.find((entry) => entry.step.id === attempt?.step)?.step;
    if (job.do === "publish" && attempt?.state === "failed" && attempt.publicationFile && before) {
      tx.table("generations").add({
        id: attempt.publicationFile,
        state: "publishing",
        run: facts.id,
        step: attempt.step,
        execution: before.id,
        at: clock.now(),
      });
    }
    const ofAgent = step?.type === "agent" &&
      job.do === "launch" && {
        agent: attempt?.modelPick?.choice?.agent ?? step.agent,
        launchVersion: job.launchVersion,
      };
    // The runner never knew it, so the same one may be asked for again. What it did know can't start twice: that needs a new one.
    if (job.do === "launch" && before && !before.facts && !before.stopReason)
      mark(tx, before.id, {
        logOver: false,
        end: undefined,
        ...(ofAgent && { ...ofAgent, login: undefined }),
      });
    else if (job.do === "launch" && attempt) {
      tx.table("executions").add({
        id: clock.newId() as ExecutionId,
        run: facts.id,
        step: attempt.step,
        attempt: attempt.id,
        epoch: attempt.epoch,
        generation: (before?.generation ?? 0) + 1,
        ...ofAgent,
        ...(before?.activity && { activity: before.activity }),
        position: 0,
        logOver: false,
        cleaned: false,
        begin: clock.now(),
      });
    }
    // What needs the whole log is due only once that is saved: `logEnded` adds it then.
    if (AFTER_LOG.includes(job.do) && before && !before.logOver) continue;
    const at = "at" in job ? job.at : undefined;
    tx.jobs.add({
      key: keyOf(job, attempt?.id ?? facts.id),
      run: facts.id,
      ...(at !== undefined && { notBefore: at }),
      job,
    });
  }
}

function keyOf(job: RunJob, about: string): string {
  const version = "launchVersion" in job ? job.launchVersion : undefined;
  if (job.do === "agent_command") return [job.do, about, job.command.id].join(":");
  if (job.do === "quota_pick") return [job.do, about, version, job.at].join(":");
  if (job.do === "agent_check_output") return [job.do, about, version, job.turn].join(":");
  return [job.do, about, "at" in job ? job.at : version].join(":");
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

/** The only way in which a run changes: the rules decide, this saves. `quiet`: nothing that a page shows is different. */
export function apply(
  tx: Tx,
  clock: Clock,
  run: RunId,
  event: RunEvent,
  quiet = false,
): Result<null> {
  const row = tx.table("runs").get(run);
  if (!row) return refuse("not_found", "There is no such run.");
  // Only time starts steps, so a run that waits in line stands still. Whoever gets the key is looked at again.
  if (event.is === "time" && row.queueState === "waiting") return ok(null);
  const context = given(clock);
  const attempt = event.is === "agent" && row.facts.attempts.find(({ id }) => id === event.attempt);
  const step =
    attempt && row.facts.compiled.steps.find(({ step }) => step.id === attempt.step)?.step;
  const nobodyToAsk =
    event.is === "agent" &&
    ((step && step.type === "agent" && step.on_work_limit === "fail") ||
      tx.table("users").find({}, { limit: 1 }).length === 0);
  const next = runRules.next(row.facts, event, { ...context, nobodyToAsk });
  if (!next.ok) return next;
  if (next.value.facts !== row.facts)
    save(tx, clock, row, next.value.facts, next.value.jobs, event, quiet);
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

const DEFAULT_LIMIT = 4;

function limitSetting(tx: ReadTx, name: "maxScripts" | "maxAgents"): number {
  const raw = (tx.table("settings").get("app")?.value as { [name]?: unknown } | undefined)?.[name];
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_LIMIT;
}
export const scriptLimit = (tx: ReadTx) => limitSetting(tx, "maxScripts");
/** So many steps may use one login at once. */
export const agentLimit = (tx: ReadTx) => limitSetting(tx, "maxAgents");
export const loginOf = (tx: ReadTx, agent: AgentName) =>
  tx
    .table("logins")
    .find({ agent })
    .find((row) => !row.main);

/** The login that steps of this CLI may use now. */
export function readyLogin(tx: ReadTx, agent: AgentName) {
  const login = loginOf(tx, agent);
  return login?.folder !== undefined && !login.expired
    ? { id: login.id, folder: login.folder }
    : undefined;
}

/** Steps that work with this CLI now. */
export const workingWith = (tx: ReadTx, agent: AgentName) =>
  tx
    .table("executions")
    .find({ agent, logOver: false })
    .filter((row) => placeOf(row) === "running");

/** Checkouts and source checks are no executions, so they never take a slot. */
function placeOf({
  logOver,
  slotAt,
  facts,
  waitReason,
  tools,
  toolWait,
}: Row<"executions">): "running" | "waiting" | undefined {
  if (logOver || facts?.state === "over" || facts?.state === "never_started") return undefined;
  if (facts || slotAt !== undefined) return "running";
  return toolWait || waitReason === undefined || tools?.some(({ waiting }) => waiting)
    ? undefined
    : "waiting";
}

/** The free slots, and who waits for one, the oldest first. Scripts have theirs, and so has the login of each CLI. */
function line(tx: ReadTx, agent: AgentName | undefined) {
  const open = tx
    .table("executions")
    .find({ logOver: false })
    .filter((row) => row.agent === agent);
  const limit = agent === undefined ? scriptLimit(tx) : readyLogin(tx, agent) ? agentLimit(tx) : 0;
  const waiting = open
    .filter((row) => placeOf(row) === "waiting")
    .sort((a, b) => (isOlder(a, b) ? -1 : 1));
  return {
    free:
      limit -
      open.filter((row) => placeOf(row) === "running").length -
      (agent === undefined ? 0 : learningSlots(tx, agent)),
    waiting,
  };
}

export const learningSlots = (tx: ReadTx, agent: AgentName) =>
  tx
    .table("learning_sessions")
    .find({ active: true })
    .filter((row) => row.selection?.agent === agent && row.started !== undefined).length;

const isOlder = (a: Row<"executions">, b: Row<"executions">) =>
  a.begin < b.begin || (a.begin === b.begin && a.id < b.id);

/** Whether a slot is left for this step after all older ones that wait. */
export function hasSlot(tx: ReadTx, row: Row<"executions">): boolean {
  const { free, waiting } = line(tx, row.agent);
  return waiting.filter((other) => isOlder(other, row)).length < free;
}

/** Gives the oldest waiting steps their launch job back, one for each free slot. */
export function startWaiting(tx: Tx) {
  const agents = new Set(
    tx
      .table("executions")
      .find({ logOver: false })
      .map((row) => row.agent),
  );
  const next = [...agents].flatMap((agent) => {
    const { free, waiting } = line(tx, agent);
    return waiting.slice(0, Math.max(0, free));
  });
  for (const row of next) {
    if (row.explanation) continue;
    const run = tx.table("runs").get(row.run);
    const attempt = run?.facts.attempts.find((entry) => entry.id === row.attempt);
    if (!attempt) continue;
    const job: RunJob = {
      do: "launch",
      attempt: attempt.id,
      ...(attempt.launchVersion !== undefined && { launchVersion: attempt.launchVersion }),
    };
    tx.jobs.add({ key: keyOf(job, attempt.id), run: row.run, job });
  }
}

export const executionOf = (tx: ReadTx, attempt: AttemptId | undefined) =>
  attempt ? tx.table("executions").find({ attempt }, { limit: 1 })[0] : undefined;

/** The newest execution of an attempt whose container may have worked: it has the files and the conversation. */
export const lastThatRan = (tx: ReadTx, attempt: AttemptId | undefined) =>
  attempt &&
  tx
    .table("executions")
    .find({ attempt })
    .find(({ facts }) => facts && facts.state !== "never_started");

export const unfinishedRuns = (tx: ReadTx) =>
  (["running", "queued", "waiting"] as const).flatMap((state) => tx.table("runs").find({ state }));
