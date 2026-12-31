import type { SavedAgentView } from "@runvo/api";
import {
  type AgentStep,
  type Caller,
  isBuiltInTool,
  ok,
  type Pipeline,
  parseDuration,
  pipelineText,
  refuse,
  type Step,
  stepName,
  withSavedAgent,
} from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import type { Agents, Make } from "../interfaces";
import { changed } from "../system";
import { modelListOf } from "./modelLists";
import { agentStepsOf, CALL_LIMIT, checkModelChoices, modelOffered } from "./steps";

type SavedAgents = Pick<
  Agents,
  "agent.saved" | "agent.save" | "agent.archive" | "agent.delete" | "agent.update_pipelines"
>;

type Copies = NonNullable<Row<"pipeline_versions">["savedAgents"]>;
const keyOf = (name: string, version: number) => `${name}@${version}`;
const missing = () => refuse("not_found", "There is no such saved agent.");

export function mapSteps(pipeline: Pipeline, map: (step: Step) => Step): Pipeline {
  return {
    ...pipeline,
    steps: pipeline.steps.map((item) =>
      "parallel" in item ? { ...item, parallel: item.parallel.map(map) } : map(item),
    ),
  };
}

export function checkAgentModel(
  tx: ReadTx,
  agents: Ports["agents"],
  step: AgentStep,
  ref?: string,
) {
  const at = { step: step.id, field: ref ? "use" : "model" };
  if (step.pick_from !== undefined) {
    if (step.agent !== undefined || step.model !== undefined || step.effort !== undefined)
      return refuse("invalid", "Use pick_from by itself, or choose a CLI, model and effort.", at);
    if (typeof step.pick_from === "string" && !modelListOf(tx, step.pick_from))
      return refuse("invalid", `There is no model list named "${step.pick_from}".`, {
        ...at,
        field: ref ? "use" : "pick_from",
      });
    return Array.isArray(step.pick_from)
      ? checkModelChoices(step.pick_from, agents, step.id, ref ? "use" : "pick_from", tx)
      : ok(null);
  }
  if (step.effort && !step.model) {
    return refuse(
      "invalid",
      ref
        ? `Choose a model for the effort set in "${ref}". Edit the saved agent or choose another version.`
        : "Choose a model before setting effort.",
      at,
    );
  }
  const login = tx
    .table("logins")
    .find({ agent: step.agent })
    .find((row) => !row.main);
  const offered =
    login && step.agent
      ? modelOffered(
          step,
          agents?.facts(step.agent).name ?? step.agent,
          login,
          "in the saved agent",
        )
      : ok(null);
  return offered.ok
    ? offered
    : {
        ok: false as const,
        problems: offered.problems.map((p) => ({
          ...p,
          at,
          text: ref
            ? `Saved agent "${ref}". ${p.text} Edit the saved agent or choose another version.`
            : p.text,
        })),
      };
}

export function resolveSavedAgents(tx: ReadTx, pipeline: Pipeline, before?: Copies) {
  const copies: Copies = {};
  const resolved = new Map<string, Step>();
  // YAML can rename steps. Keep at most the previous number of uses of each archived version.
  const previous = new Map<string, Copies[string]["version"][]>();
  for (const { name, version } of Object.values(before ?? {})) {
    const ref = keyOf(name, version.version);
    const retained = previous.get(ref) ?? [];
    retained.push(version);
    previous.set(ref, retained);
  }
  const resolve = (step: AgentStep, key: string) => {
    if (step.use === undefined) return ok(step);
    const saved = Object.hasOwn(copies, key) ? copies[key] : undefined;
    if (saved) return ok(withSavedAgent(step, saved.version.definition));
    const at = { step: step.id, field: "use" };
    const [name = "", number, ...extra] = step.use.split("@");
    const head = tx.table("saved_agents").get(name);
    if (!head || head.deleted)
      return refuse("not_found", `There is no saved agent named "${name}".`, at);
    if (!number || !/^[1-9][0-9]*$/.test(number) || extra.length) {
      return refuse(
        "invalid",
        `Choose an exact version of "${name}". The newest is ${keyOf(name, head.version)}.`,
        at,
      );
    }
    const retained = previous.get(step.use)?.pop();
    if (head.archived && !retained)
      return refuse("invalid", `Saved agent "${name}" is archived.`, at);
    const found = retained ?? tx.table("saved_agent_versions").get(step.use);
    if (!found) return refuse("not_found", `There is no saved agent version "${step.use}".`, at);
    const { version, purpose, definition } = found;
    const complete = withSavedAgent(step, definition);
    if (!complete.prompt)
      return refuse("invalid", "Add a prompt or choose a saved agent with instructions.", {
        ...at,
        field: "prompt",
      });
    if (step.max_tool_calls !== undefined) {
      const max = definition.max_tool_calls;
      if (max !== undefined && step.max_tool_calls >= max) {
        return refuse("invalid", `Set max_tool_calls lower than the saved limit of ${max}.`, {
          ...at,
          field: "max_tool_calls",
        });
      }
      if (max === undefined && step.max_tool_calls > CALL_LIMIT) {
        return refuse(
          "invalid",
          `Set max_tool_calls at or below the default limit of ${CALL_LIMIT}.`,
          { ...at, field: "max_tool_calls" },
        );
      }
    }
    copies[key] = { name, version: { version, purpose, definition } };
    return ok(complete);
  };
  for (const step of pipeline.steps.flatMap((item) =>
    "parallel" in item ? item.parallel : [item],
  )) {
    if (step.type !== "agent" || step.use === undefined) continue;
    const answer = resolve(step, step.id);
    if (!answer.ok) return answer;
    resolved.set(step.id, answer.value);
  }
  let problem: ReturnType<typeof resolve> | undefined;
  const withFixInstructions = <T extends Pipeline["steps"][number]>(item: T): T => {
    const fix = "fix" in item ? item.fix : undefined;
    if (!fix?.use || problem) return item;
    const { rounds: _rounds, ...settings } = fix;
    const answer = resolve(
      { ...settings, type: "agent", id: item.id, prompt: fix.prompt ?? "Repair failed checks." },
      item.id,
    );
    if (!answer.ok) {
      problem = answer;
      return item;
    }
    const instructions = copies[item.id]?.version.definition.instructions;
    return instructions
      ? {
          ...item,
          fix: { ...fix, prompt: [instructions, fix.prompt].filter(Boolean).join("\n\n") },
        }
      : item;
  };
  const steps = pipeline.steps.map((item) =>
    "parallel" in item
      ? withFixInstructions({
          ...item,
          parallel: item.parallel.map((step) => withFixInstructions(resolved.get(step.id) ?? step)),
        })
      : withFixInstructions(resolved.get(item.id) ?? item),
  );
  if (problem && !problem.ok) return problem;
  const checked = pipelineText.compile({ ...pipeline, steps });
  if (!checked.ok) return checked;
  for (const entry of checked.value.steps) {
    const { step, repair } = entry;
    if (!repair || step.type !== "agent" || step.use === undefined) continue;
    const answer = resolve(step, repair.of);
    if (!answer.ok) return answer;
    // The repair protocol supplies its own prompt and answer format.
    const complete = { ...answer.value, prompt: step.prompt, output_schema: step.output_schema };
    entry.step = complete;
    checked.value.pipeline.steps = checked.value.pipeline.steps.map((item) =>
      item.id === step.id ? complete : item,
    );
  }
  return ok({ compiled: checked.value, copies });
}

function pipelineUses(tx: ReadTx) {
  const uses = new Map<string, SavedAgentView["pipelines"]>();
  for (const row of tx.table("pipelines").find()) {
    if (row.removedAt !== undefined) continue;
    const entries = tx.table("pipeline_versions").get(`${row.id}/${row.version}`)?.savedAgents;
    const versions = new Map<string, Set<number>>();
    for (const { name, version } of Object.values(entries ?? {})) {
      const set = versions.get(name) ?? new Set<number>();
      set.add(version.version);
      versions.set(name, set);
    }
    for (const [name, set] of versions) {
      const rows = uses.get(name) ?? [];
      rows.push({
        id: row.id,
        project: row.project,
        name: row.name,
        version: row.version,
        uses: [...set].sort((a, b) => a - b),
      });
      uses.set(name, rows);
    }
  }
  return uses;
}

export const makeSavedAgents: Make<SavedAgents> = ({ store, clock, agents }, all) => {
  function audit(
    tx: Tx,
    who: Caller,
    action: "agent.save" | "agent.archive" | "agent.delete",
    name: string,
  ) {
    tx.table("audit").add({
      id: clock.newId(),
      at: clock.now(),
      by: who.actor,
      entry: who.entry,
      ...(who.key && { key: who.key.name }),
      action,
      about: name,
      allowed: true,
    });
    changed(tx, clock.now(), "agents", who.actor);
  }

  return {
    async "agent.saved"() {
      return store.read((tx) => {
        const uses = pipelineUses(tx);
        return ok(
          tx
            .table("saved_agents")
            .find()
            .filter((row) => !row.deleted)
            .map(({ id, archived }) => ({
              name: id,
              archived,
              versions: tx
                .table("saved_agent_versions")
                .find({ name: id })
                .sort((a, b) => b.version - a.version)
                .map(({ version, purpose, definition }) => ({ version, purpose, definition })),
              pipelines: uses.get(id) ?? [],
            })),
        );
      });
    },
    async "agent.save"(who, { name, basedOn, purpose, definition }) {
      if (!stepName.safeParse(name).success)
        return refuse("invalid", "Use a name like code-reviewer.");
      const { cli, instructions: _instructions, ...fields } = definition;
      const step: AgentStep = { type: "agent", id: name, agent: cli, ...fields };
      const allowed = agentStepsOf({ steps: [{ step, after: [] }] }, agents);
      if (!allowed.ok) return allowed;
      if (fields.timeout !== undefined && parseDuration(fields.timeout) === undefined)
        return refuse("invalid", 'Use a timeout like "30s" or "5m".');
      const tools = (fields.tools ?? []).map((ref) => (typeof ref === "string" ? ref : ref.use));
      if (new Set(tools).size !== tools.length)
        return refuse("invalid", "Name each command-line tool once.");
      return store.change((tx) => {
        for (const tool of tools)
          if (!isBuiltInTool(tool) && !tx.table("tool_definitions").get(tool)?.enabled)
            return refuse("invalid", `There is no enabled tool named "${tool}".`);
        const table = tx.table("saved_agents");
        const before = table.get(name);
        if (basedOn === undefined && before && !before.deleted)
          return refuse(
            "invalid",
            `A saved agent named "${name}" already exists. Choose another name.`,
          );
        if ((before?.deleted ? undefined : before?.version) !== basedOn)
          return refuse(
            "changed_meanwhile",
            who.key?.may === "use_everything"
              ? `This saved agent is now version ${before?.version ?? 0}. Read it again before saving.`
              : "This saved agent changed meanwhile. Open it again.",
          );
        if (before?.archived && !before.deleted)
          return refuse("invalid", "This saved agent is archived.");
        const offered = checkAgentModel(tx, agents, step);
        if (!offered.ok) return offered;
        const version = (before?.version ?? 0) + 1;
        const row = { id: name, version, archived: false };
        tx.table("saved_agent_versions").add({
          id: keyOf(name, version),
          name,
          version,
          purpose,
          definition,
        });
        if (before) table.replace(before, row);
        else table.add(row);
        audit(tx, who, "agent.save", name);
        return ok({ name, version });
      });
    },
    async "agent.archive"(who, { name }) {
      return store.change((tx) => {
        const table = tx.table("saved_agents");
        const row = table.get(name);
        if (!row || row.deleted) return missing();
        if (!row.archived) {
          table.replace(row, { ...row, archived: true });
          audit(tx, who, "agent.archive", name);
        }
        return ok(null);
      });
    },
    async "agent.delete"(who, { name }) {
      return store.change((tx) => {
        const table = tx.table("saved_agents");
        const row = table.get(name);
        if (!row || row.deleted) return missing();
        if (pipelineUses(tx).has(name))
          return refuse("invalid", "A pipeline still uses this saved agent. You can archive it.");
        const versions = tx.table("saved_agent_versions");
        for (const row of versions.find({ name })) versions.remove(row.id);
        // Keep the version number so this name cannot point old references at a different
        // definition.
        table.replace(row, { ...row, deleted: true });
        audit(tx, who, "agent.delete", name);
        return ok(null);
      });
    },
    async "agent.update_pipelines"(who, input) {
      return ok(
        input.pipelines.map(({ id, basedOn }) => {
          const result = all().pipelines.updateAgent(who, id, basedOn, input.name, input.version);
          if (!result.ok)
            store.change((tx) =>
              tx.table("audit").add({
                id: clock.newId(),
                at: clock.now(),
                by: who.actor,
                entry: who.entry,
                ...(who.key && { key: who.key.name }),
                action: "agent.update_pipelines",
                about: id,
                allowed: true,
              }),
            );
          return { id, result };
        }),
      );
    },
  };
};
