import { accessRules, id, ok, refuse } from "@runvo/core";
import type { Row } from "@runvo/ports";
import type { Inbox, Make } from "../interfaces";

const PAGE = 50;
/** Characters of a question in a list. */
const LISTED = 500;

export const makeInbox: Make<Inbox> = ({ store, clock }, all) => {
  const unavailable = () => refuse("unavailable", "Agent questions aren't available yet.");

  return {
    ask(tx, request) {
      const askId = id<"ask">().parse(clock.newId());
      const row: Row<"asks"> = {
        id: askId,
        ...(request.run && { run: request.run }),
        ...(request.attempt && { attempt: request.attempt }),
        kind: request.kind === "approval" ? "approval" : "question",
        title: request.kind === "approval" ? "Approval" : "Question",
        text: request.text,
        ...(request.choices && { choices: request.choices }),
        mayAnswer: request.mayAnswer,
        ...(request.until !== undefined && { until: request.until }),
        basis: askId,
        state: "open",
      };
      tx.table("asks").add(row);
      tx.events.add({ at: clock.now(), about: { ...(request.run && { run: request.run }) }, is: "asks", data: null });
      return askId;
    },
    close(tx, id, why) {
      const row = tx.table("asks").get(id);
      if (!row || row.state !== "open") return;
      tx.table("asks").replace(row, { ...row, state: why });
      tx.events.add({ at: clock.now(), about: { ...(row.run && { run: row.run }), ...(row.project && { project: row.project }) }, is: "asks", data: null });
    },
    async "inbox.list"(who, { project, next }) {
      return ok(
        store.read((tx) => {
          const owner = tx.table("users").find()[0]?.id;
          if (!owner || accessRules.can(who, "inbox.list", { owner }) !== "yes") return { items: [] };
          const rows = tx
            .table("asks")
            .find({ state: "open", ...(project && { project }) }, { limit: PAGE + 1, ...(next && { next }) })
            .filter((row) => "user" in who.actor && row.mayAnswer.includes(who.actor.user));
          const items = rows.slice(0, PAGE).map(({ id, run, step, kind, title, text, choices, until, basis }) => ({
            id,
            ...(run && { run }),
            ...(step && { step }),
            kind,
            title,
            text: text.length > LISTED ? `${text.slice(0, LISTED)}…` : text,
            ...(choices && { choices }),
            ...(until !== undefined && { until }),
            basis,
          }));
          const last = rows.length > PAGE ? items.at(-1)?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },
    async "inbox.get"(who, { id }) {
      return store.read((tx) => {
        const row = tx.table("asks").get(id);
        const owner = tx.table("users").find()[0]?.id;
        if (!row?.parts || !owner || accessRules.can(who, "inbox.get", { owner }) !== "yes" || !("user" in who.actor) || !row.mayAnswer.includes(who.actor.user))
          return refuse("not_found", "There is no such approval.");
        return ok({ message: row.parts.message, shown: row.parts.results });
      });
    },
    async "inbox.approve"(who, { id, approve, comment, basis }) {
      return store.change((tx) => {
        const row = tx.table("asks").get(id);
        if (!row || row.kind !== "approval") return refuse("not_found", "There is no such approval.");
        const owner = tx.table("users").find()[0]?.id;
        if (!owner || accessRules.can(who, "inbox.approve", { owner }) !== "yes" || !("user" in who.actor) || !row.mayAnswer.includes(who.actor.user))
          return refuse("not_allowed", "You can't decide this approval.");
        if (row.basis !== basis) return refuse("changed_meanwhile", "This approval changed. Open it again.");
        if (row.state === "answered")
          return row.answer === (approve ? "approved" : "rejected") && row.comment === comment ? ok(null) : refuse("changed_meanwhile", "This approval was already decided.");
        if (row.state !== "open" || !row.run || !row.attempt) return refuse("changed_meanwhile", "This approval is closed.");
        if (row.until !== undefined && clock.now() >= row.until) {
          all().runs.apply(tx, row.run, { is: "approval_expired", attempt: row.attempt });
          return refuse("changed_meanwhile", "This approval expired.");
        }
        const result = all().runs.apply(tx, row.run, { is: "approval_decided", attempt: row.attempt, approve, by: who.actor, ...(comment !== undefined && { comment }) });
        return result.ok ? ok(null) : result;
      });
    },
    async "inbox.answer"() {
      return unavailable();
    },
    async "inbox.permit"() {
      return unavailable();
    },
    async "inbox.allow_more_work"() {
      return unavailable();
    },
    async "inbox.finish"() {
      return unavailable();
    },
  };
};
