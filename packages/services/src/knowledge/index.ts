import { createHash } from "node:crypto";
import {
  type Action,
  type Attempt,
  accessRules,
  agentRequests,
  type Caller,
  containsMemorySecret,
  id,
  type KnowledgeDecision,
  knowledgeRelation,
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
import { ideaAnswers, makeIdeas } from "./ideas";

export type Item = Row<"knowledge_items">;
type Version = Row<"knowledge_versions">;
const key = (id: string, version: number) => `${id}/${version}`;
const missing = () => refuse("not_found", "There is no such entry.");
const changed = () => refuse("changed_meanwhile", "An entry changed. Open it again.");
const full = () => refuse("invalid", "This scope already has 200 entries in use.");
export const versionOf = (tx: ReadTx, id: string, version: number) => {
  const row = tx.table("knowledge_versions").get(key(id, version));
  if (!row) throw new Error("A saved memory version is missing.");
  return row;
};
export const textOf = ({ title, applies_when, body }: Version): MemoryText => ({ title, appliesWhen: applies_when, body });
export const audit = (tx: Tx, clock: Clock, who: Caller, action: Action | "knowledge.suggest", item: Item) => {
  tx.table("audit").add({ id: clock.newId(), at: clock.now(), by: who.actor, entry: who.entry, action, about: item.id, allowed: true });
  tx.events.add({ at: clock.now(), about: {}, is: "changed", data: { what: "knowledge" } });
};

export const sourcesOf = (tx: ReadTx, item: Item) => tx.table("knowledge_sources").find({ item_id: item.id, version: item.version }, { limit: 12 });
export function memoryView(tx: ReadTx, item: Item): Memory {
  const first = versionOf(tx, item.id, 1);
  const reason = item.state === "rejected" ? tx.table("knowledge_decisions").find({ item_id: item.id, decision: "reject" }, { limit: 1 })[0]?.reason : undefined;
  const proposal = tx.table("knowledge_proposals").get(item.id);
  const target = proposal && tx.table("knowledge_items").get(proposal.target_id);
  const other = proposal?.other_id && tx.table("knowledge_items").get(proposal.other_id);
  return {
    id: item.id,
    project: item.project_id,
    state: item.state,
    kind: item.kind,
    ...(item.topic && { topic: item.topic }),
    ...(item.from_internet && { fromInternet: true }),
    sources: sourcesOf(tx, item).map(({ kind, ref, at_commit: atCommit, quote }) => ({ kind, ref, atCommit, quote })),
    ...(proposal && {
      proposal: {
        action: proposal.action,
        reason: proposal.reason,
        before: textOf(versionOf(tx, proposal.target_id, proposal.target_version)),
        targetProject: target?.project_id,
        ...(other && proposal.other_version !== undefined && { otherTitle: versionOf(tx, other.id, proposal.other_version).title }),
      },
    }),
    version: item.version,
    ...textOf(versionOf(tx, item.id, item.version)),
    ...(first.run_id && first.step_id && { origin: { run: first.run_id, step: first.step_id } }),
    ...(reason !== undefined && { reason }),
    ...(first.reason && !proposal && { suggestionReason: first.reason }),
  };
}

export function addVersion(tx: Tx, clock: Clock, item: Item, text: MemoryText, actor: Version["actor"], origin?: Memory["origin"], reason?: string) {
  tx.table("knowledge_versions").add({
    id: key(item.id, item.version),
    item_id: item.id,
    version: item.version,
    title: text.title,
    applies_when: text.appliesWhen,
    body: text.body,
    actor,
    created_at: clock.now(),
    ...(reason && { reason }),
    ...(origin && { run_id: origin.run, step_id: origin.step }),
  });
}

export function count(tx: ReadTx, project_id: ProjectId | null) {
  return tx
    .table("knowledge_items")
    .find({ project_id, state: "in_use" })
    .filter(({ always_given }) => always_given !== 0).length;
}

function copySources(tx: Tx, clock: Clock, before: Item, after: Item) {
  for (const source of sourcesOf(tx, before)) tx.table("knowledge_sources").add({ ...source, id: clock.newId(), item_id: after.id, version: after.version });
}

type Proposal = Row<"knowledge_proposals">;
function proposalTarget(tx: ReadTx, proposal: Proposal) {
  const table = tx.table("knowledge_items");
  const target = table.get(proposal.target_id);
  const other = proposal.other_id && table.get(proposal.other_id);
  if (!target || target.version !== proposal.target_version || (proposal.other_id && (!other || other.version !== proposal.other_version || other.state !== "in_use"))) return;
  if (target.state !== (proposal.action === "confirm" ? "still_true" : "in_use")) return;
  return { target, other: other || undefined };
}

function decideEntry(tx: Tx, clock: Clock, who: Caller, decision: KnowledgeDecision | "edit", before: Item, after: Item, reason?: string) {
  tx.table("knowledge_items").replace(before, after);
  tx.table("knowledge_decisions").add({ id: clock.newId(), item_id: after.id, version: after.version, decision, actor: who.actor, at: clock.now(), ...(reason !== undefined && { reason }) });
  audit(tx, clock, who, "knowledge.decide", after);
}

function closeConfirmation(tx: Tx, before: Item) {
  if (before.state !== "still_true") return;
  for (const proposal of tx.table("knowledge_proposals").find({ target_id: before.id, action: "confirm" })) {
    const table = tx.table("knowledge_items");
    const item = table.get(proposal.id);
    if (item?.state === "suggested") table.replace(item, { ...item, state: "retired" });
  }
}

function applyProposal(tx: Tx, clock: Clock, who: Caller, item: Item, proposal: Proposal, target: Item, other: Item | undefined, approved: boolean) {
  const at = clock.now();
  const { action, reason } = proposal;
  if (action === "confirm") {
    decideEntry(tx, clock, who, approved ? "still_true" : "retire", target, { ...target, state: approved ? "in_use" : "retired", ...(approved && { confirmed_at: at }) }, reason);
    return;
  }
  if (!approved) return;
  if (action === "edit") {
    const after = { ...target, version: target.version + 1, confirmed_at: at };
    const proposed = versionOf(tx, item.id, item.version);
    addVersion(tx, clock, after, textOf(proposed), who.actor, proposed.run_id && proposed.step_id ? { run: proposed.run_id, step: proposed.step_id } : undefined, reason);
    copySources(tx, clock, target, after);
    decideEntry(tx, clock, who, "edit", target, after, reason);
  } else if (action === "wrong" || action === "double") {
    decideEntry(tx, clock, who, "retire", target, { ...target, state: "retired" }, reason);
  } else if (other && (action === "supports" || action === "contradicts" || action === "part_of" || action === "replaces")) {
    const links = tx.table("knowledge_links");
    const [from, to] = action === "replaces" ? [other, target] : [target, other];
    const id = `${from.id}/${to.id}/${action}`;
    if (!links.get(id)) links.add({ id, from_id: from.id, to_id: to.id, relation: action });
    if (action === "replaces") decideEntry(tx, clock, who, "retire", target, { ...target, state: "retired" }, reason);
  }
}

const filesOf = (entries: (MemoryText & Pick<Memory, "id" | "project">)[]) => entries.map((entry) => ({ path: memoryPath(entry), text: memoryMarkdown(entry) }));

export function memorySnapshot(tx: ReadTx, project: ProjectId, prior?: MemorySnapshot): MemorySnapshot | undefined {
  const retained = prior?.entries.filter(({ id }) => {
    const item = tx.table("knowledge_items").get(id);
    return item?.state === "in_use" && (item.project_id === null || item.project_id === project);
  });
  if (prior && retained?.length === prior.entries.length) return retained.length ? prior : undefined;
  const entries = retained
    ? retained.map((item) => ({ ...item, ...textOf(versionOf(tx, item.id, item.version)) }))
    : [project, null]
        .flatMap((project_id) =>
          tx
            .table("knowledge_items")
            .find({ project_id, state: "in_use" })
            .filter(({ always_given }) => always_given !== 0),
        )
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

export function suggestionsFull(tx: ReadTx, project: ProjectId) {
  const proposals = tx.table("knowledge_proposals");
  return (
    tx
      .table("knowledge_items")
      .find({ project_id: project, state: "suggested" })
      .filter(({ id }) => proposals.get(id)?.action !== "confirm").length >= REQUEST_LIMIT.open
  );
}

export function saveSuggestion(
  tx: Tx,
  clock: Clock,
  row: Row<"executions">,
  run: Row<"runs">,
  attempt: Attempt,
  event: Extract<ShimEvent, { is: "remember" }>,
  known: (text: string) => boolean,
  metadata?: { kind: Item["kind"]; topic: string; from_internet: number; always_given: number },
  reason?: string,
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
      .some((item) => !tx.table("knowledge_proposals").get(item.id) && sameSuggestion(textOf(versionOf(tx, item.id, item.version)), text));
  if (matches("rejected")) return "You already rejected this memory.";
  if (matches("in_use") || matches("in_use", null)) return "This memory is already in use.";
  if (matches("suggested")) return "This memory is already in the Inbox.";
  const memories = memoryRequests(tx, attempt);
  const requests = agentRequests(attempt.agent);
  if (requestsFull(memories.open + requests.open, memories.all + requests.all)) return "This attempt has reached its request limit.";
  if (suggestionsFull(tx, project)) return "This project already has 20 open memory suggestions.";
  const item: Item = { id: event.call, kind: "lesson", project_id: project, state: "suggested", version: 1, created_at: clock.now(), attempt_id: attempt.id, ...metadata };
  const actor = { service: "app", id: row.id } as const;
  tx.table("knowledge_items").add(item);
  addVersion(tx, clock, item, text, actor, { run: run.id, step: row.step }, reason);
  audit(tx, clock, { actor, entry: "service" }, "knowledge.suggest", item);
}

export const allowed = (tx: ReadTx, who: Caller, action: Action) => !who.key && accessRules.can(who, action, { owner: tx.table("users").find()[0]?.id }) === "yes";
export const denied = () => refuse("not_allowed", "Sign in as the owner to manage knowledge.");

export const makeKnowledge: Make<Handles<"knowledge">> = (ports, all) => {
  const { store, clock } = ports;
  return {
    ...makeIdeas(ports, all),
    async "knowledge.search"(who, { project, global, state, next, words, kind, topic }) {
      return store.read((tx) => {
        if (!allowed(tx, who, "knowledge.search")) return denied();
        const table = tx.table("knowledge_items");
        const project_id = global ? null : project;
        const proposals = tx.table("knowledge_proposals");
        const limit = 51;
        const rows =
          state !== "suggested" && tx.searchKnowledge
            ? tx.searchKnowledge({ words: words ?? "", kind, topic, owner: { project: project_id, state, next }, limit })
            : words
              ? []
              : table
                  .find({ project_id, kind, state })
                  .filter(
                    (item) =>
                      (!next || item.id < next) &&
                      (topic === undefined || item.topic?.toLowerCase() === topic.toLowerCase()) &&
                      (state === "suggested" ? item.project_id === null || projectOf(tx, item.project_id) : item.state !== "suggested" && !proposals.get(item.id)),
                  )
                  .slice(0, limit);
        const counts = new Map<string, number>();
        if (state !== "suggested") {
          for (const item of table.find({ project_id })) {
            const { topic, state } = item;
            if (!topic || state === "suggested" || (state !== "in_use" && proposals.get(item.id))) continue;
            counts.set(topic, (counts.get(topic) ?? 0) + Number(state === "in_use"));
          }
        }
        const topics = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([topic, count]) => ({ topic, count }));
        return ok({ items: rows.slice(0, 50).map((item) => memoryView(tx, item)), topics, ...(rows.length > 50 && { next: rows[49]?.id }) });
      });
    },
    async "knowledge.get"(who, { id }) {
      return store.read((tx) => {
        if (!allowed(tx, who, "knowledge.get")) return denied();
        const items = tx.table("knowledge_items");
        const item = items.get(id);
        if (!item) return missing();
        const links = tx.table("knowledge_links");
        const decisions = (id: Item["id"]) =>
          tx
            .table("knowledge_decisions")
            .find({ item_id: id })
            .sort((a, b) => b.at - a.at)
            .map(({ id, version, decision, actor, at, reason }) => ({ id, version, decision, actor, at, reason }));
        const proposals = tx.table("knowledge_proposals");
        return ok({
          ...memoryView(tx, item),
          ...(item.kind === "idea" && { ideaAnswers: ideaAnswers(tx, id) }),
          sources: tx
            .table("knowledge_sources")
            .find({ item_id: id, version: item.version })
            .map(({ id, kind, ref, at_commit: atCommit, quote, seen_at: seenAt }) => ({ id, kind, ref, atCommit, quote, seenAt })),
          links: [...links.find({ from_id: id }), ...links.find({ to_id: id })].flatMap(({ from_id, to_id, relation }) => {
            const incoming = to_id === id;
            const related = items.get(incoming ? from_id : to_id);
            return related ? [{ id: related.id, title: versionOf(tx, related.id, related.version).title, relation, incoming }] : [];
          }),
          uses: tx
            .table("knowledge_uses")
            .find({ item_id: id })
            .sort((a, b) => b.at - a.at)
            .map(({ id, run_id: run, step_id: step, version, how, at, verdict, sentence }) => ({ id, run, step, version, how, at, verdict, sentence })),
          versions: tx
            .table("knowledge_versions")
            .find({ item_id: id })
            .sort((a, b) => b.version - a.version)
            .map((row) => ({ ...textOf(row), version: row.version, createdAt: row.created_at, actor: row.actor, run: row.run_id, step: row.step_id, reason: row.reason })),
          decisions: decisions(id),
          proposals: [...proposals.find({ target_id: id }), ...proposals.find({ other_id: id })]
            .flatMap((proposal) => {
              if (proposal.id === id) return [];
              const incoming = proposal.other_id === id;
              const version = incoming ? proposal.other_version : proposal.target_version;
              if (version === undefined) return [];
              const { actor, created_at: at } = versionOf(tx, proposal.id, 1);
              const related = incoming ? proposal.target_id : proposal.other_id;
              const relatedVersion = incoming ? proposal.target_version : proposal.other_version;
              const otherTitle = related && relatedVersion !== undefined ? versionOf(tx, related, relatedVersion).title : undefined;
              return [{ id: proposal.id, version, action: proposal.action, actor, at, reason: proposal.reason, otherTitle, decisions: decisions(proposal.id) }];
            })
            .sort((a, b) => b.at - a.at),
        });
      });
    },
    async "knowledge.save"(who, { id: itemId, basedOn, project, entry, restore, kind, topic }) {
      return store.change((tx) => {
        if (!allowed(tx, who, "knowledge.save")) return denied();
        if (project && !projectOf(tx, project)) return refuse("not_found", "There is no such project.");
        const table = tx.table("knowledge_items");
        const before = itemId ? table.get(itemId) : undefined;
        if (itemId && !before) return missing();
        const move = restore ? "restore" : before && project !== before.project_id ? "move" : "edit";
        if (before && (before.version !== basedOn || !memoryMove(before.state, move))) return changed();
        if (before && !mayMoveMemory(before.project_id, project)) return refuse("invalid", "A project entry can stay in its project or be made global.");
        const earlier = restore && before ? tx.table("knowledge_versions").get(key(before.id, restore)) : undefined;
        if (restore && !earlier) return missing();
        if ((!before || before.project_id !== project) && memoryScopeFull(count(tx, project))) return full();
        const after: Item = before
          ? { ...before, version: before.version + 1, project_id: project, state: "in_use", confirmed_at: clock.now() }
          : { id: id<"knowledge">().parse(clock.newId()), kind: "lesson", project_id: project, state: "in_use", version: 1, created_at: clock.now(), confirmed_at: clock.now() };
        if (kind !== undefined) after.kind = kind;
        if (topic !== undefined) after.topic = topic.trim();
        if (before) table.replace(before, after);
        else table.add(after);
        addVersion(tx, clock, after, earlier ? textOf(earlier) : entry, who.actor);
        if (before) {
          copySources(tx, clock, earlier ? { ...before, version: earlier.version } : before, after);
          closeConfirmation(tx, before);
        }
        tx.table("knowledge_decisions").add({ id: clock.newId(), item_id: after.id, version: after.version, decision: before ? "edit" : "approve", actor: who.actor, at: clock.now() });
        audit(tx, clock, who, "knowledge.save", after);
        return ok(memoryView(tx, after));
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
        const proposals: { item: Item; proposal: Proposal; target?: Item; other?: Item }[] = [];
        const touching = new Set<string>();
        const changing = new Set<string>();
        for (const shown of items) {
          if (seen.has(shown.id)) return refuse("invalid", "Select each memory once.");
          seen.add(shown.id);
          const before = table.get(shown.id);
          if (!before || before.version !== shown.version) return changed();
          if (before.state === "suggested" && before.project_id && !projectOf(tx, before.project_id)) return changed();
          const proposal = tx.table("knowledge_proposals").get(before.id);
          if (proposal) {
            if (before.state !== "suggested" || edit || (decision !== "approve" && decision !== "reject")) return changed();
            const basis = proposalTarget(tx, proposal);
            if (!basis && decision === "approve") return changed();
            if (basis && (decision === "approve" || proposal.action === "confirm")) {
              const affected = [basis.target.id, ...(basis.other ? [basis.other.id] : [])];
              const changesTarget = !["supports", "contradicts", "part_of"].includes(proposal.action);
              if (affected.some((id) => changing.has(id)) || (changesTarget && touching.has(basis.target.id))) return changed();
              for (const id of affected) touching.add(id);
              if (changesTarget) changing.add(basis.target.id);
            }
            proposals.push({ item: before, proposal, ...basis });
            continue;
          }
          const state = memoryMove(before.state, decision);
          if (!state) return changed();
          if (state === "in_use" && before.always_given !== 0) {
            const used = adding.get(before.project_id) ?? count(tx, before.project_id);
            if (memoryScopeFull(used)) return full();
            adding.set(before.project_id, used + 1);
          }
          moves.push({ before, after: { ...before, state, version: before.version + (edit ? 1 : 0), ...(state === "in_use" && { confirmed_at: clock.now() }) } });
        }
        for (const { before, after } of moves.filter(({ after }) => after.state === "rejected")) {
          const text = textOf(versionOf(tx, before.id, before.version));
          for (const item of table.find({ project_id: before.project_id, state: "suggested" })) {
            if (
              seen.has(item.id) ||
              tx.table("knowledge_proposals").get(item.id) ||
              tx.table("knowledge_proposals").get(before.id) ||
              !sameSuggestion(text, textOf(versionOf(tx, item.id, item.version)))
            )
              continue;
            seen.add(item.id);
            moves.push({ before: item, after: { ...item, state: after.state } });
          }
        }
        if (moves.some(({ before }) => touching.has(before.id))) return changed();
        for (const { before, after } of moves) {
          if (edit) {
            addVersion(tx, clock, after, edit, who.actor);
            copySources(tx, clock, before, after);
          }
          decideEntry(tx, clock, who, decision, before, after, reason);
          closeConfirmation(tx, before);
        }
        for (const { item, proposal, target, other } of proposals) {
          if (target) applyProposal(tx, clock, who, item, proposal, target, other, decision === "approve");
          decideEntry(tx, clock, who, decision, item, { ...item, state: decision === "approve" ? "retired" : "rejected" }, reason);
        }
        return ok(null);
      });
    },
    async "knowledge.link"(who, { from, to, how }) {
      return store.change((tx) => {
        if (!allowed(tx, who, "knowledge.link")) return denied();
        const relation = knowledgeRelation.safeParse(how);
        if (!relation.success || from === to) return refuse("invalid", "Choose a different entry and a connection.");
        const items = tx.table("knowledge_items");
        const first = items.get(from);
        const second = items.get(to);
        if (first?.state !== "in_use" || second?.state !== "in_use") return refuse("invalid", "Both entries must be in use.");
        if (first.project_id !== second.project_id) return refuse("invalid", "Both entries must be in the same scope.");
        const links = tx.table("knowledge_links");
        const id = `${from}/${to}/${relation.data}`;
        if (!links.get(id)) {
          links.add({ id, from_id: from, to_id: to, relation: relation.data });
          audit(tx, clock, who, "knowledge.link", first);
        }
        return ok(null);
      });
    },
  };
};
