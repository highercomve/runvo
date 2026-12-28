import { createHash } from "node:crypto";
import {
  type Action,
  type Attempt,
  accessRules,
  agentRequests,
  type Caller,
  containsMemorySecret,
  id,
  MEMORY_LIMIT,
  type Memory,
  type MemorySnapshot,
  type MemoryText,
  mayMoveMemory,
  maySuggest,
  memoryIndex,
  memoryMarkdown,
  memoryMove,
  memoryPath,
  memoryScopeFull,
  memoryText,
  ok,
  type ProjectId,
  REQUEST_LIMIT,
  refuse,
  requestsFull,
  sameSuggestion,
} from "@runvo/core";
import type { Backend, Clock, ReadTx, Row, ShimEvent, Tx } from "@runvo/ports";
import type { Handles, Make } from "../interfaces";
import { projectOf } from "../projects";

type Item = Row<"knowledge_items">;
type Version = Row<"knowledge_versions">;
const key = (id: string, version: number) => `${id}/${version}`;
const missing = () => refuse("not_found", "There is no such memory.");
const changed = () => refuse("changed_meanwhile", "A memory changed. Open it again before deciding.");
const full = () => refuse("invalid", "This scope already has 200 memories in use.");
const versionOf = (tx: ReadTx, id: string, version: number) => {
  const row = tx.table("knowledge_versions").get(key(id, version));
  if (!row) throw new Error("A saved memory version is missing.");
  return row;
};
const textOf = ({ title, applies_when, body }: Version): MemoryText => ({ title, appliesWhen: applies_when, body });
const audit = (tx: Tx, clock: Clock, who: Caller, action: Action | "knowledge.suggest", item: Item) => {
  tx.table("audit").add({ id: clock.newId(), at: clock.now(), by: who.actor, entry: who.entry, action, about: item.id, allowed: true });
  tx.events.add({ at: clock.now(), about: {}, is: "changed", data: { what: "knowledge" } });
};

function view(tx: ReadTx, item: Item): Memory {
  const first = versionOf(tx, item.id, 1);
  const reason = item.state === "rejected" ? tx.table("knowledge_decisions").find({ item_id: item.id, decision: "reject" }, { limit: 1 })[0]?.reason : undefined;
  return {
    id: item.id,
    project: item.project_id,
    state: item.state,
    kind: item.kind,
    version: item.version,
    ...textOf(versionOf(tx, item.id, item.version)),
    ...(first.run_id && first.step_id && { origin: { run: first.run_id, step: first.step_id } }),
    ...(reason !== undefined && { reason }),
  };
}

function addVersion(tx: Tx, clock: Clock, item: Item, text: MemoryText, actor: Version["actor"], origin?: Memory["origin"]) {
  tx.table("knowledge_versions").add({
    id: key(item.id, item.version),
    item_id: item.id,
    version: item.version,
    title: text.title,
    applies_when: text.appliesWhen,
    body: text.body,
    actor,
    created_at: clock.now(),
    ...(origin && { run_id: origin.run, step_id: origin.step }),
  });
}

function count(tx: ReadTx, project_id: ProjectId | null) {
  return tx.table("knowledge_items").find({ project_id, state: "in_use" }, { limit: MEMORY_LIMIT }).length;
}

const filesOf = (entries: (MemoryText & Pick<Memory, "id" | "project">)[]) => entries.map((entry) => ({ path: memoryPath(entry), text: memoryMarkdown(entry) }));

export function memorySnapshot(tx: ReadTx, project: ProjectId): MemorySnapshot | undefined {
  const entries = [project, null]
    .flatMap((project_id) => tx.table("knowledge_items").find({ project_id, state: "in_use" }))
    .sort((a, b) => (b.confirmed_at ?? b.created_at) - (a.confirmed_at ?? a.created_at) || b.id.localeCompare(a.id))
    .map((item) => ({ id: item.id, project: item.project_id, version: item.version, ...textOf(versionOf(tx, item.id, item.version)) }));
  if (!entries.length) return;
  const hash = createHash("sha256")
    .update(JSON.stringify(filesOf(entries)))
    .digest("hex");
  return { hash, index: memoryIndex(entries), entries: entries.map(({ id, project, version, title }) => ({ id, project, version, title })) };
}

export function launchMemories(tx: ReadTx, snapshot: MemorySnapshot | undefined): Parameters<Backend["launch"]>[0]["memories"] {
  if (!snapshot?.entries.length) return;
  const files = filesOf(snapshot.entries.map((entry) => ({ ...entry, ...textOf(versionOf(tx, entry.id, entry.version)) })));
  return { hash: snapshot.hash, files };
}

export function memoryRequests(tx: ReadTx, attempt: Attempt) {
  const items = tx.table("knowledge_items").find({ attempt_id: attempt.id });
  return { open: items.filter(({ state }) => state === "suggested").length, all: items.length };
}

export function saveSuggestion(
  tx: Tx,
  clock: Clock,
  row: Row<"executions">,
  run: Row<"runs">,
  attempt: Attempt,
  event: Extract<ShimEvent, { is: "remember" }>,
  known: (text: string) => boolean,
): string | undefined {
  if (tx.table("knowledge_items").get(event.call)) return;
  const step = run.facts.compiled.steps.find(({ step }) => step.id === attempt.step)?.step;
  if (!row.remember || step?.type !== "agent" || !maySuggest(step.knowledge, run.trust)) return "This step can't suggest memories.";
  const parsed = memoryText.safeParse(event.text);
  if (!parsed.success) return "The memory needs a title, one line about when it applies, and a short body.";
  const text = parsed.data;
  if (containsMemorySecret(text, known)) return "The memory may contain a secret.";
  const project = run.project;
  if (!projectOf(tx, project)) return "This memory belongs to a deleted project.";
  const matches = (state: "in_use" | "rejected" | "suggested", project_id: ProjectId | null = project) =>
    tx
      .table("knowledge_items")
      .find({ project_id, state })
      .some((item) => sameSuggestion(textOf(versionOf(tx, item.id, item.version)), text));
  if (matches("rejected")) return "You already rejected this memory.";
  if (matches("in_use") || matches("in_use", null)) return "This memory is already in use.";
  if (matches("suggested")) return "This memory is already in the Inbox.";
  const memories = memoryRequests(tx, attempt);
  const requests = agentRequests(attempt.agent);
  if (requestsFull(memories.open + requests.open, memories.all + requests.all)) return "This attempt has reached its request limit.";
  if (tx.table("knowledge_items").find({ project_id: project, state: "suggested" }, { limit: REQUEST_LIMIT.open }).length >= REQUEST_LIMIT.open)
    return "This project already has 20 open memory suggestions.";
  const item: Item = { id: event.call, kind: "lesson", project_id: project, state: "suggested", version: 1, created_at: clock.now(), attempt_id: attempt.id };
  const actor = { service: "app", id: row.id } as const;
  tx.table("knowledge_items").add(item);
  addVersion(tx, clock, item, text, actor, { run: run.id, step: row.step });
  audit(tx, clock, { actor, entry: "service" }, "knowledge.suggest", item);
}

export const makeKnowledge: Make<Handles<"knowledge">> = ({ store, clock }) => {
  const allowed = (tx: ReadTx, who: Caller, action: Action) => !who.key && accessRules.can(who, action, { owner: tx.table("users").find()[0]?.id }) === "yes";
  const denied = () => refuse("not_allowed", "Sign in as the owner to manage memories.");
  return {
    async "knowledge.search"(who, { project, global, state, next }) {
      return store.read((tx) => {
        if (!allowed(tx, who, "knowledge.search")) return denied();
        const table = tx.table("knowledge_items");
        const scope = global ? { project_id: null } : project ? { project_id: project } : {};
        const rows = (state ? [state] : (["in_use", "rejected"] as const))
          .flatMap((state) =>
            state === "suggested"
              ? table
                  .find({ ...scope, state })
                  .filter((item) => (!next || item.id < next) && (item.project_id === null || projectOf(tx, item.project_id)))
                  .slice(0, 51)
              : table.find({ ...scope, state }, { limit: 51, next }),
          )
          .sort((a, b) => b.id.localeCompare(a.id));
        return ok({ items: rows.slice(0, 50).map((item) => view(tx, item)), ...(rows.length > 50 && { next: rows[49]?.id }) });
      });
    },
    async "knowledge.get"(who, { id }) {
      return store.read((tx) => {
        if (!allowed(tx, who, "knowledge.get")) return denied();
        const item = tx.table("knowledge_items").get(id);
        if (!item) return missing();
        const versions = tx
          .table("knowledge_versions")
          .find({ item_id: id })
          .sort((a, b) => b.version - a.version);
        return ok({ ...view(tx, item), versions: versions.map((row) => ({ ...textOf(row), version: row.version, createdAt: row.created_at })) });
      });
    },
    async "knowledge.save"(who, { id: itemId, basedOn, project, entry, restore }) {
      return store.change((tx) => {
        if (!allowed(tx, who, "knowledge.save")) return denied();
        if (project && !projectOf(tx, project)) return refuse("not_found", "There is no such project.");
        const table = tx.table("knowledge_items");
        const before = itemId ? table.get(itemId) : undefined;
        if (itemId && !before) return missing();
        const move = restore ? "restore" : before && project !== before.project_id ? "move" : "edit";
        if (before && (before.version !== basedOn || !memoryMove(before.state, move))) return changed();
        if (before && !mayMoveMemory(before.project_id, project)) return refuse("invalid", "A private memory can stay in its project or be made global.");
        const earlier = restore && before ? tx.table("knowledge_versions").get(key(before.id, restore)) : undefined;
        if (restore && !earlier) return missing();
        if ((!before || before.project_id !== project) && memoryScopeFull(count(tx, project))) return full();
        const after: Item = before
          ? { ...before, version: before.version + 1, project_id: project, confirmed_at: clock.now() }
          : { id: id<"knowledge">().parse(clock.newId()), kind: "lesson", project_id: project, state: "in_use", version: 1, created_at: clock.now(), confirmed_at: clock.now() };
        if (before) table.replace(before, after);
        else table.add(after);
        addVersion(tx, clock, after, earlier ? textOf(earlier) : entry, who.actor);
        tx.table("knowledge_decisions").add({ id: clock.newId(), item_id: after.id, version: after.version, decision: before ? "edit" : "approve", actor: who.actor, at: clock.now() });
        audit(tx, clock, who, "knowledge.save", after);
        return ok(view(tx, after));
      });
    },
    async "knowledge.decide"(who, { items, decision, reason, edit }) {
      return store.change((tx) => {
        if (!allowed(tx, who, "knowledge.decide")) return denied();
        if (edit && (decision !== "approve" || items.length !== 1)) return refuse("invalid", "Edit and approve one memory at a time.");
        const table = tx.table("knowledge_items");
        const seen = new Set<string>();
        const adding = new Map<ProjectId | null, number>();
        const moves: { before: Item; after: Item }[] = [];
        for (const shown of items) {
          if (seen.has(shown.id)) return refuse("invalid", "Select each memory once.");
          seen.add(shown.id);
          const before = table.get(shown.id);
          if (!before || before.version !== shown.version) return changed();
          if (before.state === "suggested" && before.project_id && !projectOf(tx, before.project_id)) return changed();
          const state = memoryMove(before.state, decision);
          if (!state) return changed();
          if (state === "in_use") {
            const used = adding.get(before.project_id) ?? count(tx, before.project_id);
            if (memoryScopeFull(used)) return full();
            adding.set(before.project_id, used + 1);
          }
          moves.push({ before, after: { ...before, state, version: before.version + (edit ? 1 : 0), ...(state === "in_use" && { confirmed_at: clock.now() }) } });
        }
        for (const { before, after } of moves.filter(({ after }) => after.state === "rejected")) {
          const text = textOf(versionOf(tx, before.id, before.version));
          for (const item of table.find({ project_id: before.project_id, state: "suggested" })) {
            if (seen.has(item.id) || !sameSuggestion(text, textOf(versionOf(tx, item.id, item.version)))) continue;
            seen.add(item.id);
            moves.push({ before: item, after: { ...item, state: after.state } });
          }
        }
        for (const { before, after } of moves) {
          if (edit) addVersion(tx, clock, after, edit, who.actor);
          table.replace(before, after);
          tx.table("knowledge_decisions").add({ id: clock.newId(), item_id: after.id, version: after.version, decision, actor: who.actor, at: clock.now(), ...(reason !== undefined && { reason }) });
          audit(tx, clock, who, "knowledge.decide", after);
        }
        return ok(null);
      });
    },
    async "knowledge.link"() {
      return refuse("unavailable", "Memory links aren't available.");
    },
  };
};
