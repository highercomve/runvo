import {
  type Activity,
  accessRules,
  type ModelPick,
  modelChoiceKey,
  notificationRules,
  ok,
  id as parseId,
  type RunId,
  reached,
  refuse,
  runRules,
} from "@runvo/core";
import { given } from "@runvo/ports";
import { activityId } from "../agents/line";
import { modelOffered } from "../agents/steps";
import { explainerMask, maskRunText } from "../connections";
import { lighten } from "../held";
import { ignoreRestartedRun, openInInbox } from "../inbox/ignored";
import type { Make, Runs } from "../interfaces";
import { allowed as canManageKnowledge } from "../knowledge";
import { telegramChange } from "../notifications/telegram/decisions";
import { allowsPipeline, ownerOf } from "../people";
import { unfinished } from "../projects";
import { queueKeyOf } from "../queue";
import {
  byOwner,
  matchesWaitingStart,
  matchingStart,
  startKeyOf,
  startRun,
} from "../starts/request";
import { changed } from "../system";
import { STANDBY_REFUSAL } from "../system/backup";
import { scheduleOf } from "../triggers";
import { canReadOutside, eventLifetime, outsideHold } from "../triggers/text-review";
import { addJobs, apply, lastThatRan, readyLogin, unfinishedRuns } from "./change";
import { runEnding, saveRun } from "./ending";
import { acceptExplanation, pressExplanation, stopExplanation } from "./explainer";
import { stepGiven } from "./given";
import { pickAfterQuota, refreshQuotaChoice } from "./modelPick";
import { readRunPage } from "./page";
import { advanceQueue, arriveQueue, queueAgain } from "./queue";
import { previewOf, runLineFor, runView } from "./view";
import { makeWork } from "./work";

const PAGE = 50;
const LINES = 1000;
const ACTIVITIES = 100;

export const makeRuns: Make<Runs> = (ports, all) => {
  const { store, logs, clock } = ports;
  const missing = () => refuse("not_found", "There is no such run.");

  return {
    ...makeWork(ports, all),
    workspace(who, runId, attemptId) {
      const run = parseId<"run">().safeParse(runId);
      const attempt = parseId<"attempt">().safeParse(attemptId);
      if (!run.success || !attempt.success || who.key || all().system.locked()) return missing();
      return store.read((tx) => {
        const row = tx.table("runs").get(run.data);
        const owner = ownerOf(tx)?.id;
        if (
          !row ||
          !owner ||
          accessRules.can(who, "run.files", { owner, project: row.project }) !== "yes"
        )
          return missing();
        const old = row.facts.attempts.find(({ id }) => id === attempt.data);
        const step = row.facts.compiled.steps.find(({ step }) => step.id === old?.step)?.step;
        if (
          !old ||
          old.state !== "replaced" ||
          !old.quiet ||
          old.filesReleased ||
          (old.resumeUntil ?? 0) <= clock.now() ||
          step?.type !== "agent" ||
          step.workspace === "none" ||
          step.workspace === "read_only" ||
          !row.facts.attempts.some(({ quotaFrom }) => quotaFrom === old.id)
        )
          return missing();
        const execution = lastThatRan(tx, old.id);
        if (!execution || execution.filesGone || execution.facts?.filesUnsafe) return missing();
        return ok(ports.backend.read_workspace(execution.id));
      });
    },
    apply: (tx, run, event) => apply(tx, clock, run, event),
    repeatOutside(tx, row, { button = "restart_step", step, basis }, by) {
      if (
        row.trust !== "untrusted" ||
        row.facts.basis !== basis ||
        row.facts.spaceReleasedAt !== undefined ||
        !runRules.buttons(row.facts).some((item) => item.name === button && item.step === step)
      )
        return refuse("changed_meanwhile", "The run changed. Request a restart again.");
      const result = apply(tx, clock, row.id, { is: "tap", button, by, basis, step });
      if (result.ok) queueAgain(tx, clock, row);
      return result;
    },
    create(
      tx,
      { pipeline, inputs, by, startKey },
      compiled,
      trust,
      approvedAgentLogins,
      approvedHosts,
    ) {
      const id = clock.newId() as RunId;
      const first = tx.claim(startKey, id);
      if (first !== id) return first;
      const project = tx.table("pipelines").get(pipeline)?.project;
      const start = tx.table("start_requests").get(startKey);
      const version = start?.version;
      if (!project || version === undefined)
        throw new Error("a run needs its pipeline and its start request");
      const { facts, jobs } = runRules.begin(id, compiled, inputs, given(clock));
      const begin = clock.now();
      const key = queueKeyOf(pipeline, compiled, inputs);
      const scheduleId = scheduleOf(by);
      const scheduleTrigger =
        scheduleId !== undefined ? tx.table("triggers").get(scheduleId) : undefined;
      const scheduleOverlap = scheduleTrigger?.settings.overlap;
      const useScheduleQueue =
        !(key.ok && key.value !== undefined && compiled.pipeline.concurrency) &&
        scheduleId !== undefined &&
        (scheduleOverlap === "skip" || scheduleOverlap === "queue");
      const queueKey = useScheduleQueue ? `schedule:${scheduleId}` : key.ok ? key.value : undefined;
      const queueMode = useScheduleQueue
        ? ("queue" as const)
        : compiled.pipeline.concurrency?.on_conflict;
      let queueState: "holder" | "waiting" | undefined;
      let queueSeq: number | undefined;
      let hold = true;
      if (queueKey !== undefined && queueMode) {
        const arrived = arriveQueue(tx, clock, queueKey, queueMode, id, (previous) => {
          apply(tx, clock, previous.id, {
            is: "tap",
            button: "stop_run",
            by: { service: "app", id: "concurrency" },
            basis: previous.facts.basis,
          });
        });
        hold = arrived.hold;
        queueState = hold ? "holder" : "waiting";
        queueSeq = arrived.seq;
      }
      const row = {
        id,
        project,
        pipeline,
        version,
        startKey,
        by,
        ...(scheduleId !== undefined && { scheduleId }),
        trust,
        ...(start?.followDepth !== undefined && { followDepth: start.followDepth }),
        ...(trust === "run_as_trusted" && { approvedAgentLogins, approvedHosts }),
        ...(queueKey !== undefined && { queueKey }),
        ...(queueState && { queueState }),
        ...(queueSeq !== undefined && { queueSeq }),
        endedStates: start?.endedStates,
        facts,
        state: hold ? facts.state : ("queued" as const),
        begin,
      };
      saveRun(tx, clock, undefined, row);
      const restartOf =
        start?.restartOf ??
        (start?.outsideAgain && !start.outsideAgain.step && !start.outsideAgain.button
          ? start.outsideAgain.run
          : undefined);
      if (restartOf) ignoreRestartedRun(tx, clock, restartOf, id);
      if (start?.idea && tx.table("knowledge_items").get(start.idea)?.kind === "idea")
        tx.table("idea_runs").add({ id, run_id: id, item_id: start.idea });
      tx.events.add({ at: begin, about: { run: id, project }, is: "run", data: null, by });
      if (hold) addJobs(tx, clock, facts, jobs);
      // The holder that this run cancelled may have been quiet at once.
      else advanceQueue(tx, clock, queueKey);
      return id;
    },
    stopAll(tx, by = { service: "app", id: "stop_everything" }) {
      for (const row of tx.table("executions").find({ logOver: false }))
        if (row.explanation) stopExplanation(tx, clock, row);
      for (const row of unfinishedRuns(tx)) {
        apply(tx, clock, row.id, {
          is: "tap",
          button: "stop_run",
          by,
          stopSource: "Stop everything",
          basis: row.facts.basis,
        });
      }
    },

    async "run.list"(who, { project, pipeline, state, next }) {
      return ok(
        store.read((tx) => {
          const chosen =
            !project && who.key && who.key.projects !== "all" ? who.key.projects : [project];
          const rows = chosen
            .flatMap((one) => {
              const selected = pipeline
                ? [pipeline].filter((id) => allowsPipeline(who, id))
                : (who.key?.pipelines ?? [undefined]);
              return selected.flatMap((id) =>
                tx
                  .table("runs")
                  .find(
                    { project: one, pipeline: id, state },
                    { limit: PAGE + 1, ...(next && { next }) },
                  ),
              );
            })
            .sort((a, b) => (a.id < b.id ? 1 : -1));
          const holders = new Map<string, { id: RunId; name: string }>();
          const items = rows
            .slice(0, PAGE)
            .map((row) => runLineFor(who, tx, row, ports.vault, holders));
          const last = rows.length > PAGE ? items.at(-1)?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },
    async "run.get"(who, { id }) {
      return store.read((tx) => {
        const row = tx.table("runs").get(id);
        if (!row) return missing();
        if (row.trust === "untrusted" && !canReadOutside(who)) return missing();
        const link =
          canManageKnowledge(tx, who, "knowledge.ideas") && tx.table("idea_runs").get(id);
        const entry = link ? tx.table("knowledge_items").get(link.item_id) : undefined;
        return ok({
          ...runView(tx, row, ports, who),
          ...(entry?.kind === "idea" && { idea: { id: entry.id, project: entry.project_id } }),
        });
      });
    },
    async "run.inspect"(_who, { id }) {
      return store.read((tx) => {
        const row = tx.table("runs").get(id);
        if (!row) return missing();
        const open = tx
          .table("asks")
          .find({ run: id, state: "open" })
          .filter(
            (ask) =>
              openInInbox(tx, ask) && notificationRules.waits(ask.state, ask.until, clock.now()),
          );
        const needsOwner = open.length > 0;
        if (row.trust !== "trusted") {
          const { project, pipeline, state, begin, end, trust } = row;
          const { name } = row.facts.compiled.pipeline;
          const steps = row.facts.attempts.map(({ step, state }) => ({ name: step, state }));
          return ok({
            run: {
              id,
              project,
              pipeline,
              state,
              begin,
              end,
              trust,
              name,
              steps,
              ending: runEnding(row),
              basis: String(row.facts.basis),
            },
            questions: [],
            needsOwner,
            hidden: true,
          });
        }
        const mask = maskRunText(tx, ports.vault, id);
        const questions = open.map(({ id, step, kind, title, text, choices, until }) => ({
          id,
          step,
          kind,
          title: mask(title),
          text: mask(text),
          choices: choices?.map(mask),
          until,
        }));
        const {
          waitingFor: _holder,
          startedRuns: _runs,
          follows: _follows,
          ...view
        } = runView(tx, row, ports);
        return ok({ run: view, questions, needsOwner });
      });
    },
    "run.page": (_who, input) => readRunPage(ports, input),
    async "run.press"(
      who,
      {
        id,
        button,
        step,
        basis,
        sendAgain,
        failedAttempt,
        explanation,
        repair,
        nextModel,
        stopReason,
        confirmWaiting,
      },
      request,
    ) {
      if (
        button === "next_model" &&
        nextModel &&
        !who.key &&
        "user" in who.actor &&
        (who.entry === "app" || who.entry === "public_app")
      ) {
        const user = who.actor.user;
        const wanted = () =>
          store.read((tx) => {
            const row = tx.table("runs").get(id);
            const attempt = row?.facts.attempts.findLast((entry) => entry.step === step);
            if (
              !row ||
              !attempt ||
              basis !== String(row.facts.basis) ||
              ownerOf(tx)?.id !== user ||
              !runRules
                .buttons(row.facts)
                .some(
                  (item) =>
                    item.name === "next_model" &&
                    item.step === step &&
                    item.models?.some(
                      (model) => modelChoiceKey(model) === modelChoiceKey(nextModel),
                    ),
                )
            )
              return;
            return { row, attempt };
          });
        const current = wanted();
        if (current && !all().system.locked() && !all().system.standby())
          await refreshQuotaChoice(
            ports,
            current.row,
            current.attempt,
            () => !!wanted() && !all().system.locked() && !all().system.standby(),
          );
      }
      const pressed = telegramChange(store, clock, who, request, "run.press", id, (tx) => {
        const row = tx.table("runs").get(id);
        if (!row) return missing();
        if (who.key?.may === "use_everything" && basis !== String(row.facts.basis))
          return refuse(
            "changed_meanwhile",
            `The run changed to basis ${row.facts.basis}. Read it again before pressing the button.`,
          );
        if (
          who.entry === "telegram" &&
          button === "stop_run" &&
          (!unfinished(row.state) || basis !== String(row.facts.basis))
        )
          return refuse(
            "changed_meanwhile",
            "The run changed. Check it again before choosing an action.",
          );
        if (
          row.facts.spaceReleasedAt !== undefined &&
          (button.startsWith("restart_") || button.startsWith("resume_"))
        )
          return refuse(
            "not_allowed",
            "This run's saved files were released to free up space. You can start the pipeline as a new run.",
          );
        if (button === "accept_explanation") {
          if (
            who.key ||
            !("user" in who.actor) ||
            ownerOf(tx)?.id !== who.actor.user ||
            (who.entry !== "app" && who.entry !== "public_app")
          )
            return refuse("not_allowed", "Only the owner can accept an explanation.");
          const answer = acceptExplanation(tx, ports, row, step, explanation);
          return answer.ok ? ok(runView(tx, row, ports, who)) : answer;
        }
        if (button === "explain_failure" || button === "stop_explanation") {
          if (button === "explain_failure" && all().system.standby())
            return refuse("paused", STANDBY_REFUSAL);
          const answer = pressExplanation(
            tx,
            ports,
            row,
            who,
            step,
            failedAttempt,
            button === "stop_explanation",
            explanation,
          );
          return answer.ok ? ok(runView(tx, row, ports, who)) : answer;
        }
        if (button !== "stop_run" && button !== "stop_step" && all().system.standby())
          return refuse("paused", STANDBY_REFUSAL);
        if (
          who.key &&
          button !== "stop_run" &&
          button !== "stop_step" &&
          all().system.pausedAt(row.project, clock.now())
        )
          return refuse("paused", "Runvo is paused.");
        let nextPick: ModelPick | undefined;
        if (button === "next_model") {
          if (
            who.key ||
            !("user" in who.actor) ||
            ownerOf(tx)?.id !== who.actor.user ||
            (who.entry !== "app" && who.entry !== "public_app")
          )
            return refuse("not_allowed", "Only a person in the app can do this.");
          const locked = all().system.locked();
          if (locked) return refuse("locked", `The app is locked: ${locked}`);
          const attempt = row.facts.attempts.findLast((entry) => entry.step === step);
          if (!nextModel || !attempt) return refuse("invalid", "Choose another model.");
          const {
            choices: _,
            nextReset: _reset,
            ...pick
          } = pickAfterQuota(tx, row, attempt, ports.agents, clock.now(), nextModel);
          nextPick = pick;
        }
        if (button === "fix_failure") {
          if (
            !("user" in who.actor) ||
            ownerOf(tx)?.id !== who.actor.user ||
            (who.key?.may !== "use_everything" &&
              (who.key || (who.entry !== "app" && who.entry !== "public_app")))
          )
            return refuse("not_allowed", "Only a person in the app can do this.");
          const locked = all().system.locked();
          if (locked) return refuse("locked", `The app is locked: ${locked}`);
          if (basis !== String(row.facts.basis))
            return refuse(
              "changed_meanwhile",
              `The run changed to basis ${row.facts.basis}. Check it again before choosing an action.`,
            );
          if (row.trust !== "trusted")
            return refuse("not_allowed", "Only trusted runs can use a fixing agent.");
          if (
            row.state === "queued" ||
            row.queueState === "waiting" ||
            tx
              .table("executions")
              .find({ run: id })
              .some((execution) => execution.explanation && !execution.cleaned)
          )
            return refuse("not_allowed", "Wait until the run is quiet.");
          if (!repair || !ports.agents?.list().includes(repair.agent))
            return refuse("invalid", "Choose an agent to fix this failure.");
          if (repair.effort && !repair.model)
            return refuse("invalid", "Choose a model before setting effort.");
          const login = readyLogin(tx, repair.agent);
          if (login) {
            const row = tx.table("logins").get(login.id);
            if (row) {
              const offered = modelOffered(repair, ports.agents.facts(repair.agent).name, row);
              if (!offered.ok) return offered;
            }
          }
          repair = { ...repair, note: repair.note && explainerMask(tx, ports.vault)(repair.note) };
        }
        if (
          row.trust === "run_as_trusted" &&
          (button === "restart_run" || button === "restart_step")
        )
          return refuse("not_allowed", "Starting again needs a new Run as trusted approval.");
        const offered =
          row.trust === "untrusted" &&
          runRules.buttons(row.facts).find((item) => item.name === button && item.step === step);
        const repeat =
          button === "restart_step" ||
          ((button === "resume_run" || button === "resume_step") &&
            offered &&
            offered.runsAgain.length > 0)
            ? button
            : undefined;
        if (row.trust === "untrusted" && (button === "restart_run" || repeat)) {
          if (
            who.key ||
            !("user" in who.actor) ||
            ownerOf(tx)?.id !== who.actor.user ||
            (who.entry !== "app" && who.entry !== "public_app")
          )
            return refuse("not_allowed", "The owner must review this outside run in the Inbox.");
          if (
            basis !== String(row.facts.basis) ||
            (button === "restart_run" ? unfinished(row.state) : !offered)
          )
            return refuse(
              "changed_meanwhile",
              "The run changed. Check it again before restarting.",
            );
          const requests = tx.table("start_requests");
          const source = requests.get(row.startKey);
          const payload = source && tx.table("trigger_events").get(source.id)?.payload;
          if (
            !source?.outside ||
            !source.httpTrigger ||
            !payload ||
            source.at + eventLifetime <= clock.now()
          )
            return refuse("unavailable", "The original outside event expired.");
          if (
            button === "restart_run" &&
            confirmWaiting === false &&
            matchesWaitingStart(tx, row.pipeline, row.facts.inputs)
          )
            return matchingStart();
          const repeatStep = repeat ? step : undefined;
          const existing = requests
            .find({ httpTrigger: source.httpTrigger })
            .find(
              ({ state, checkStopping, outsideAgain, outsideApproved }) =>
                (state === "held" ||
                  (state === "checking" &&
                    !(outsideApproved && button === "restart_run" && confirmWaiting === true))) &&
                !checkStopping &&
                outsideAgain?.run === id &&
                outsideAgain.step === repeatStep &&
                (outsideAgain.button ?? (outsideAgain.step ? "restart_step" : undefined)) ===
                  repeat &&
                outsideAgain?.basis === row.facts.basis,
            );
          if (existing && !existing.outside?.overflow)
            return ok({ ...runView(tx, row, ports), review: existing.id });
          const review =
            existing?.id ?? `${source.id.split(":").slice(0, 3).join(":")}:${clock.newId()}`;
          const start = {
            id: review,
            startKey: review,
            pipeline: source.pipeline,
            version: row.version,
            at: source.at,
            by: who.actor,
            httpTrigger: source.httpTrigger,
            githubEvent: source.githubEvent,
            githubRevision: source.githubRevision,
            outsideEvent: true as const,
            outsideAgain: {
              run: id,
              requestedAt: clock.now(),
              commit: row.commit,
              step: repeatStep,
              button: repeat,
              basis: row.facts.basis,
            },
            pull: source.pull,
            origin: source.origin,
            inputs: {},
            state: "held" as const,
            reason: source.outside.reason,
          };
          const held = { ...start, ...outsideHold(tx, start, clock.now(), source.outside.reason) };
          if (held.outside?.overflow)
            return refuse(
              "unavailable",
              "This trigger already has 20 outside reviews. Review one in the Inbox and try again.",
            );
          if (existing) requests.replace(existing, held);
          else {
            requests.add(held);
            tx.table("trigger_events").add({ id: review, payload });
            tx.jobs.add({
              key: `github_expire:${review}`,
              notBefore: source.at + eventLifetime,
              job: { do: "github_expire", start: review },
            });
          }
          changed(tx, clock.now(), "triggers", who.actor);
          return ok({ ...runView(tx, row, ports), review });
        }
        let shown: RunId | undefined = id;
        let checking: string | undefined;
        if (button === "restart_run") {
          if (unfinished(row.state)) return refuse("not_allowed", "This run isn't over yet.");
          const ending = runEnding(row);
          const endedStates = [
            ...new Set([...(row.endedStates ?? []), ...(ending ? [ending] : [])]),
          ];
          const started = startRun(
            tx,
            clock,
            all(),
            {
              pipeline: row.pipeline,
              inputs: row.facts.inputs,
              startKey: startKeyOf("again", who, request),
              endedStates,
              restartOf: id,
              confirmWaiting,
              ...byOwner(who),
            },
            row.version,
          );
          if (!started.ok) return started;
          if (who.key)
            tx.table("audit").add({
              id: clock.newId(),
              at: clock.now(),
              by: who.actor,
              entry: who.entry,
              key: who.key.name,
              action: "run.press",
              about: id,
              allowed: true,
            });
          if (started.value.checking) checking = started.value.checking;
          else shown = started.value.run;
        } else {
          const event = {
            is: "tap" as const,
            button,
            by: who.actor,
            stopSource: who.key
              ? `Key ${who.key.name}`
              : who.fromChat
                ? "Chat"
                : {
                    app: "App",
                    public_app: "App",
                    cli: "CLI",
                    telegram: "Telegram",
                    slack: "Slack",
                    main_agent: "Chat",
                    email_link: "Email",
                    service: undefined,
                  }[who.entry],
            ...((button === "stop_run" || button === "stop_step") &&
              stopReason && {
                stopReason: explainerMask(
                  tx,
                  ports.vault,
                )(maskRunText(tx, ports.vault, id)(stopReason)).replace(/\s+/g, " "),
              }),
            basis: basis === String(row.facts.basis) ? row.facts.basis : -1,
            ...(step && { step }),
            ...(sendAgain !== undefined && { sendAgain }),
            ...(button === "fix_failure" && { repair }),
            ...(nextPick && { nextModel: nextPick }),
          };
          // Every button that lets steps begin needs the key. Who already stands in line keeps the place.
          const begins =
            button === "resume_run" ||
            button === "resume_step" ||
            button === "restart_step" ||
            button === "continue_anyway" ||
            button === "fix_failure";
          const done = apply(tx, clock, id, event);
          if (!done.ok) return done;
          if (begins || button === "next_model") queueAgain(tx, clock, row);
        }
        if (button === "stop_run" || button === "stop_step") {
          for (const execution of tx.table("executions").find({ run: id, logOver: false })) {
            if (execution.explanation && (button === "stop_run" || execution.step === step))
              stopExplanation(tx, clock, execution);
          }
        }
        if (button === "fix_failure")
          tx.table("audit").add({
            id: clock.newId(),
            at: clock.now(),
            by: who.actor,
            entry: who.entry,
            ...(who.key && { key: who.key.name }),
            action: "run.fix_failure",
            about: id,
            allowed: true,
          });
        const now = shown && tx.table("runs").get(shown);
        return now
          ? ok({ ...runView(tx, now, ports, who), ...(checking && { checking }) })
          : missing();
      });
      if (pressed.ok && button !== "explain_failure")
        reached(
          button === "next_model"
            ? "server.quota_switch_saved"
            : button === "restart_run"
              ? "server.start_saved"
              : button === "stop_run" || button === "stop_step" || button === "stop_explanation"
                ? "server.stop_saved"
                : "server.restart_saved",
        );
      return pressed;
    },
    async "run.log"(_who, { execution, from }) {
      const row = store.read((tx) => tx.table("executions").get(execution));
      if (!row) return refuse("not_found", "There is no such log.");
      if (row.logDeleted) {
        return ok({
          lines: [],
          next: row.position,
          over: true,
          missing: row.logMissing ?? "The log is missing.",
        });
      }
      const begin = from < 0 ? Math.max(0, row.position + from) : from;
      const count = Math.min(LINES, row.position - begin);
      const lines = count > 0 ? await logs.read(execution, begin, count) : [];
      const next = begin + lines.length;
      return ok({
        lines,
        next,
        over: row.logOver && next >= row.position,
        ...(row.logMissing && { missing: row.logMissing }),
      });
    },
    /** In the order in which the agent began them. The numbers in the ids have no gaps. */
    async "run.activity"(_who, { attempt, next, words, one }) {
      return store.read((tx) => {
        const table = tx.table("activities");
        if (one !== undefined)
          return ok({
            items: table.find({ attempt, key: one }, { limit: 1 }).map(({ activity }) => activity),
          });
        const first = next === undefined ? 0 : Number(next) + 1;
        const needle = words?.toLowerCase();
        const items: (Activity & { held?: number })[] = [];
        for (let i = first; i < first + ACTIVITIES; i++) {
          const row = table.get(activityId(attempt, i));
          if (!row) return ok({ items });
          if (needle !== undefined && !JSON.stringify(row.activity).toLowerCase().includes(needle))
            continue;
          const { activity, held } = lighten(row.activity);
          items.push({ ...activity, ...(held && { held }) });
        }
        return ok({ items, next: String(first + ACTIVITIES - 1) });
      });
    },
    async "run.given"(_who, input) {
      return store.read((tx) => stepGiven(tx, ports.vault, input));
    },
    async "run.files"(who, { id }) {
      return store.read((tx) => {
        const row = tx.table("runs").get(id);
        if (!row) return missing();
        if (who.entry === "main_agent" && row.trust !== "trusted") return ok([]);
        const kept = tx
          .table("artifacts")
          .find({ run: id })
          .filter((file) => file.removedAt === undefined);
        return ok(
          kept.reverse().map((file) => ({
            id: file.id,
            step: file.step,
            name: file.name,
            size: file.size,
            preview: previewOf(file.name),
          })),
        );
      });
    },
  };
};
