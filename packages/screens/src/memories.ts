import type { Operations } from "@runvo/api";
import { type Client, DownloadRefused, type Loaded } from "@runvo/client";
import {
  type KnowledgeKind,
  type Memory,
  type MemoryBasis,
  type MemoryDetail,
  type MemoryText,
  mayMoveMemory,
  type Problem,
  type ProjectId,
} from "@runvo/core";
import { box } from "./box";

export const memoryFields = ({ title, appliesWhen, body }: MemoryText): MemoryText => ({
  title,
  appliesWhen,
  body,
});

export const memoryBasis = ({ id, version }: Memory): MemoryBasis => ({ id, version });

export const canSelectSuggestion = (memory: Memory) => !memory.fromInternet && !memory.proposal;

const onPage = (selected: MemoryBasis[], items: Memory[]) =>
  selected.filter(({ id }) => items.some((item) => item.id === id));

const choose = (selected: MemoryBasis[], memory: Memory, checked: boolean) =>
  checked && !selected.some(({ id }) => id === memory.id)
    ? [...selected, memoryBasis(memory)]
    : checked
      ? selected
      : selected.filter(({ id }) => id !== memory.id);

type Review = {
  selected: MemoryBasis[];
  editing?: { basis: MemoryBasis; text: MemoryText; action?: string };
  rejecting?: MemoryBasis[];
  reason: string;
  problems: Problem[];
  busy: boolean;
};

export function openMemoryReview(client: Client) {
  const state = box<Review>({ selected: [], reason: "", problems: [], busy: false });
  const update = (patch: Partial<Review>) => state.set({ ...state.now(), ...patch });
  const clear = () =>
    update({ selected: [], editing: undefined, rejecting: undefined, reason: "" });
  return {
    ...state,
    clear,
    reconcile(items: Memory[]) {
      const { selected, editing, rejecting } = state.now();
      const remaining = rejecting && onPage(rejecting, items);
      update({
        selected: onPage(selected, items.filter(canSelectSuggestion)),
        editing:
          editing &&
          items.some(
            (item) => item.id === editing.basis.id && item.proposal?.action === editing.action,
          )
            ? editing
            : undefined,
        rejecting: remaining?.length ? remaining : undefined,
      });
    },
    select(memory: Memory, checked: boolean) {
      if (canSelectSuggestion(memory))
        update({ selected: choose(state.now().selected, memory, checked) });
    },
    selectAll(items: Memory[]) {
      const eligible = items.filter(canSelectSuggestion);
      const project = eligible[0]?.project;
      update({
        selected: eligible
          .filter((item) => item.project === project)
          .reduce(
            (selected, memory) => choose(selected, memory, true),
            onPage(state.now().selected, eligible),
          ),
      });
    },
    edit(memory?: Memory) {
      update({
        editing: memory && {
          basis: memoryBasis(memory),
          text: memoryFields(memory),
          action: memory.proposal?.action,
        },
      });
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
    async decide(
      items: MemoryBasis[],
      decision: "approve" | "reject" | "keep" | "retire",
      edit?: MemoryText,
    ) {
      if (state.now().busy) return false;
      const { reason } = state.now();
      update({ busy: true, problems: [] });
      try {
        const result = await client.call("knowledge.decide", {
          items,
          decision,
          ...(edit && { edit }),
          ...(decision === "reject" && reason && { reason }),
        });
        if (
          result.ok ||
          result.problems.some(({ code }) => code === "changed_meanwhile" || code === "not_found")
        )
          clear();
        if (!result.ok) update({ problems: result.problems });
        return result.ok;
      } finally {
        update({ busy: false });
      }
    },
  };
}

type Draft = {
  text: MemoryText;
  project: ProjectId | null;
  kind: KnowledgeKind;
  topic: string;
  memory?: MemoryDetail;
};

export const editableMemory = (memory: MemoryDetail): Draft => ({
  text: memoryFields(memory),
  project: memory.project,
  kind: memory.kind,
  topic: memory.topic ?? "",
  memory,
});

export const memoryScopes = <P extends { id: ProjectId }>(scopes: P[], draft: Draft): P[] =>
  scopes.filter(({ id }) => mayMoveMemory(draft.memory?.project ?? null, id));

export type KnowledgeFilters = Omit<
  Operations["knowledge.search"]["in"],
  "project" | "global" | "state"
> & { state?: Exclude<Memory["state"], "suggested"> };

type SearchResults = Loaded<Operations["knowledge.search"]["out"]>;
type ConnectionSearch = Pick<KnowledgeFilters, "words" | "next"> & { results: SearchResults };
const scope = (project: ProjectId | null) => (project ? { project } : { global: true as const });

type Memories = {
  items: SearchResults;
  selected: MemoryBasis[];
  connection?: ConnectionSearch;
  draftTopics?: SearchResults;
  picked?: MemoryDetail;
  draft?: Draft;
  busy: boolean;
  problems: Problem[];
};

export function openMemories(client: Client, project?: ProjectId) {
  const state = box<Memories>({
    items: { is: "loading" },
    selected: [],
    busy: false,
    problems: [],
  });
  let closed = false;
  const update = (patch: Partial<Memories>) => {
    if (!closed) state.set({ ...state.now(), ...patch });
  };
  let stopPage: (() => void) | undefined;
  let stopConnection: (() => void) | undefined;
  let stopTopics: (() => void) | undefined;
  function watch(
    input: Operations["knowledge.search"]["in"],
    read: (results: SearchResults) => void,
  ) {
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
    stopConnection = watch({ ...filters, ...scope(entry.project), state: "in_use" }, (results) =>
      update({ connection: { ...filters, results } }),
    );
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
      update({ selected: [] });
      stopPage = watch({ ...filters, ...scope(project ?? null) }, (items) => {
        const eligible =
          items.is === "ready"
            ? items.value.items.filter((item) =>
                filters.unused ? item.state === "in_use" : item.state === "still_true",
              )
            : [];
        update({ items, selected: onPage(state.now().selected, eligible) });
      });
    },
    add() {
      searchConnection();
      update({ picked: undefined });
      edit({
        text: { title: "", appliesWhen: "", body: "" },
        project: project ?? null,
        kind: "lesson",
        topic: "",
      });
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
        const result = await client.call("knowledge.save", {
          project,
          entry: text,
          kind,
          topic,
          ...(memory && { id: memory.id, basedOn: memory.version }),
          ...(restore !== undefined && { restore }),
        });
        if (!result.ok) return update({ problems: result.problems });
        edit();
        update({ picked: undefined });
      }),
    select(memory: Memory, checked: boolean) {
      update({ selected: choose(state.now().selected, memory, checked) });
    },
    decide: (
      items: MemoryBasis[],
      decision: "approve" | "reject" | "still_true" | "retire" | "restore",
      reason?: string,
    ) =>
      work(async () => {
        const result = await client.call("knowledge.decide", { items, decision, reason });
        update({ selected: [] });
        const picked = state.now().picked;
        if (picked && items.some(({ id }) => id === picked.id)) await readEntry(picked.id);
        if (!result.ok) update({ problems: result.problems });
      }),
    download: (
      includeArchived: boolean,
      save: (parts: AsyncIterable<Uint8Array>) => Promise<void>,
    ) =>
      work(async () => {
        try {
          await save(
            await client.transfers.downloadKnowledge({ project: project ?? null, includeArchived }),
          );
        } catch (error) {
          update({
            problems:
              error instanceof DownloadRefused
                ? error.problems
                : [{ code: "unavailable", text: "The knowledge download could not be completed." }],
          });
        }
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
