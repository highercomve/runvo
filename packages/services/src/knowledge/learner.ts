import {
  type Caller,
  collectDueTimes,
  type ExecutionId,
  id,
  type LearningResult,
  type LearningSettings,
  type LogLine,
  type ModelChoiceStatus,
  nextScheduleTime,
  ok,
  type ProjectId,
  pickModel,
  quotaDelay,
  reached,
  refuse,
  usageForModel,
  utf8Length,
} from "@runvo/core";
import {
  type Clock,
  explainerHosts,
  type Ports,
  type ReadTx,
  type Row,
  type ShimEvent,
  type Tx,
} from "@runvo/ports";
import { modelListOf } from "../agents/modelLists";
import { explainerMask, UNREADABLE } from "../connections";
import type { Knowledge, Make } from "../interfaces";
import { projectOf } from "../projects";
import {
  agentLimit,
  learningSlots,
  loginOf,
  readyLogin,
  startWaiting,
  workingWith,
} from "../runs/change";
import { helperSpec, helperTurn, quiet, sendHelper } from "../runs/helper";
import { modelPickLimit } from "../runs/modelPick";
import { changed as areaChanged, pausedIn } from "../system";
import { allowed, denied } from ".";
import { LEARNING_PROMPT, learningInboxFull, readLearning, saveLearning } from "./learning-answer";
import { evidenceStillSafe, learningEvidence } from "./learning-evidence";

type Learner = Row<"learners">;
type Session = Row<"learning_sessions">;

type Task = {
  done(work?: (tx: Tx) => void): void;
  again(after: number, work?: (tx: Tx) => void): void;
};

type Actions = Pick<
  Knowledge,
  | "knowledge.learning"
  | "knowledge.learning_save"
  | "knowledge.learning_start"
  | "knowledge.learning_log"
>;

const defaults: LearningSettings = {
  on: false,
  time: "09:00",
  zone: "UTC",
  choice: { kind: "default" },
};

const WAIT = 1000;
const TEN_MINUTES = 600_000;
/** A log has up to 60 KB, and there is one a day. */
const LOGS_KEPT = 30;
const missing = () => refuse("not_found", "There is no such project.");
const badAnswer = "The learner gave an answer that could not be used.";
const full = "This project already has 20 suggestions waiting in the Inbox.";
const executionId = (clock: Clock) => id<"execution">().parse(clock.newId());

function cron(time: string) {
  const [hour, minute] = time.split(":").map(Number);
  return `${minute} ${hour} * * *`;
}

function nextTime({ time, zone }: LearningSettings, after: number) {
  return nextScheduleTime(cron(time), zone, after);
}

function plan(tx: Tx, project: ProjectId, at: number | undefined) {
  if (at !== undefined)
    tx.jobs.add({
      key: `learning_due:${project}:${at}`,
      notBefore: at,
      job: { do: "learning_due", project, at },
    });
}

function changed(tx: Tx, project: ProjectId, at: number) {
  tx.events.add({ at, about: { project }, is: "changed", data: { what: "knowledge" } });
}

function put(tx: Tx, row: Learner) {
  const table = tx.table("learners");
  const before = table.get(row.id);
  if (before) table.replace(before, row);
  else table.add(row);
}

function saveSession(tx: Tx, clock: Clock, before: Session, row: Session, through?: number) {
  tx.table("learning_sessions").replace(before, row);
  const learner = tx.table("learners").get(row.project);
  if (!row.active && before.started !== undefined) areaChanged(tx, clock.now(), "system");
  if (learner)
    put(tx, {
      ...learner,
      ...(learner.last?.id === row.id && { last: row.result }),
      ...(through !== undefined && { since: through }),
    });
  changed(tx, row.project, clock.now());
}

function end(
  tx: Tx,
  clock: Clock,
  before: Session,
  reason: string,
  state: "failed" | "skipped" = "failed",
) {
  saveSession(tx, clock, before, {
    ...before,
    input: undefined,
    result: { ...before.result, state, reason },
  });
}

export function stopLearning(
  tx: Tx,
  clock: Clock,
  reason: string,
  {
    project,
    pendingOnly,
    agent,
  }: { project?: ProjectId; pendingOnly?: boolean; agent?: string } = {},
) {
  for (const row of tx
    .table("learning_sessions")
    .find({ active: true, ...(project && { project }) })) {
    if (
      row.stop ||
      row.result.state !== "running" ||
      (pendingOnly && row.started !== undefined) ||
      (agent && row.selection?.agent !== agent)
    )
      continue;
    saveSession(tx, clock, row, {
      ...row,
      active: row.started !== undefined,
      input: undefined,
      stop: reason,
      result: { ...row.result, state: "failed", reason },
    });
    if (row.started !== undefined)
      tx.jobs.add({
        key: `stop_learning:${row.execution}`,
        job: { do: "stop_learning", execution: row.execution },
      });
  }
}

function sameDay(at: number, now: number, timeZone: string) {
  const format = new Intl.DateTimeFormat("en", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  return format.format(at) === format.format(now);
}

function defaultList(tx: ReadTx) {
  return tx
    .table("model_lists")
    .find()
    .filter((row) => !row.deleted)
    .sort((a, b) => a.id.localeCompare(b.id))[0];
}

function settingsFor(tx: ReadTx, { choice }: LearningSettings) {
  if (choice.kind === "agent") return { agent: choice.agent, model: choice.model };
  if (choice.kind === "list") return { levels: modelListOf(tx, choice.name)?.levels };
  const list = choice.kind === "default" ? defaultList(tx) : undefined;
  if (list) return { levels: list.levels };
  const name = choice.kind === "saved" ? choice.name : "learner";
  const saved = tx.table("saved_agents").get(name);
  const definition =
    saved && !saved.deleted && !saved.archived
      ? tx.table("saved_agent_versions").get(`${name}@${saved.version}`)?.definition
      : undefined;
  if (!definition) return choice.kind === "default" ? { fallback: true } : {};
  const levels =
    typeof definition.pick_from === "string"
      ? modelListOf(tx, definition.pick_from)?.levels
      : definition.pick_from;
  return {
    agent: definition.cli,
    model: definition.model,
    effort: definition.effort,
    instructions: definition.instructions,
    levels,
  };
}

function select(tx: ReadTx, ports: Ports, settings: LearningSettings) {
  const selected = settingsFor(tx, settings);
  const supported = (ports.agents?.list() ?? []).filter(explainerHosts);
  const instructions = selected.instructions;
  if (selected.levels) {
    const status = new Map<string, ModelChoiceStatus>(
      supported.map((agent) => {
        const login = loginOf(tx, agent);
        return [
          agent,
          {
            name: agent,
            unavailable: !readyLogin(tx, agent) ? "sign in first" : undefined,
            models: login?.models,
            windows: login?.usageFailedAt === undefined ? login?.usage?.windows : undefined,
          },
        ];
      }),
    );
    const picked = pickModel(selected.levels, status, ports.clock.now(), modelPickLimit(tx));
    return {
      selection: picked.choice && { ...picked.choice, instructions },
      retryAt: picked.retryAt,
    };
  }
  const agent =
    selected.agent ??
    (selected.fallback ? supported.find((name) => readyLogin(tx, name)) : undefined);
  if (!agent || !supported.includes(agent) || !readyLogin(tx, agent)) return {};
  return { selection: { agent, model: selected.model, effort: selected.effort, instructions } };
}

function audit(
  tx: Tx,
  clock: Clock,
  who: Caller,
  action: "knowledge.learning_save" | "knowledge.learning_start",
  project: ProjectId,
  value?: string,
) {
  tx.table("audit").add({
    id: clock.newId(),
    at: clock.now(),
    by: who.actor,
    entry: who.entry,
    ...(who.key && { key: who.key.name }),
    action,
    about: value ? `${project} · ${value}` : project,
    allowed: true,
  });
}

function blocked(tx: ReadTx, all: Parameters<Make<Knowledge>>[1], project: ProjectId, at: number) {
  if (!projectOf(tx, project)) return "The project was deleted.";
  if (all().system.standby()) return "Runvo is in standby.";
  if (all().system.locked() !== undefined) return "Runvo is locked.";
  if (pausedIn(tx, project, at)) return "Runvo is paused.";
}

function enqueue(tx: Tx, ports: Ports, learner: Learner, reason?: string) {
  const { clock } = ports;
  const now = clock.now();
  if (
    tx.table("learning_sessions").find({ project: learner.id, active: true }, { limit: 1 }).length
  )
    return false;
  if (learner.lastStart !== undefined && sameDay(learner.lastStart, now, learner.settings.zone))
    return false;
  const skip = reason ?? (learningInboxFull(tx, learner.id) ? full : undefined);
  const result: LearningResult = {
    at: now,
    state: skip ? "skipped" : "running",
    runs: 0,
    suggestions: [],
    ...(skip && { reason: skip }),
  };
  if (!skip) {
    const sessions = tx.table("learning_sessions");
    const ended = sessions.find({ project: learner.id }).sort((a, b) => b.at - a.at);
    for (const old of ended.slice(LOGS_KEPT - 1))
      if (old.log.length)
        sessions.replace(old, {
          ...old,
          log: [],
          note: `Only the last ${LOGS_KEPT} logs are kept.`,
        });
    const id = executionId(clock);
    result.id = id;
    tx.table("learning_sessions").add({
      id,
      project: learner.id,
      at: now,
      settings: learner.settings,
      result,
      active: true,
      execution: id,
      log: [],
    });
    tx.jobs.add({ key: `learn:${id}`, notBefore: now, job: { do: "learn", session: id } });
  }
  put(tx, { ...learner, last: result });
  changed(tx, learner.id, now);
  return !skip;
}

function lastRunAfterSkip(tx: ReadTx, row: Learner | undefined) {
  if (row?.last?.state !== "skipped" || row.lastStart === undefined) return;
  const sessions = tx.table("learning_sessions");
  const at = row.lastStart;
  // Older rows only recorded the launch time on the learner.
  const session = row.lastRunId
    ? sessions.get(row.lastRunId)
    : sessions
        .find({ project: row.id })
        .filter((session) => session.at <= at)
        .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))[0];
  return session && { ...session.result, at };
}

export const learnerActions: Make<Actions> = (ports, all) => {
  const { store, clock } = ports;
  return {
    async "knowledge.learning"(who, { project }) {
      return store.read((tx) => {
        if (!allowed(tx, who, "knowledge.learning")) return denied();
        if (!projectOf(tx, project)) return missing();
        const row = tx.table("learners").get(project);
        const last =
          row?.last?.state === "done" && row.lastRunId === undefined && row.lastStart !== undefined
            ? { ...row.last, at: row.lastStart }
            : row?.last;
        const lastRun = lastRunAfterSkip(tx, row);
        const visible = (result: typeof last) =>
          result && who.entry === "main_agent"
            ? { ...result, suggestions: [], reason: undefined }
            : result;
        return ok({
          settings: row?.settings ?? defaults,
          defaultList: defaultList(tx)?.id,
          nextAt: row?.nextAt,
          last: visible(last),
          lastRunAt: row?.lastStart,
          lastRun: visible(lastRun),
        });
      });
    },
    async "knowledge.learning_save"(who, { project, settings }) {
      return store.change((tx) => {
        if (!allowed(tx, who, "knowledge.learning_save")) return denied();
        if (!projectOf(tx, project)) return missing();
        const now = clock.now();
        const next = nextTime(settings, now);
        if (!next.ok || next.value === undefined)
          return refuse("invalid", "Choose a valid time and time zone.");
        const current = tx.table("learners").get(project);
        const selection = settingsFor(tx, settings);
        if (
          settings.on &&
          !selection.fallback &&
          !selection.levels?.some((level) => level.some(({ agent }) => explainerHosts(agent))) &&
          !explainerHosts(selection.agent)
        )
          return refuse(
            "invalid",
            "Choose a saved agent, model list, or model that uses Claude or Codex.",
          );
        const nextAt = settings.on
          ? current?.settings.on &&
            current.settings.time === settings.time &&
            current.settings.zone === settings.zone
            ? (current.nextAt ?? next.value)
            : next.value
          : undefined;
        put(tx, { ...current, id: project, settings, nextAt });
        plan(tx, project, nextAt);
        if (!settings.on) stopLearning(tx, clock, "Learning was switched off.", { project });
        if (who.key || settings.on !== (current?.settings.on ?? false))
          audit(
            tx,
            clock,
            who,
            "knowledge.learning_save",
            project,
            settings.on ? "Switched on" : "Switched off",
          );
        changed(tx, project, now);
        return ok(null);
      });
    },
    async "knowledge.learning_start"(who, { project }) {
      return store.change((tx) => {
        if (!allowed(tx, who, "knowledge.learning_start")) return denied();
        if (!projectOf(tx, project)) return missing();
        const row = tx.table("learners").get(project);
        if (!row?.settings.on) return refuse("invalid", "Switch on learning first.");
        if (tx.table("learning_sessions").find({ project, active: true }, { limit: 1 }).length)
          return refuse("unavailable", "Learning is already in progress.");
        if (row.lastStart !== undefined && sameDay(row.lastStart, clock.now(), row.settings.zone))
          return refuse("unavailable", "Learning already ran today.");
        if (enqueue(tx, ports, row, blocked(tx, all, project, clock.now())))
          audit(tx, clock, who, "knowledge.learning_start", project);
        return ok(null);
      });
    },
    async "knowledge.learning_log"(who, { project, execution }) {
      return store.read((tx) => {
        if (!allowed(tx, who, "knowledge.learning_log")) return denied();
        const row = tx.table("learning_sessions").get(execution);
        if (row?.project !== project || !projectOf(tx, project))
          return refuse("not_found", "There is no such learning session.");
        const zone = tx.table("learners").get(project)?.settings.zone ?? row.settings.zone;
        if (who.entry === "main_agent") {
          return ok({
            result: { ...row.result, suggestions: [], reason: undefined },
            zone,
            log: [],
            note: "Open Knowledge to review the learning log and its unapproved suggestions.",
          });
        }
        return ok({
          result: row.result,
          zone,
          log: row.log.concat(row.currentLog ?? []),
          note: row.note,
        });
      });
    },
  };
};

export function resumeLearningSchedules(tx: Tx, now: number) {
  for (const row of tx.table("learners").find()) {
    if (!row.settings.on) continue;
    const next = nextTime(row.settings, now);
    const nextAt = next.ok ? next.value : undefined;
    put(tx, { ...row, nextAt });
    plan(tx, row.id, nextAt);
    changed(tx, row.id, now);
  }
}

export function learningDue(
  ports: Ports,
  all: Parameters<Make<Knowledge>>[1],
  project: ProjectId,
  at: number,
  task: Task,
  ready: boolean,
) {
  const now = ports.clock.now();
  if (!ready && !ports.store.read((tx) => blocked(tx, all, project, now))) return task.again(WAIT);
  task.done((tx) => {
    const row = tx.table("learners").get(project);
    if (!row?.settings.on || row.nextAt !== at || !projectOf(tx, project)) return;
    const next = nextTime(row.settings, now);
    const nextAt = next.ok ? next.value : undefined;
    const learner = { ...row, nextAt };
    put(tx, learner);
    plan(tx, project, nextAt);
    const due = collectDueTimes(cron(row.settings.time), row.settings.zone, at, now);
    enqueue(
      tx,
      ports,
      learner,
      blocked(tx, all, project, now) ??
        (due.times.every((time) => pausedIn(tx, project, time))
          ? "Runvo was paused at the scheduled time."
          : undefined),
    );
    changed(tx, project, now);
  });
}

export function makeLearningWork(ports: Ports, all: Parameters<Make<Knowledge>>[1]) {
  const { clock, store, backend, vault } = ports;
  return async (session: ExecutionId, task: Task, ready: () => boolean) => {
    const get = () => store.read((tx) => tx.table("learning_sessions").get(session));
    const row = get();
    if (!row?.active) return task.done();
    const now = clock.now();
    const { execution, started, input, selection } = row;
    const update = (work: (tx: Tx, current: Session) => void) => (tx: Tx) => {
      const current = tx.table("learning_sessions").get(session);
      if (current?.active && current.execution === execution) work(tx, current);
    };

    const revise = (fields: Partial<Session>) =>
      update((tx, current) => {
        if (!current.stop) saveSession(tx, clock, current, { ...current, ...fields });
      });

    const fail = (reason: string, state?: "failed" | "skipped") =>
      task.again(
        0,
        update((tx, current) => {
          if (current.result.state === "running" && !current.stop)
            end(tx, clock, current, reason, state);
        }),
      );
    if (row.result.state !== "running" || (row.retryAt !== undefined && started !== undefined)) {
      let log = row.log.concat(row.currentLog ?? []);
      let note = row.note;
      if (started !== undefined) {
        await backend.stop(execution, "learning ended");
        const facts = await backend.inspect(execution);
        if (!quiet(facts)) return task.again(WAIT);
        if (facts && !facts.cleaned && facts.state !== "never_started") {
          const hide = store.read((tx) => explainerMask(tx, vault));
          if (facts.log === "lost") note = "Some container log lines may be missing.";
          let size = log.reduce((sum, line) => sum + utf8Length(line.text) + 1, 0);
          log = [...log];
          try {
            for await (const line of backend.read_log(execution, 0)) {
              const text = hide(line.text);
              if (text === UNREADABLE) {
                note = "Some log lines could not be kept safely.";
                continue;
              }
              size += utf8Length(text) + 1;
              if (size > 60_000 || log.length >= 1000) {
                note = "The log reached its size limit.";
                break;
              }
              log.push({ ...line, position: log.length, text });
            }
          } catch {
            note = "The log could not be read in full.";
          }
        }
        await backend.cleanup(
          execution,
          row.result.state === "done" ? "saved" : "dropped",
          "nothing",
        );
      }
      const cleaned = update((tx, current) => {
        const retrying =
          current.result.state === "running" && current.retryAt !== undefined && !current.stop;
        saveSession(tx, clock, current, {
          ...current,
          log,
          currentLog: undefined,
          note,
          active: retrying,
          started: undefined,
          ...(retrying && { execution: executionId(clock) }),
        });
        startWaiting(tx);
      });
      return row.retryAt !== undefined && row.result.state === "running"
        ? task.again(Math.max(0, row.retryAt - now), cleaned)
        : task.done(cleaned);
    }
    const cannotLaunch = () => store.read((tx) => blocked(tx, all, row.project, clock.now()));
    const active = () =>
      ready() &&
      all().system.locked() === undefined &&
      !all().system.standby() &&
      get()?.result.state === "running";
    const wanted = () => active() && !cannotLaunch();
    if (started === undefined) {
      const reason = cannotLaunch();
      if (reason) return fail(reason, "skipped");
      if (!ready()) return task.again(WAIT);
      if (row.retryAt !== undefined && now < row.retryAt) return task.again(row.retryAt - now);
      if ((await backend.usage()).disk) return fail("The disk is nearly full.", "skipped");
      if (!wanted()) return task.again(WAIT);
      if (store.read((tx) => learningInboxFull(tx, row.project))) return fail(full, "skipped");
      if (!input) {
        const since = store.read(
          (tx) => tx.table("learners").get(row.project)?.since ?? Number.NEGATIVE_INFINITY,
        );
        const collected = await learningEvidence(ports, row.project, since, wanted);
        if (!collected) return task.again(WAIT);
        if (!collected.runs.length)
          return fail("There are no new trusted runs or reviews to read.", "skipped");
        return task.again(
          0,
          revise({ input: collected, result: { ...row.result, runs: collected.runs.length } }),
        );
      }
      const selected = selection
        ? { selection }
        : store.read((tx) => select(tx, ports, row.settings));
      if (!selected.selection) {
        const { retryAt } = selected;
        if (retryAt && !row.retried)
          return task.again(
            Math.max(0, retryAt - now),
            revise({
              retryAt,
              retried: true,
              result: { ...row.result, reason: "Waiting for the login's usage limit to reset." },
            }),
          );
        return fail("No signed-in Claude or Codex model is available for learning.", "skipped");
      }
      const choice = selected.selection;
      const reserve = store.change((tx) => {
        const current = tx.table("learning_sessions").get(session);
        const learner = tx.table("learners").get(row.project);
        if (
          !learner?.settings.on ||
          !current ||
          current.stop ||
          current.started !== undefined ||
          blocked(tx, all, row.project, clock.now())
        )
          return;
        const login = readyLogin(tx, choice.agent);
        if (!login || learningSlots(tx, choice.agent) > 0) return;
        const working = workingWith(tx, choice.agent);
        if (
          working.length >= agentLimit(tx) ||
          working.some((row) => row.login?.folder === login.folder)
        )
          return;
        const at = clock.now();
        put(tx, { ...learner, lastStart: at, lastRunId: current.id });
        saveSession(tx, clock, current, {
          ...current,
          started: at,
          retryAt: undefined,
          selection: choice,
          result: { ...current.result, at, reason: undefined },
        });
        return { login, at, lastStart: learner.lastStart, lastRunId: learner.lastRunId };
      });
      if (!reserve)
        return now - (row.retryAt ?? row.at) >= TEN_MINUTES
          ? fail("A login slot did not become available.")
          : task.again(WAIT);
      const release = (reason?: string) =>
        update((tx, current) => {
          if (current.started !== reserve.at) return;
          const learner = tx.table("learners").get(row.project);
          if (learner?.lastStart === reserve.at)
            put(tx, { ...learner, lastStart: reserve.lastStart, lastRunId: reserve.lastRunId });
          if (current.stop) return;
          saveSession(tx, clock, current, {
            ...current,
            started: undefined,
            retryAt: row.retryAt,
            result: reason ? { ...row.result, state: "failed", reason } : row.result,
            ...(reason && { input: undefined }),
          });
          startWaiting(tx);
        });
      if (!wanted())
        return task.again(0, release("Learning was interrupted before it could start."));
      reached("server.launch_saved");
      const launched = await backend.launch(
        helperSpec(
          "learner",
          execution,
          { agent: choice.agent, model: choice.model, effort: choice.effort },
          reserve.login,
          "none",
        ),
      );
      reached("server.launch_sent");
      if (launched.admitted) return task.again(WAIT);
      if (
        launched.why === "blocked" &&
        launched.again &&
        now - (row.retryAt ?? row.at) < TEN_MINUTES
      )
        return task.again(WAIT, release());
      return task.again(
        0,
        release(
          launched.why === "disk_full"
            ? "The disk is nearly full."
            : launched.why === "locked"
              ? "Runvo is locked."
              : launched.why === "login_changed"
                ? "The login changed before learning could start."
                : launched.why === "blocked" && launched.again
                  ? "A login slot did not become available."
                  : "The learner could not start.",
        ),
      );
    }
    if (all().system.locked() !== undefined) return fail("Runvo is locked.");
    if (all().system.standby()) return fail("Runvo is in standby.");
    if (!ready()) return task.again(WAIT);
    const facts = await backend.inspect(execution);
    if (!input || !facts || facts.cleaned || (facts.state === "never_started" && facts.final))
      return fail("Learning was interrupted before it finished.");
    const deadline = started + TEN_MINUTES;
    const hide = store.read((tx) => explainerMask(tx, vault));
    const currentLog: LogLine[] = [];
    let size = row.log.reduce((sum, line) => sum + utf8Length(line.text) + 1, 0);
    let note = row.note;
    const observe = (event: ShimEvent) => {
      const raw =
        event.is === "activity"
          ? event.activity.title
          : event.is === "ready"
            ? "Agent ready."
            : event.is === "turn_began"
              ? "Reading the evidence."
              : event.is === "turn_ended"
                ? "The turn ended."
                : undefined;
      if (!raw) return;
      const text = hide(raw);
      if (text === UNREADABLE) {
        note = "Some log lines could not be kept safely.";
        return;
      }
      size += utf8Length(text) + 1;
      if (size > 30_000 || currentLog.length >= 500) {
        note = "The activity log reached its size limit.";
        return;
      }
      currentLog.push({
        at: event.at,
        text,
        stream: "out",
        position: row.log.length + currentLog.length,
      });
    };
    const {
      ready: shimReady,
      cursor,
      turns,
      ended,
      interrupted,
    } = facts.state === "running" || facts.state === "over"
      ? await helperTurn(backend, execution, deadline, observe)
      : {
          ready: false,
          cursor: 0,
          turns: new Map<number, string>(),
          ended: undefined,
          interrupted: false,
        };
    const logUpdate =
      currentLog.length >= (row.currentLog?.length ?? 0) ? { currentLog, note } : {};
    if (ended) {
      const prior = row.result.used;
      const used = ended.used && {
        calls: (prior?.calls ?? 0) + ended.used.calls,
        milliseconds: (prior?.milliseconds ?? 0) + ended.used.milliseconds,
      };
      const result = { ...row.result, ...(used && { used }) };
      if (ended.how === "quota" && !row.retried) {
        const resets =
          selection && ended.until === undefined
            ? store.read((tx) => {
                const login = loginOf(tx, selection.agent);
                if (login?.usageFailedAt !== undefined) return [];
                return usageForModel(
                  login?.usage?.windows ?? [],
                  selection.model ?? "",
                  ended.at,
                ).flatMap(({ used, resetsAt }) =>
                  used >= 100 && resetsAt !== undefined ? [resetsAt] : [],
                );
              })
            : [];
        const reset =
          ended.until ?? (resets.length ? Math.max(...resets) : ended.at + quotaDelay(0));
        return task.again(
          0,
          revise({
            ...logUpdate,
            retryAt: Math.max(now, reset),
            retried: true,
            result: { ...result, reason: "Waiting for the login's usage limit to reset." },
          }),
        );
      }
      const reasons = {
        quota: "The login reached its usage limit.",
        timeout: "Learning ran out of time.",
        sign_in: "Sign in again before learning.",
        work_limit: "The learner reached its work limit.",
        error: badAnswer,
      };
      return task.again(
        0,
        update((tx, current) => {
          if (current.stop || current.result.state !== "running") return;
          const hide = explainerMask(tx, vault);
          const answer =
            ended.how === "normal" && !ended.cutOff && !ended.promptRefused
              ? readLearning(ended.text ?? "", input, hide)
              : undefined;
          const finished = { ...current, ...logUpdate, input: undefined };
          if (!answer) {
            const reason = ended.how === "normal" ? badAnswer : reasons[ended.how];
            return saveSession(tx, clock, current, {
              ...finished,
              result: { ...result, state: "failed", reason },
            });
          }
          if (learningInboxFull(tx, row.project))
            return saveSession(tx, clock, current, {
              ...finished,
              result: { ...result, state: "skipped", reason: full },
            });
          const suggestions = saveLearning(tx, clock, current, input, answer);
          saveSession(
            tx,
            clock,
            current,
            { ...finished, result: { ...result, state: "done", reason: undefined, suggestions } },
            input.through,
          );
        }),
      );
    }
    if (clock.now() >= deadline) return fail("Learning ran out of time.");
    if (interrupted) return task.again(WAIT);
    if (facts.state === "over")
      return fail(
        facts.ending?.known && facts.ending.reason === "disk"
          ? "The learner reached its disk limit."
          : "The learner ended before it gave an answer.",
      );
    const command = `${execution}/1`;
    if (shimReady && ![...turns.values()].includes(command) && active()) {
      if (!evidenceStillSafe(input.text, hide))
        return fail("Learning evidence could no longer be shared safely.");
      const guidance = selection?.instructions && hide(selection.instructions);
      const text = `${LEARNING_PROMPT}${guidance && guidance !== UNREADABLE ? `\nOwner guidance: ${guidance.slice(0, 4000)}` : ""}\nEvidence (JSON lines, newest first):\n${input.text}`;
      await sendHelper(backend, execution, cursor, command, text, active);
    }
    return task.again(
      WAIT,
      currentLog.length > (row.currentLog?.length ?? 0) ? revise(logUpdate) : undefined,
    );
  };
}
