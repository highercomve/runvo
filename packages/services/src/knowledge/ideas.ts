import {
  type Action,
  containsKnowledgeSecret,
  type Idea,
  type KnowledgeId,
  ok,
  reached,
  refuse,
} from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import { knownSecretIn } from "../connections";
import type { Handles, Make } from "../interfaces";
import { projectOf, unfinished } from "../projects";
import { byOwner, startKeyOf, startRun } from "../starts/request";
import { changeAddress, wasMerged } from "./idea-links";
import { allowed, audit, denied, memoryView, visibleMemory } from "./index";

function ideaOf(tx: ReadTx, id: KnowledgeId) {
  const item = tx.table("knowledge_items").get(id);
  return item?.kind === "idea" &&
    !tx.table("knowledge_proposals").get(id) &&
    (!item.project_id || projectOf(tx, item.project_id))
    ? item
    : undefined;
}

const missing = () => refuse("not_found", "There is no such idea.");
const needsApproval = () => refuse("invalid", "Approve the idea first.");

function removedFiles(tx: ReadTx, run: Row<"runs">): boolean {
  return tx
    .table("artifacts")
    .find({ run: run.id, deleted: true })
    .some((file) => {
      if (file.published !== undefined) return file.published;
      const attemptId = tx.table("executions").get(file.execution)?.attempt;
      const attempt = run.facts.attempts.find(({ id }) => id === attemptId);
      return (attempt?.output !== undefined && attempt.state === "succeeded") || !!attempt?.files;
    });
}

function view(tx: ReadTx, item: Row<"knowledge_items">, main: boolean): Idea {
  const runs = tx
    .table("idea_runs")
    .find({ item_id: item.id })
    .map(({ run_id, change_ref, published_refs, change_edits }) => {
      const saved = tx.table("runs").get(run_id);
      const edits = new Map(change_edits);
      const changes = (published_refs ?? []).map((published) => ({
        published,
        url: edits.get(published) ?? published,
      }));
      const shown: Idea["runs"][number]["changes"] =
        main && saved?.trust !== "trusted"
          ? []
          : changes.map((change) => ({ ...change, merged: wasMerged(tx, change.url) }));
      if (change_ref && (!main || saved?.trust === "trusted"))
        shown.push({ url: change_ref, merged: wasMerged(tx, change_ref) });
      const removed =
        !saved ||
        saved.facts.spaceReleasedAt !== undefined ||
        saved.spaceFreedAt !== undefined ||
        removedFiles(tx, saved);
      return { id: run_id, state: saved?.state, removed, changes: shown };
    });
  let column: Idea["column"] = "approved";
  if (item.state === "suggested") column = "suggested";
  else if (item.state === "rejected") column = "rejected";
  else if (item.done_at !== undefined) column = "done";
  else if (runs.some(({ state, changes }) => changes.length > 0 || (state && unfinished(state))))
    column = "building";
  return { ...memoryView(tx, item, main), column, doneAt: item.done_at, runs };
}

export function ideaAnswers(tx: ReadTx, id: KnowledgeId, limit?: number) {
  return tx
    .table("idea_answers")
    .find({ item_id: id })
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map(({ id, version, verdict, sentence, at }) => ({ id, version, verdict, sentence, at }));
}

type IdeaActions = Extract<Action, "knowledge.ideas" | `knowledge.idea_${string}`>;

export const makeIdeas: Make<Pick<Handles<"knowledge">, IdeaActions>> = (
  { store, clock, vault },
  all,
) => ({
  async "knowledge.ideas"(who, { project }) {
    return store.read((tx) => {
      if (!allowed(tx, who, "knowledge.ideas")) return denied();
      if (project && !projectOf(tx, project))
        return refuse("not_found", "There is no such project.");
      return ok(
        tx
          .table("knowledge_items")
          .find({ project_id: project, kind: "idea" })
          .filter(
            (item) =>
              item.state !== "retired" &&
              visibleMemory(who, item) &&
              !tx.table("knowledge_proposals").get(item.id),
          )
          .map((item) => view(tx, item, who.entry === "main_agent")),
      );
    });
  },
  async "knowledge.idea_start"(who, { id, pipeline, inputs, version, confirmWaiting }, request) {
    const started = store.change((tx) => {
      if (!allowed(tx, who, "knowledge.idea_start")) return denied();
      const startKey = startKeyOf("idea", who, request);
      const existed = tx.table("start_requests").get(startKey);
      const item = ideaOf(tx, id);
      const target = tx.table("pipelines").get(pipeline);
      if (!existed) {
        if (!item) return missing();
        if (item.state !== "in_use") return needsApproval();
        if (item.done_at !== undefined)
          return refuse("invalid", "Take back Done before starting another run.");
        if (
          !target ||
          !projectOf(tx, target.project) ||
          (item.project_id && item.project_id !== target.project)
        )
          return refuse("not_found", "Choose a pipeline in this idea's project.");
      }
      const result = startRun(
        tx,
        clock,
        all(),
        { pipeline, inputs, startKey, idea: id, confirmWaiting, ...byOwner(who) },
        undefined,
        version,
      );
      if (result.ok && !existed && item) audit(tx, clock, who, "knowledge.idea_start", item);
      return result;
    });
    if (started.ok) reached("server.start_saved");
    return started;
  },
  async "knowledge.idea_link"(who, { id, run, change, published }) {
    return store.change((tx) => {
      if (!allowed(tx, who, "knowledge.idea_link")) return denied();
      const item = ideaOf(tx, id);
      const table = tx.table("idea_runs");
      const row = table.get(run);
      if (!item || row?.item_id !== id) return missing();
      const address = change ? changeAddress(tx, change) : undefined;
      if (change && !address)
        return refuse("invalid", "Enter a GitHub pull request or GitLab merge request address.");
      if (published !== undefined) {
        if (!row.published_refs?.includes(published)) return missing();
        const edits = new Map(row.change_edits);
        if (address && address !== published) edits.set(published, address);
        else edits.delete(published);
        table.replace(row, { ...row, change_edits: [...edits] });
      } else table.replace(row, { ...row, change_ref: address });
      audit(tx, clock, who, "knowledge.idea_link", item);
      return ok(null);
    });
  },
  async "knowledge.idea_done"(who, { id, done }) {
    return store.change((tx) => {
      if (!allowed(tx, who, "knowledge.idea_done")) return denied();
      const item = ideaOf(tx, id);
      if (!item) return missing();
      if (done === (item.done_at !== undefined)) return ok(null);
      if (done && item.state !== "in_use") return needsApproval();
      tx.table("knowledge_items").replace(item, {
        ...item,
        done_at: done ? clock.now() : undefined,
      });
      audit(tx, clock, who, "knowledge.idea_done", item);
      return ok(null);
    });
  },
  async "knowledge.idea_answer"(who, { id, verdict, sentence }) {
    return store.change((tx) => {
      if (!allowed(tx, who, "knowledge.idea_answer")) return denied();
      const item = ideaOf(tx, id);
      if (!item) return missing();
      if (item.done_at === undefined) return refuse("invalid", "Mark the idea done first.");
      if (containsKnowledgeSecret(sentence, knownSecretIn(tx, vault)))
        return refuse("invalid", "The answer may contain a secret.");
      tx.table("idea_answers").add({
        id: clock.newId(),
        item_id: id,
        version: item.version,
        verdict,
        sentence,
        at: clock.now(),
      });
      audit(tx, clock, who, "knowledge.idea_answer", item);
      return ok(null);
    });
  },
  async "knowledge.idea_compare"(who, { id, pipeline, days }) {
    return store.read((tx) => {
      if (!allowed(tx, who, "knowledge.idea_compare")) return denied();
      const item = ideaOf(tx, id);
      if (!item) return missing();
      const done = item.done_at;
      if (done === undefined) return refuse("invalid", "Mark the idea done first.");
      const chosen = tx.table("pipelines").get(pipeline);
      if (
        !chosen ||
        chosen.removedAt !== undefined ||
        !projectOf(tx, chosen.project) ||
        (item.project_id && item.project_id !== chosen.project)
      )
        return refuse("not_found", "Choose a pipeline in this idea's project.");
      if (!tx.ideaNumbers) return refuse("unavailable", "Run comparison is unavailable.");
      const comparedMs = Math.min(days * 24 * 60 * 60_000, Math.max(0, clock.now() - done));
      const before = tx.ideaNumbers(pipeline, done - comparedMs, done);
      const after = tx.ideaNumbers(pipeline, done, done + comparedMs);
      return ok({ before, after, enough: before.runs >= 5 && after.runs >= 5, comparedMs });
    });
  },
});
