import {
  type Action,
  type AgentEvent,
  type AskId,
  accessRules,
  type Caller,
  canChangeModel,
  id,
  notificationRules,
  ok,
  type RequestId,
  type Result,
  type RunId,
  reached,
  refuse,
} from "@runvo/core";
import type { Row } from "@runvo/ports";
import { openSecretCount } from "../chat/secrets";
import type { Inbox, Make } from "../interfaces";
import { askNotification } from "../notifications";
import { telegramChange } from "../notifications/telegram/decisions";
import { telegramClosed } from "../notifications/telegram/messages";
import { pickAfterQuota, refreshQuotaChoice } from "../runs/modelPick";
import { queueAgain } from "../runs/queue";
import { runButtons, runNameFor } from "../runs/view";
import { eventLifetime, openTextReview, reviewSummary } from "../triggers/text-review";

import { canIgnore, changeIgnored, openInInbox, unclearAttempt, unclearText } from "./ignored";

const PAGE = 50;
/** Characters of a question in a list. */
const LISTED = 500;

type Kind = Row<"asks">["kind"];
type Answer = Extract<AgentEvent, { ask: unknown }>;

function unclearGuidance(ask: Row<"asks">, run: Row<"runs">) {
  const attempt = unclearAttempt(run, ask);
  const buttons = runButtons(run).filter(({ step }) => !step || step === ask.step);
  const offers = (name: (typeof buttons)[number]["name"]) =>
    buttons.some((button) => button.name === name);
  const answerInDoubt = attempt?.agent?.messages.some(({ state }) => state === "in_doubt");
  const runAnswerInDoubt =
    answerInDoubt ||
    (offers("resume_run") &&
      run.facts.compiled.steps.some(({ step }) => {
        const latest = run.facts.attempts.findLast((item) => item.step === step.id);
        return (
          latest?.state === "lost" &&
          latest.agent?.messages.some(({ state }) => state === "in_doubt")
        );
      }));
  const offersAnswerChoice = answerInDoubt && (offers("resume_step") || offers("resume_run"));
  return [
    unclearText(!!attempt?.agent),
    offers("stop_run") && "Stop run stops the run and its active steps.",
    offers("stop_step") && `Stop ${ask.step} stops this step.`,
    offers("resume_run") &&
      !runAnswerInDoubt &&
      "Resume run goes on with the saved files and may run steps again.",
    offers("resume_step") &&
      !answerInDoubt &&
      (attempt?.agent
        ? `Resume ${ask.step} goes on with the saved files.`
        : `Resume ${ask.step} uses the saved files and may run the step again.`),
    offersAnswerChoice &&
      "Send my answer again goes on with the saved files and sends your answer again.",
    offersAnswerChoice &&
      "Go on without it goes on with the saved files without sending your answer again.",
    offers("restart_step") && `Restart ${ask.step} does the step again from the beginning.`,
    offers("restart_run") && "Restart run starts a new run from the beginning.",
    offers("continue_anyway") && `Continue anyway without ${ask.step} lets later steps go on.`,
  ]
    .filter(Boolean)
    .join(" ");
}

export const makeInbox: Make<Inbox> = (ports, all) => {
  const { store, clock, agents, vault } = ports;
  const canChange = (
    who: Caller,
    action: "inbox.ignore" | "inbox.move_back",
    owner: Row<"users">["id"],
  ) => !who.key && "user" in who.actor && accessRules.can(who, action, { owner }) === "yes";

  /** The first valid answer counts. It becomes a message for the agent in the same transaction. */
  function answer(
    who: Caller,
    action: Action,
    ask: AskId,
    kinds: Kind[],
    request: RequestId,
    event: Exclude<Answer, { is: "decision_taken" }>,
    basis?: string,
  ): Result<null> {
    if (who.entry === "telegram") reached("server.telegram_before_answer");
    let switched = false;
    const result = telegramChange(store, clock, who, request, action, ask, (tx) => {
      const row = tx.table("asks").get(ask);
      const owner = tx.table("users").find()[0]?.id;
      if (!row || !kinds.includes(row.kind))
        return refuse("not_found", "There is no such question.");
      const project = row.run ? tx.table("runs").get(row.run)?.project : row.project;
      if (
        !owner ||
        accessRules.can(who, action, { owner, project }) !== "yes" ||
        !("user" in who.actor) ||
        !row.mayAnswer.includes(who.actor.user)
      )
        return refuse("not_allowed", "You can't answer this.");
      if (basis !== undefined && row.basis !== basis)
        return refuse("changed_meanwhile", "This question changed. Open it again.");
      if (row.state === "answered")
        return refuse("changed_meanwhile", "This was already answered.");
      if (row.state === "expired")
        return refuse("changed_meanwhile", "This expired before your answer.");
      if (row.state !== "open" || !row.run || !row.attempt)
        return refuse("changed_meanwhile", "This is closed. The step no longer waits for it.");
      let done: Result<null>;
      if (row.kind === "quota_switch" && event.is === "work") {
        const run = tx.table("runs").get(row.run);
        const attempt = run?.facts.attempts.find(({ id }) => id === row.attempt);
        const offer = attempt?.quotaReached?.offer;
        if (!run || !attempt || !offer)
          return refuse("changed_meanwhile", "The quota wait has changed or ended.");
        if (event.goOn && (all().system.locked() || all().system.standby()))
          return refuse("paused", "The app is paused.");
        const {
          choices: _,
          nextReset: _reset,
          ...pick
        } = event.goOn
          ? pickAfterQuota(tx, run, attempt, agents, clock.now(), offer.choice)
          : { reasons: [] };
        done = all().runs.apply(tx, row.run, {
          is: "quota_answer",
          attempt: attempt.id,
          ask,
          ...(event.goOn && { pick }),
        });
        if (done.ok && event.goOn) {
          queueAgain(tx, clock, run);
          switched = true;
        }
      } else done = all().runs.apply(tx, row.run, { is: "agent", attempt: row.attempt, event });
      if (!done.ok) return done;
      const now = tx.table("asks").get(ask);
      if (now?.state !== "answered")
        return refuse(
          "changed_meanwhile",
          row.until !== undefined && clock.now() >= row.until
            ? "This expired before your answer."
            : "The step can't take this now. Look at the run.",
        );
      tx.table("asks").replace(now, { ...now, by: who.actor, at: clock.now() });
      return ok(null);
    });
    if (result.ok && who.entry === "telegram") reached("server.telegram_answer_saved");
    if (result.ok && switched) reached("server.quota_switch_saved");
    return result;
  }

  return {
    ask(tx, request) {
      const askId = id<"ask">().parse(clock.newId());
      const run = request.run ? tx.table("runs").get(request.run) : undefined;
      const step = run?.facts.attempts.find((attempt) => attempt.id === request.attempt)?.step;
      const row: Row<"asks"> = {
        id: askId,
        ...(request.run && { run: request.run }),
        ...(request.attempt && { attempt: request.attempt }),
        ...(step && { step }),
        kind: request.kind,
        title: request.kind === "approval" ? "Approval" : "Question",
        text: request.text,
        ...(request.choices && { choices: request.choices }),
        mayAnswer: request.mayAnswer,
        ...(request.until !== undefined && { until: request.until }),
        basis: askId,
        state: "open",
      };
      tx.table("asks").add(row);
      askNotification(tx, clock, row, run);
      tx.events.add({
        at: clock.now(),
        about: { ...(request.run && { run: request.run }) },
        is: "asks",
        data: null,
      });
      return askId;
    },
    close(tx, id, why) {
      const row = tx.table("asks").get(id);
      if (!row || row.state !== "open") return;
      tx.table("asks").replace(row, { ...row, state: why });
      telegramClosed(tx, clock, id);
      tx.events.add({
        at: clock.now(),
        about: { ...(row.run && { run: row.run }), ...(row.project && { project: row.project }) },
        is: "asks",
        data: null,
      });
    },
    async "inbox.ignore"(who, { ids }) {
      return store.change((tx) => {
        const owner = tx.table("users").find()[0]?.id;
        if (!owner || !canChange(who, "inbox.ignore", owner))
          return refuse("not_allowed", "Only the owner can ignore Inbox entries.");
        const entries = [];
        const token = clock.newId();
        for (const id of new Set(ids)) {
          const ask = tx.table("asks").get(id);
          const run = ask?.run ? tx.table("runs").get(ask.run) : undefined;
          if (!ask?.mayAnswer.includes(owner) || !canIgnore(ask, run)) continue;
          changeIgnored(tx, clock, ask, { token, at: clock.now() });
          entries.push({ id, token });
        }
        return ok(entries);
      });
    },
    async "inbox.move_back"(who, { entries }) {
      return store.change((tx) => {
        const owner = tx.table("users").find()[0]?.id;
        if (!owner || !canChange(who, "inbox.move_back", owner))
          return refuse("not_allowed", "Only the owner can move Inbox entries back.");
        const moved = [];
        for (const { id, token } of entries) {
          const ask = tx.table("asks").get(id);
          const run = ask?.run ? tx.table("runs").get(ask.run) : undefined;
          if (
            !ask?.mayAnswer.includes(owner) ||
            ask.ignored?.token !== token ||
            !run ||
            !unclearAttempt(run, ask)
          )
            continue;
          changeIgnored(tx, clock, ask, undefined);
          moved.push(id);
        }
        return ok(moved);
      });
    },
    async "inbox.list"(who, { project, next, focus, group, ignored }) {
      return ok(
        store.read((tx) => {
          const owner = tx.table("users").find()[0]?.id;
          if (!owner || accessRules.can(who, "inbox.list", { owner, project }) !== "yes")
            return { items: [] };
          const main = who.entry === "main_agent";
          const app = canChange(who, "inbox.ignore", owner);
          if (ignored && !app && !main) return { items: [] };
          const runOf = (row: Row<"asks">) => (row.run ? tx.table("runs").get(row.run) : undefined);
          const visible = (row: Row<"asks">) => {
            if (!ignored) return openInInbox(tx, row);
            const run = row.ignored && runOf(row);
            return !!run && unclearAttempt(run, row) !== undefined;
          };

          const maySee = (row: Row<"asks">) => {
            if (main)
              return (
                row.mayAnswer.includes(owner) &&
                notificationRules.waits(row.state, row.until, clock.now())
              );
            if (!("user" in who.actor) || !row.mayAnswer.includes(who.actor.user)) return false;
            if (who.key?.may !== "use_everything") return true;
            const run = row.run && tx.table("runs").get(row.run);
            const scope = run ? run.project : row.project;
            return (
              (!row.run || run?.trust === "trusted") &&
              (!project || project === scope) &&
              (who.key.projects === "all" ||
                (scope !== undefined && who.key.projects.includes(scope)))
            );
          };
          const show = (row: Row<"asks">) => maySee(row) && visible(row);
          const asks = tx.table("asks");
          const where = {
            state: "open" as const,
            ...(project && who.key?.may !== "use_everything" && { project }),
          };
          const rows: Row<"asks">[] = [];
          let openCount = 0;
          if (ignored) {
            rows.push(...asks.find(where).filter(show));
            rows.sort(
              (a, b) =>
                (b.ignored?.at ?? 0) - (a.ignored?.at ?? 0) ||
                (b.ignored?.token ?? "").localeCompare(a.ignored?.token ?? ""),
            );
          } else {
            // Count with the same visibility rules, keeping only one page of entries.
            const limit = PAGE + 1;
            let cursor = app ? undefined : next;
            for (;;) {
              const batch = asks.find(where, { limit, next: cursor });
              for (const row of batch) {
                if (!show(row)) continue;
                openCount++;
                if (rows.length < limit && (!next || row.id < next)) rows.push(row);
              }
              if (batch.length < limit || (!app && rows.length === limit)) break;
              cursor = batch.at(-1)?.id;
            }
          }
          const page = ignored ? rows : rows.slice(0, PAGE);
          const target = !ignored && focus && !next ? tx.table("asks").get(focus) : undefined;
          // The first request still identifies the step after someone answers it.
          const anchor = !ignored && group && !next ? tx.table("asks").get(group) : undefined;
          const groupRun = anchor?.run ? tx.table("runs").get(anchor.run) : undefined;
          const stepOf = (row: Row<"asks">) =>
            row.step ??
            groupRun?.facts.attempts.find((attempt) => attempt.id === row.attempt)?.step;
          const step = anchor && stepOf(anchor);
          const prioritized =
            groupRun && anchor && step && maySee(anchor)
              ? tx
                  .table("asks")
                  .find({ ...where, run: groupRun.id })
                  .filter(
                    (row) =>
                      show(row) &&
                      stepOf(row) === step &&
                      notificationRules.waits(row.state, row.until, clock.now()),
                  )
              : target?.state === "open" &&
                  (!where.project || target.project === where.project) &&
                  show(target)
                ? [target]
                : [];
          const first = new Set(prioritized.map((row) => row.id));
          const shown = [...prioritized, ...page.filter((row) => !first.has(row.id))];
          const last = !ignored && rows.length > PAGE ? page.at(-1)?.id : undefined;
          if (main) {
            return {
              items: shown.map((row) => {
                const { id, run, kind, step, until, ignored } = row;
                return {
                  id,
                  run,
                  kind,
                  step,
                  until,
                  ...(ignored && { ignored: { token: ignored.token } }),
                  ...(canIgnore(row, runOf(row)) && { canIgnore: true as const }),
                  title: "Owner decision",
                  text: "The owner can decide in the Inbox.",
                  basis: "",
                };
              }),
              ...(last && { next: last }),
            };
          }
          const names = new Map<RunId, string>();
          for (const { run: id } of shown) {
            const run = id && !names.has(id) && tx.table("runs").get(id);
            if (run) names.set(run.id, runNameFor(who, tx, run, vault));
          }
          const items = shown.map((row) => {
            const {
              id,
              run,
              attempt,
              step,
              kind,
              title,
              text,
              choices,
              until,
              basis,
              tool,
              ignored,
            } = row;
            const linked = runOf(row);
            const ignore = app && canIgnore(row, linked);
            return {
              id,
              ...(ignore && { canIgnore: true as const }),
              ...(ignored && {
                ignored: { token: ignored.token, startedAgain: ignored.startedAgain },
              }),
              ...(run && { run, runName: names.get(run) }),
              ...(step && { step }),
              kind,
              ...(kind === "quota_switch" &&
                run &&
                tx
                  .table("runs")
                  .get(run)
                  ?.facts.attempts.some((item) => item.id === attempt && item.state === "lost") && {
                  waitLeavesUnclear: true as const,
                }),
              ...(tool && { tool }),
              title,
              text:
                kind === "unclear" && linked
                  ? unclearGuidance(row, linked)
                  : text.length > LISTED
                    ? `${text.slice(0, LISTED)}…`
                    : text,
              ...(choices && { choices }),
              ...(until !== undefined && { until }),
              basis,
            };
          });
          const textReviews =
            app && !ignored && !next && !focus && !group
              ? tx
                  .table("start_requests")
                  .find({ state: "held" })
                  .concat(tx.table("start_requests").find({ state: "checking", textReview: true }))
                  .flatMap((row) => {
                    const pipeline = openTextReview(tx, row, clock.now());
                    return pipeline && (!project || pipeline.project === project)
                      ? [reviewSummary(row, pipeline)]
                      : [];
                  })
              : undefined;
          const outsideOverflow =
            textReviews &&
            tx
              .table("start_requests")
              .find({ state: "held" })
              .filter(
                (row) =>
                  row.outside?.overflow &&
                  row.at + eventLifetime > clock.now() &&
                  (!project || tx.table("pipelines").get(row.pipeline)?.project === project),
              ).length;
          const openSecretRequests =
            textReviews && !project ? openSecretCount(tx, undefined, clock.now()) : 0;
          return {
            items,
            ...(app && !ignored && openCount > items.length && { openCount }),
            ...(last && { next: last }),
            ...(textReviews?.length && { textReviews }),
            ...(outsideOverflow && { outsideOverflow }),
            ...(openSecretRequests && { openSecretRequests }),
          };
        }),
      );
    },
    async "inbox.get"(who, { id }) {
      return store.read((tx) => {
        const row = tx.table("asks").get(id);
        const owner = tx.table("users").find()[0]?.id;
        const project = row?.run ? tx.table("runs").get(row.run)?.project : row?.project;
        if (
          !row?.parts ||
          !owner ||
          accessRules.can(who, "inbox.get", { owner, project }) !== "yes" ||
          !("user" in who.actor) ||
          !row.mayAnswer.includes(who.actor.user)
        )
          return refuse("not_found", "There is no such question.");
        return ok({ message: row.parts.message, shown: row.parts.results });
      });
    },
    async "inbox.approve"(who, { id, approve, comment, basis }, request) {
      if (who.entry === "telegram") reached("server.telegram_before_answer");
      const decided = telegramChange(store, clock, who, request, "inbox.approve", id, (tx) => {
        const row = tx.table("asks").get(id);
        if (!row || row.kind !== "approval")
          return refuse("not_found", "There is no such approval.");
        const owner = tx.table("users").find()[0]?.id;
        if (
          !owner ||
          accessRules.can(who, "inbox.approve", { owner }) !== "yes" ||
          !("user" in who.actor) ||
          !row.mayAnswer.includes(who.actor.user)
        )
          return refuse("not_allowed", "You can't decide this approval.");
        if (row.basis !== basis)
          return refuse("changed_meanwhile", "This approval changed. Open it again.");
        if (row.state === "answered")
          return refuse("changed_meanwhile", "This was already answered.");
        if (row.state !== "open" || !row.run || !row.attempt)
          return refuse("changed_meanwhile", "This approval is closed.");
        if (row.until !== undefined && clock.now() >= row.until) {
          all().runs.apply(tx, row.run, { is: "approval_expired", attempt: row.attempt });
          return refuse("changed_meanwhile", "This approval expired.");
        }
        const result = all().runs.apply(tx, row.run, {
          is: "approval_decided",
          attempt: row.attempt,
          approve,
          by: who.actor,
          ...(comment !== undefined && { comment }),
        });
        return result.ok ? ok(null) : result;
      });
      if (decided.ok && who.entry === "telegram") reached("server.telegram_answer_saved");
      return decided;
    },
    async "inbox.answer"(who, { id: ask, text }, request) {
      return answer(
        who,
        "inbox.answer",
        ask,
        who.entry === "telegram" || who.key ? ["question"] : ["question", "finish"],
        request,
        { is: "answer", ask, text },
      );
    },
    async "inbox.permit"(who, { id: ask, allow, basis }, request) {
      return answer(
        who,
        "inbox.permit",
        ask,
        ["permission"],
        request,
        { is: "permission", ask, allow },
        basis,
      );
    },
    async "inbox.allow_more_work"(who, { id: ask, goOn }, request) {
      if (goOn && !all().system.locked() && !all().system.standby()) {
        const wanted = () =>
          store.read((tx) => {
            const row = tx.table("asks").get(ask);
            const owner = tx.table("users").find()[0]?.id;
            if (
              !owner ||
              row?.kind !== "quota_switch" ||
              row.state !== "open" ||
              !row.run ||
              !("user" in who.actor) ||
              !row.mayAnswer.includes(who.actor.user) ||
              accessRules.can(who, "inbox.allow_more_work", { owner }) !== "yes"
            )
              return;
            const run = tx.table("runs").get(row.run);
            const attempt = run?.facts.attempts.find(({ id }) => id === row.attempt);
            const offer = attempt?.quotaReached?.offer;
            if (
              run &&
              attempt &&
              offer?.ask === ask &&
              offer.until > clock.now() &&
              canChangeModel(run.facts, attempt)
            )
              return { run, attempt };
          });
        const current = wanted();
        if (current)
          await refreshQuotaChoice(
            ports,
            current.run,
            current.attempt,
            () => !!wanted() && !all().system.locked() && !all().system.standby(),
          );
      }
      return answer(who, "inbox.allow_more_work", ask, ["work_limit", "quota_switch"], request, {
        is: "work",
        ask,
        goOn,
        ...(!goOn && {
          stoppedBy: {
            by: who.actor,
            at: clock.now(),
            source: who.entry === "telegram" ? "Telegram" : who.entry === "slack" ? "Slack" : "App",
          },
        }),
      });
    },
    async "inbox.finish"(who, { id: ask }, request) {
      return answer(who, "inbox.finish", ask, ["finish"], request, { is: "finish", ask });
    },
  };
};
