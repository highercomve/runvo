import { type Compiled, type ModelList, modelLevels, ok, refuse } from "@runvo/core";
import type { AgentCatalog, ReadTx } from "@runvo/ports";
import type { Agents, Make } from "../interfaces";
import { unfinishedRuns } from "../runs/change";
import { changed } from "../system";
import { checkModelChoices } from "./steps";

type Lists = Pick<
  Agents,
  "agent.model_lists" | "agent.save_model_list" | "agent.delete_model_list"
>;

export function modelListOf(tx: ReadTx, name: string): ModelList | undefined {
  const row = tx.table("model_lists").get(name);
  if (row && !row.deleted)
    return {
      name: row.id,
      levels: row.levels,
      version: row.version,
      ...(row.onLimit && { onLimit: row.onLimit }),
    };
}

/** Copies named lists into the executable steps. The YAML keeps the names. */
export function copyModelLists(tx: ReadTx, compiled: Compiled, agents: AgentCatalog | undefined) {
  const copies = new Map<string, ModelList>();
  const resolved = new Map<string, Compiled["steps"][number]["step"]>();
  for (const entry of compiled.steps) {
    const { step, repair } = entry;
    if (step.type !== "agent") continue;
    if (step.other_maker_than && !step.pick_from)
      return refuse("invalid", "Use other_maker_than with a model list.", {
        step: step.id,
        field: "other_maker_than",
      });
    const field = repair ? "fix.pick_from" : "pick_from";
    if (Array.isArray(step.pick_from)) {
      const allowed = checkModelChoices(step.pick_from, agents, repair?.of ?? step.id, field, tx);
      if (!allowed.ok) return allowed;
    }
    if (typeof step.pick_from !== "string") continue;
    const found = copies.get(step.pick_from) ?? modelListOf(tx, step.pick_from);
    if (!found)
      return refuse("invalid", `There is no model list named "${step.pick_from}".`, {
        step: repair?.of ?? step.id,
        field,
      });
    const allowed = checkModelChoices(found.levels, agents, repair?.of ?? step.id, field);
    if (!allowed.ok) return allowed;
    copies.set(found.name, found);
    const complete = {
      ...step,
      pick_from: found.levels,
      ...(found.onLimit && { on_limit: found.onLimit }),
    };
    entry.step = complete;
    resolved.set(step.id, complete);
  }
  const resolve = (step: Compiled["steps"][number]["step"]) => resolved.get(step.id) ?? step;
  if (resolved.size)
    compiled.pipeline = {
      ...compiled.pipeline,
      steps: compiled.pipeline.steps.map((item) =>
        "parallel" in item ? { ...item, parallel: item.parallel.map(resolve) } : resolve(item),
      ),
    };
  return ok([...copies.values()]);
}

export const makeModelLists: Make<Lists> = ({ store, clock, agents }) => {
  function used(tx: ReadTx, name: string) {
    const uses = (pipeline: string, version: number) =>
      tx
        .table("pipeline_versions")
        .get(`${pipeline}/${version}`)
        ?.modelLists?.some((list) => list.name === name);
    return (
      tx
        .table("pipelines")
        .find()
        .some((row) => row.removedAt === undefined && uses(row.id, row.version)) ||
      unfinishedRuns(tx).some((run) => uses(run.pipeline, run.version)) ||
      tx
        .table("start_requests")
        .find({ state: "checking" })
        .some((start) => uses(start.pipeline, start.version)) ||
      tx
        .table("saved_agents")
        .find()
        .some(
          (row) =>
            !row.deleted &&
            tx
              .table("saved_agent_versions")
              .find({ name: row.id })
              .some(({ definition }) => definition.pick_from === name),
        )
    );
  }
  return {
    async "agent.model_lists"() {
      return ok(
        store.read((tx) =>
          tx
            .table("model_lists")
            .find()
            .flatMap(({ id, deleted, levels, version, onLimit }) =>
              deleted ? [] : [{ name: id, levels, version, ...(onLimit && { onLimit }) }],
            ),
        ),
      );
    },
    async "agent.save_model_list"(who, { name, levels, basedOn, onLimit }) {
      const parsed = modelLevels.safeParse(levels);
      if (!parsed.success)
        return refuse("invalid", parsed.error.issues[0]?.message ?? "Check the model choices.");
      const allowed = checkModelChoices(parsed.data, agents, name, "levels");
      if (!allowed.ok) return allowed;
      return store.change((tx) => {
        const table = tx.table("model_lists");
        const before = table.get(name);
        if (basedOn === undefined && before && !before.deleted)
          return refuse(
            "invalid",
            `A model list named "${name}" already exists. Choose another name.`,
          );
        if ((before?.deleted ? undefined : before?.version) !== basedOn)
          return refuse(
            "changed_meanwhile",
            who.key?.may === "use_everything"
              ? `This model list is now version ${before?.version ?? 0}. Read it again before saving.`
              : "This model list changed meanwhile. Open it again.",
          );
        const version = (before?.version ?? 0) + 1;
        const row = { id: name, levels: parsed.data, version, ...(onLimit && { onLimit }) };
        if (before) table.replace(before, row);
        else table.add(row);
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "agent.save_model_list",
          about: name,
          allowed: true,
        });
        changed(tx, clock.now(), "agents", who.actor);
        return ok({ name, levels: row.levels, version, ...(onLimit && { onLimit }) });
      });
    },
    async "agent.delete_model_list"(who, { name }) {
      return store.change((tx) => {
        const table = tx.table("model_lists");
        const before = table.get(name);
        if (!before || before.deleted) return refuse("not_found", "There is no such model list.");
        if (used(tx, name))
          return refuse("invalid", "A pipeline or saved agent still uses this model list.");
        table.replace(before, { ...before, deleted: true });
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "agent.delete_model_list",
          about: name,
          allowed: true,
        });
        changed(tx, clock.now(), "agents", who.actor);
        return ok(null);
      });
    },
  };
};
