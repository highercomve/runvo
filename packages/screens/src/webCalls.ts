import type { Operations, TriggerView } from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import type { PipelineId, Problem, ProjectId, Result } from "@runvo/core";
import { box } from "./box";

type Target = { project: ProjectId; pipeline: PipelineId };

export const openWebCalls = (client: Client, target: Target) =>
  openTriggerList(client, target, "http");

type State = {
  items: TriggerView[];
  loaded: boolean;
  more: boolean;
  saving: boolean;
  problems: Problem[];
};

export function openTriggerList(
  client: Client,
  target: Target,
  kind: "http" | "github" | "gitlab" | "run",
) {
  const state = box<State>({ items: [], loaded: false, more: false, saving: false, problems: [] });
  const pages = new Map<
    string | undefined,
    { now(): Loaded<Operations["trigger.list"]["out"]>; close(): void }
  >();
  let pageCount = 1;
  let problems: Problem[] = [];

  function refresh() {
    const items = new Map<string, TriggerView>();
    const used = new Set<string | undefined>();
    let next: string | undefined;
    let loaded = false;
    let pageProblems: Problem[] = [];
    for (let i = 0; i < pageCount; i++) {
      const cursor = next;
      if (used.has(cursor)) break;
      used.add(cursor);
      next = undefined;
      let page = pages.get(cursor);
      if (!page) {
        const watched = client.watch("trigger.list", { ...target, kind, next: cursor });
        const stop = watched.changed(refresh);
        page = {
          now: watched.now,
          close: () => {
            stop();
            watched.close();
          },
        };
        pages.set(cursor, page);
      }
      const result = page.now();
      if (result.is === "failed") pageProblems = result.problems;
      if (result.is !== "ready") break;
      loaded = true;
      for (const item of result.value.items)
        if (item.kind === kind && item.pipeline === target.pipeline) items.set(item.id, item);
      next = result.value.next;
      if (!next) break;
    }
    for (const [cursor, page] of pages) {
      if (used.has(cursor)) continue;
      page.close();
      pages.delete(cursor);
    }
    state.set({
      ...state.now(),
      items: [...items.values()],
      loaded,
      more: !!next,
      problems: [...pageProblems, ...problems],
    });
  }

  async function write<T>(call: () => Promise<Result<T>>) {
    state.set({ ...state.now(), saving: true, problems: [] });
    const result = await call();
    problems = result.ok ? [] : result.problems;
    state.set({ ...state.now(), saving: false, problems });
    return result;
  }

  refresh();
  return {
    now: state.now,
    changed: state.changed,
    more() {
      pageCount++;
      refresh();
    },
    save: (input: Operations["trigger.save"]["in"]) =>
      write(() => client.call("trigger.save", input)),
    async check(id: TriggerView["id"]) {
      const result = await write(() => client.call("trigger.check", { id }));
      if (result.ok)
        state.set({
          ...state.now(),
          items: state
            .now()
            .items.map((item) =>
              item.id === id ? { ...item, recovery: result.value.recovery } : item,
            ),
        });
    },
    acknowledgeGap: (id: TriggerView["id"], gap: { from: number; to: number }) =>
      write(() => client.call("trigger.ack_gap", { id, ...gap })),
    switch: (id: TriggerView["id"], on: boolean) =>
      write(() => client.call("trigger.switch", { id, on })),
    remove: (id: TriggerView["id"]) => write(() => client.call("trigger.delete", { id })),
    release: (id: string, start: boolean) =>
      write(() => client.call("start.release", { ids: [id], start })),
    close() {
      for (const page of pages.values()) page.close();
    },
  };
}
