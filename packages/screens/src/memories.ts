import type { Operations } from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import { type KnowledgeKind, type Memory, type MemoryBasis, type MemoryDetail, type MemoryText, mayMoveMemory, type Problem, type ProjectId } from "@runvo/core";
import { box } from "./box";

export const memoryFields = ({ title, appliesWhen, body }: MemoryText): MemoryText => ({ title, appliesWhen, body });
export const memoryBasis = ({ id, version }: Memory): MemoryBasis => ({ id, version });

type Review = {
  selected: MemoryBasis[];
  editing?: { basis: MemoryBasis; text: MemoryText };
  rejecting?: MemoryBasis[];
  reason: string;
  problems: Problem[];
  busy: boolean;
};

export function openMemoryReview(client: Client) {
  const state = box<Review>({ selected: [], reason: "", problems: [], busy: false });
  const update = (patch: Partial<Review>) => state.set({ ...state.now(), ...patch });
  const clear = () => update({ selected: [], editing: undefined, rejecting: undefined, reason: "" });
  return {
    ...state,
    clear,
    reconcile(items: Memory[]) {
      const current = ({ id, version }: MemoryBasis) => items.some((item) => item.id === id && item.version === version);
      const { selected, editing, rejecting } = state.now();
      update({
        selected: selected.filter(current),
        editing: editing && current(editing.basis) ? editing : undefined,
        rejecting: rejecting?.every(current) ? rejecting : undefined,
      });
    },
    select(memory: Memory, checked: boolean) {
      const selected = state.now().selected.filter(({ id }) => id !== memory.id);
      update({ selected: checked ? [...selected, memoryBasis(memory)] : selected });
    },
    edit(memory?: Memory) {
      update({ editing: memory && { basis: memoryBasis(memory), text: memoryFields(memory) } });
    },
    type(text: MemoryText) {
      const { editing } = state.now();
      if (editing) update({ editing: { ...editing, text } });
    },
    reject(rejecting?: MemoryBasis[]) {
      update({ rejecting, reason: "" });
    },
    reason(reason: string) {
      update({ reason });
    },
    async decide(items: MemoryBasis[], decision: "approve" | "reject", edit?: MemoryText) {
      if (state.now().busy) return false;
      const { reason } = state.now();
      update({ busy: true, problems: [] });
      try {
        const result = await client.call("knowledge.decide", { items, decision, ...(edit && { edit }), ...(decision === "reject" && reason && { reason }) });
        if (result.ok || result.problems.some(({ code }) => code === "changed_meanwhile" || code === "not_found")) clear();
        if (!result.ok) update({ problems: result.problems });
        return result.ok;
      } finally {
        update({ busy: false });
      }
    },
  };
}

type Draft = { text: MemoryText; project: ProjectId | null; kind: KnowledgeKind; topic: string; memory?: MemoryDetail };

export const editableMemory = (memory: MemoryDetail): Draft => ({ text: memoryFields(memory), project: memory.project, kind: memory.kind, topic: memory.topic ?? "", memory });
export const memoryScopes = <P extends { id: ProjectId }>(scopes: P[], draft: Draft): P[] => scopes.filter(({ id }) => mayMoveMemory(draft.memory?.project ?? null, id));
export type KnowledgeFilters = Omit<Operations["knowledge.search"]["in"], "project" | "global" | "state"> & { state?: Exclude<Memory["state"], "suggested"> };

type SearchResults = Loaded<Operations["knowledge.search"]["out"]>;
type ConnectionSearch = Pick<KnowledgeFilters, "words" | "next"> & { results: SearchResults };
const scope = (project: ProjectId | null) => (project ? { project } : { global: true as const });

type Memories = {
  items: SearchResults;
  connection?: ConnectionSearch;
  draftTopics?: SearchResults;
  picked?: MemoryDetail;
  draft?: Draft;
  busy: boolean;
  problems: Problem[];
};

export function openMemories(client: Client, project?: ProjectId) {
  const state = box<Memories>({ items: { is: "loading" }, busy: false, problems: [] });
  let closed = false;
  const update = (patch: Partial<Memories>) => {
    if (!closed) state.set({ ...state.now(), ...patch });
  };
  let stopPage: (() => void) | undefined;
  let stopConnection: (() => void) | undefined;
  let stopTopics: (() => void) | undefined;
  function watch(input: Operations["knowledge.search"]["in"], read: (results: SearchResults) => void) {
    const list = client.watch("knowledge.search", input);
    const update = () => read(list.now());
    const off = list.changed(update);
    update();
    return () => {
      off();
      list.close();
    };
  }
  function searchConnection(filters?: Pick<KnowledgeFilters, "words" | "next">) {
    stopConnection?.();
    stopConnection = undefined;
    const entry = state.now().picked;
    if (closed || !entry || !filters) return update({ connection: undefined });
    stopConnection = watch({ ...filters, ...scope(entry.project), state: "in_use" }, (results) => update({ connection: { ...filters, results } }));
  }
  function edit(draft?: Draft) {
    const previous = state.now().draft;
    update({ draft });
    if (previous?.project === draft?.project) return;
    stopTopics?.();
    stopTopics = undefined;
    update({ draftTopics: undefined });
    if (!closed && draft && draft.project !== (project ?? null)) {
      stopTopics = watch(scope(draft.project), (draftTopics) => update({ draftTopics }));
    }
  }
  async function work<T>(job: () => Promise<T>) {
    if (state.now().busy) return;
    update({ busy: true, problems: [] });
    try {
      return await job();
    } finally {
      update({ busy: false });
    }
  }
  async function readEntry(id: Memory["id"]) {
    const result = await client.call("knowledge.get", { id });
    if (result.ok) {
      edit();
      update({ picked: result.value });
    } else update({ problems: result.problems });
  }
  return {
    now: state.now,
    changed: state.changed,
    close() {
      closed = true;
      stopPage?.();
      stopConnection?.();
      stopTopics?.();
    },
    page(filters: KnowledgeFilters) {
      if (closed) return;
      stopPage?.();
      stopPage = watch({ ...filters, ...scope(project ?? null) }, (items) => update({ items }));
    },
    add() {
      searchConnection();
      update({ picked: undefined });
      edit({ text: { title: "", appliesWhen: "", body: "" }, project: project ?? null, kind: "lesson", topic: "" });
    },
    edit,
    searchConnection,
    show: (id: Memory["id"]) =>
      work(() => {
        searchConnection();
        return readEntry(id);
      }),
    save: ({ memory, project, text, kind, topic }: Draft, restore?: number) =>
      work(async () => {
        const result = await client.call("knowledge.save", { project, entry: text, kind, topic, ...(memory && { id: memory.id, basedOn: memory.version }), ...(restore !== undefined && { restore }) });
        if (!result.ok) return update({ problems: result.problems });
        edit();
        update({ picked: undefined });
      }),
    decide: (memory: MemoryDetail, decision: "still_true" | "retire") =>
      work(async () => {
        const result = await client.call("knowledge.decide", { items: [memoryBasis(memory)], decision });
        if (result.ok) await readEntry(memory.id);
        else update({ problems: result.problems });
      }),
    link: (input: Operations["knowledge.link"]["in"]) =>
      work(async () => {
        const result = await client.call("knowledge.link", input);
        if (result.ok) await readEntry(input.from);
        else update({ problems: result.problems });
        return result.ok;
      }),
  };
}
