import { type Action, type AgentEvent, type AskId, accessRules, type Caller, id, notificationRules, ok, type RequestId, type Result, reached, refuse } from "@runvo/core";
import type { Row } from "@runvo/ports";
import type { Inbox, Make } from "../interfaces";
import { askNotification } from "../notifications";
import { telegramChange } from "../notifications/telegram/decisions";
import { telegramClosed } from "../notifications/telegram/messages";

const PAGE = 50;
/** Characters of a question in a list. */
const LISTED = 500;

type Kind = Row<"asks">["kind"];
type Answer = Extract<AgentEvent, { ask: unknown }>;

export const makeInbox: Make<Inbox> = ({ store, clock }, all) => {
  /** The first valid answer counts. It becomes a message for the agent in the same transaction. */
  function answer(who: Caller, action: Action, ask: AskId, kinds: Kind[], request: RequestId, event: Exclude<Answer, { is: "decision_taken" }>, basis?: string): Result<null> {
    if (who.entry === "telegram") reached("server.telegram_before_answer");
    const result = telegramChange(store, clock, who, request, action, ask, (tx) => {
      const row = tx.table("asks").get(ask);
      const owner = tx.table("users").find()[0]?.id;
      if (!row || !kinds.includes(row.kind)) return refuse("not_found", "There is no such question.");
      if (!owner || accessRules.can(who, action, { owner }) !== "yes" || !("user" in who.actor) || !row.mayAnswer.includes(who.actor.user)) return refuse("not_allowed", "You can't answer this.");
      if (basis !== undefined && row.basis !== basis) return refuse("changed_meanwhile", "This question changed. Open it again.");
      if (row.state === "answered") return refuse("changed_meanwhile", "This was already answered.");
      if (row.state === "expired") return refuse("changed_meanwhile", "This expired before your answer.");
      if (row.state !== "open" || !row.run || !row.attempt) return refuse("changed_meanwhile", "This is closed. The step no longer waits for it.");
      const done = all().runs.apply(tx, row.run, { is: "agent", attempt: row.attempt, event });
      if (!done.ok) return done;
      const now = tx.table("asks").get(ask);
      if (now?.state !== "answered")
        return refuse("changed_meanwhile", row.until !== undefined && clock.now() >= row.until ? "This expired before your answer." : "The step can't take this now. Look at the run.");
      tx.table("asks").replace(now, { ...now, by: who.actor, at: clock.now() });
      return ok(null);
    });
    if (result.ok && who.entry === "telegram") reached("server.telegram_answer_saved");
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
      tx.events.add({ at: clock.now(), about: { ...(request.run && { run: request.run }) }, is: "asks", data: null });
      return askId;
    },
    close(tx, id, why) {
      const row = tx.table("asks").get(id);
      if (!row || row.state !== "open") return;
      tx.table("asks").replace(row, { ...row, state: why });
      telegramClosed(tx, clock, id);
      tx.events.add({ at: clock.now(), about: { ...(row.run && { run: row.run }), ...(row.project && { project: row.project }) }, is: "asks", data: null });
    },
    async "inbox.list"(who, { project, next, focus, group }) {
      return ok(
        store.read((tx) => {
          const owner = tx.table("users").find()[0]?.id;
          if (!owner || accessRules.can(who, "inbox.list", { owner }) !== "yes") return { items: [] };
          const maySee = (row: Row<"asks">) => "user" in who.actor && row.mayAnswer.includes(who.actor.user);
          const rows = tx
            .table("asks")
            .find({ state: "open", ...(project && { project }) }, { limit: PAGE + 1, ...(next && { next }) })
            .filter(maySee);
          const page = rows.slice(0, PAGE);
          const target = focus && !next ? tx.table("asks").get(focus) : undefined;
          // The first request still identifies the step after someone answers it.
          const anchor = group && !next ? tx.table("asks").get(group) : undefined;
          const groupRun = anchor?.run ? tx.table("runs").get(anchor.run) : undefined;
          const stepOf = (row: Row<"asks">) => row.step ?? groupRun?.facts.attempts.find((attempt) => attempt.id === row.attempt)?.step;
          const step = anchor && stepOf(anchor);
          const prioritized =
            groupRun && anchor && step && maySee(anchor)
              ? tx
                  .table("asks")
                  .find({ run: groupRun.id, state: "open", ...(project && { project }) })
                  .filter((row) => maySee(row) && stepOf(row) === step && notificationRules.waits(row.state, row.until, clock.now()))
              : target?.state === "open" && (!project || target.project === project) && maySee(target)
                ? [target]
                : [];
          const first = new Set(prioritized.map((row) => row.id));
          const shown = [...prioritized, ...page.filter((row) => !first.has(row.id))];
          const items = shown.map(({ id, run, step, kind, title, text, choices, until, basis, tool }) => ({
            id,
            ...(run && { run }),
            ...(step && { step }),
            kind,
            ...(tool && { tool }),
            title,
            text: text.length > LISTED ? `${text.slice(0, LISTED)}…` : text,
            ...(choices && { choices }),
            ...(until !== undefined && { until }),
            basis,
          }));
          const last = rows.length > PAGE ? page.at(-1)?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },
    async "inbox.get"(who, { id }) {
      return store.read((tx) => {
        const row = tx.table("asks").get(id);
        const owner = tx.table("users").find()[0]?.id;
        if (!row?.parts || !owner || accessRules.can(who, "inbox.get", { owner }) !== "yes" || !("user" in who.actor) || !row.mayAnswer.includes(who.actor.user))
          return refuse("not_found", "There is no such question.");
        return ok({ message: row.parts.message, shown: row.parts.results });
      });
    },
    async "inbox.approve"(who, { id, approve, comment, basis }, request) {
      if (who.entry === "telegram") reached("server.telegram_before_answer");
      const decided = telegramChange(store, clock, who, request, "inbox.approve", id, (tx) => {
        const row = tx.table("asks").get(id);
        if (!row || row.kind !== "approval") return refuse("not_found", "There is no such approval.");
        const owner = tx.table("users").find()[0]?.id;
        if (!owner || accessRules.can(who, "inbox.approve", { owner }) !== "yes" || !("user" in who.actor) || !row.mayAnswer.includes(who.actor.user))
          return refuse("not_allowed", "You can't decide this approval.");
        if (row.basis !== basis) return refuse("changed_meanwhile", "This approval changed. Open it again.");
        if (row.state === "answered") return refuse("changed_meanwhile", "This was already answered.");
        if (row.state !== "open" || !row.run || !row.attempt) return refuse("changed_meanwhile", "This approval is closed.");
        if (row.until !== undefined && clock.now() >= row.until) {
          all().runs.apply(tx, row.run, { is: "approval_expired", attempt: row.attempt });
          return refuse("changed_meanwhile", "This approval expired.");
        }
        const result = all().runs.apply(tx, row.run, { is: "approval_decided", attempt: row.attempt, approve, by: who.actor, ...(comment !== undefined && { comment }) });
        return result.ok ? ok(null) : result;
      });
      if (decided.ok && who.entry === "telegram") reached("server.telegram_answer_saved");
      return decided;
    },
    async "inbox.answer"(who, { id: ask, text }, request) {
      return answer(who, "inbox.answer", ask, who.entry === "telegram" ? ["question"] : ["question", "finish"], request, { is: "answer", ask, text });
    },
    async "inbox.permit"(who, { id: ask, allow, basis }, request) {
      return answer(who, "inbox.permit", ask, ["permission"], request, { is: "permission", ask, allow }, basis);
    },
    async "inbox.allow_more_work"(who, { id: ask, goOn }, request) {
      return answer(who, "inbox.allow_more_work", ask, ["work_limit"], request, { is: "work", ask, goOn });
    },
    async "inbox.finish"(who, { id: ask }, request) {
      return answer(who, "inbox.finish", ask, ["finish"], request, { is: "finish", ask });
    },
  };
};
