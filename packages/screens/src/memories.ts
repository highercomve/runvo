import type { Operations } from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import { type Memory, type MemoryBasis, type MemoryDetail, type MemoryText, mayMoveMemory, type Problem, type ProjectId } from "@runvo/core";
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

type Draft = { text: MemoryText; project: ProjectId | null; memory?: MemoryDetail };

export const editableMemory = (memory: MemoryDetail): Draft => ({ text: memoryFields(memory), project: memory.project, memory });
export const memoryScopes = <P extends { id: ProjectId }>(scopes: P[], draft: Draft): P[] => scopes.filter(({ id }) => mayMoveMemory(draft.memory?.project ?? null, id));

type Memories = {
  items: Loaded<Operations["knowledge.search"]["out"]>;
  next?: string;
  picked?: MemoryDetail;
  draft?: Draft;
  remove: boolean;
  busy: boolean;
  problems: Problem[];
};

export function openMemories(client: Client, project?: ProjectId) {
  const state = box<Memories>({ items: { is: "loading" }, remove: false, busy: false, problems: [] });
  let closed = false;
  const update = (patch: Partial<Memories>) => {
    if (!closed) state.set({ ...state.now(), ...patch });
  };
  function watch(next?: string) {
    const list = client.watch("knowledge.search", { ...(project ? { project } : { global: true }), next });
    const read = () => update({ items: list.now(), next });
    const stop = list.changed(read);
    read();
    return () => {
      stop();
      list.close();
    };
  }
  let stop = watch();
  function page(next?: string) {
    if (closed) return;
    stop();
    stop = watch(next);
  }
  async function work(job: () => Promise<void>) {
    if (state.now().busy) return;
    update({ busy: true, problems: [] });
    try {
      await job();
    } finally {
      update({ busy: false });
    }
  }
  return {
    now: state.now,
    changed: state.changed,
    close() {
      closed = true;
      stop();
    },
    page,
    add: () => update({ picked: undefined, remove: false, draft: { text: { title: "", appliesWhen: "", body: "" }, project: project ?? null } }),
    edit: (draft?: Draft) => update({ draft }),
    confirmRemove: (remove: boolean) => update({ remove }),
    show: (id: Memory["id"]) =>
      work(async () => {
        const result = await client.call("knowledge.get", { id });
        if (result.ok) update({ picked: result.value, draft: undefined, remove: false });
        else update({ problems: result.problems });
      }),
    save: ({ memory, project, text }: Draft, restore?: number) =>
      work(async () => {
        const result = await client.call("knowledge.save", { project, entry: text, ...(memory && { id: memory.id, basedOn: memory.version }), ...(restore !== undefined && { restore }) });
        if (!result.ok) return update({ problems: result.problems });
        update({ draft: undefined, picked: undefined });
        page();
      }),
    retire: (memory: MemoryDetail) =>
      work(async () => {
        const result = await client.call("knowledge.decide", { items: [memoryBasis(memory)], decision: "retire" });
        if (result.ok) update({ picked: undefined, remove: false });
        else update({ problems: result.problems });
      }),
  };
}
