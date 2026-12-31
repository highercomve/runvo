import type { Operations, PipelineView } from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import type { InputRule, PipelineId, ProjectId, Value } from "@runvo/core";
import { box } from "./box";

export type RunInputMapping = { mode: "default" | "fixed" | "run"; value: string };

export const canOmitRunInput = (rule: InputRule) => !rule.required || rule.default !== undefined;

export function runInputMappings(
  inputs: Record<string, Value | { from: string }> = {},
): Record<string, RunInputMapping> {
  return Object.fromEntries(
    Object.entries(inputs).map(([name, mapping]) => [
      name,
      typeof mapping === "object"
        ? { mode: "run", value: mapping.from }
        : { mode: "fixed", value: String(mapping) },
    ]),
  );
}

export function runBindings(
  mappings: Record<string, RunInputMapping>,
  rules: Record<string, InputRule>,
) {
  const entries: [string, Value | { from: string }][] = [];
  for (const [name, rule] of Object.entries(rules)) {
    const mapping = Object.hasOwn(mappings, name) ? mappings[name] : undefined;
    if (mapping?.mode === "run") entries.push([name, { from: mapping.value.trim() }]);
    if (mapping?.mode === "fixed") {
      const { value } = mapping;
      entries.push([
        name,
        rule.type === "number" ? Number(value) : rule.type === "boolean" ? value === "true" : value,
      ]);
    }
  }
  return Object.fromEntries(entries);
}

export function watchRunSources(
  client: Client,
  { project, pipeline }: { project: ProjectId; pipeline: PipelineId },
) {
  const state = box<Loaded<PipelineView[]>>({ is: "loading" });
  const pages = new Map<
    string | undefined,
    { now(): Loaded<Operations["pipeline.list"]["out"]>; close(): void }
  >();

  function refresh() {
    const used = new Set<string | undefined>();
    const found = new Map<PipelineId, PipelineView>();
    let next: string | undefined;
    let result: Loaded<PipelineView[]> = { is: "loading" };
    let old = false;
    do {
      const cursor = next;
      used.add(cursor);
      let page = pages.get(cursor);
      if (!page) {
        const watched = client.watch("pipeline.list", { project, next: cursor });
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
      const loaded = page.now();
      if (loaded.is !== "ready") {
        result = loaded;
        break;
      }
      old ||= loaded.old;
      for (const item of loaded.value.items) if (item.id !== pipeline) found.set(item.id, item);
      result = { is: "ready", value: [...found.values()], old };
      next = loaded.value.next;
    } while (next && !used.has(next));
    for (const [cursor, page] of pages) {
      if (used.has(cursor)) continue;
      page.close();
      pages.delete(cursor);
    }
    state.set(result);
  }

  refresh();
  return {
    ...state,
    close: () => {
      for (const page of pages.values()) page.close();
    },
  };
}
