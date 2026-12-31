import {
  type AgentStep,
  type Compiled,
  type ModelLevels,
  ok,
  type Result,
  refuse,
} from "@runvo/core";
import type { AgentCatalog, ReadTx, Row } from "@runvo/ports";
import { schemaProblem } from "./schema";

export const CALL_LIMIT = 500;
export const callLimitOf = (step: AgentStep): number => step.max_tool_calls ?? CALL_LIMIT;

/** What an agent step may say in a pipeline, but nobody can do yet, or never. */
export function agentStepsOf(
  { steps }: Pick<Compiled, "steps">,
  agents: AgentCatalog | undefined,
): Result<null> {
  for (const { step } of steps) {
    if (step.type !== "agent") continue;
    const no = (text: string, field: string) =>
      refuse("unavailable", text, { step: step.id, field });
    if (step.use !== undefined)
      return no("Save this pipeline again to resolve its saved agent.", "use");
    if (step.interaction?.notify?.length)
      return no(
        "Questions of agents can't be sent to channels yet. They are in the Inbox.",
        "interaction.notify",
      );
    if (!agents) return no("Agents aren't available here.", "agent");
    if (!step.pick_from && (!step.agent || !agents.list().includes(step.agent)))
      return no(
        `There is no agent "${step.agent}". Use one of: ${agents.list().join(", ")}.`,
        "agent",
      );
    const problem = step.output_schema && schemaProblem(step.output_schema);
    if (problem) return refuse("invalid", problem, { step: step.id, field: "output_schema" });
  }
  return ok(null);
}

export function checkModelChoices(
  levels: ModelLevels,
  agents: AgentCatalog | undefined,
  step: string,
  field: string,
  tx?: ReadTx,
): Result<null> {
  const offered = agents?.list() ?? [];
  for (const choice of levels.flat()) {
    const { agent } = choice;
    if (!offered.includes(agent))
      return refuse("invalid", `There is no agent "${agent}".`, { step, field });
    const login = tx
      ?.table("logins")
      .find({ agent })
      .find((row) => !row.main);
    if (!login) continue;
    const model = modelOffered(choice, agents?.facts(agent).name ?? agent, login, "for that CLI");
    if (!model.ok)
      return {
        ok: false,
        problems: model.problems.map((problem) => ({ ...problem, at: { step, field } })),
      };
  }
  return ok(null);
}

/**
 * Whether the CLI still offers what the step asks for. Before its first list nobody knows, and the
 * CLI itself decides.
 */
export function modelOffered(
  { model, effort }: Pick<AgentStep, "model" | "effort">,
  name: string,
  login: Row<"logins">,
  where = "in the step",
): Result<null> {
  if (!login.models || !model) return ok(null);
  const found = login.models.find((item) => item.id === model);
  const choices = (items: string[]) =>
    items.length ? ` Choose one of these ${where}: ${items.join(", ")}.` : "";
  if (!found)
    return refuse(
      "unavailable",
      `${name} doesn't offer the model "${model}".${choices(login.models.map((item) => item.id))}`,
    );
  if (effort && !found.efforts?.includes(effort))
    return refuse(
      "unavailable",
      `The model "${model}" doesn't offer the effort "${effort}".${choices(found.efforts ?? [])}`,
    );
  return ok(null);
}
