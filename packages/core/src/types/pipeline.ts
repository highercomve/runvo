import { z } from "zod";
import type { Problem, Result } from "./base";
import { knowledgeMode } from "./later";
import { toolReference } from "./tools";

/** The name a step has in its pipeline, such as "checks". */
export const stepName = z
  .string()
  .regex(
    /^[a-z][a-z0-9_-]{0,39}$/,
    "a name of small letters, digits, - and _, starting with a letter",
  );

export type StepName = z.infer<typeof stepName>;
/** The agents that exist are named by their drivers, there is no list here. */
export type AgentName = string;
export const value = z.union([z.string(), z.number(), z.boolean()]);
export type Value = z.infer<typeof value>;
export const values = z.record(z.string(), value);

/** All lines must match. `steps.<id>.output.<field>`, `steps.<id>.status` or `inputs.<name>`. */
export const condition = z.record(
  z.string(),
  z.union([value, z.array(value).min(1), z.strictObject({ not: value })]),
);

export type Condition = z.infer<typeof condition>;

const common = { id: stepName, when: condition.optional() };

const working = {
  ...common,
  timeout: z.string().optional(),
  retry: z.int().min(0).max(10).optional(),
  env: z.record(z.string(), z.string()).optional(),
  secrets: z.array(z.string()).optional(),
  tools: z.array(toolReference).optional(),
  workspace: z.enum(["none", "read_only"]).optional(),
  continue_on_error: z.boolean().optional(),
  publish: z.boolean().optional(),
  network: z.array(z.string()).optional(),
  resources: z
    .strictObject({ cpu: z.number().positive().optional(), memory: z.string().optional() })
    .optional(),
};

export const interaction = z.strictObject({
  permissions: z.enum(["allow", "ask"]).optional(),
  timeout: z.string().optional(),
  on_timeout: z.enum(["fail", "continue"]).optional(),
  notify: z.array(z.string()).optional(),
});

export type Interaction = z.infer<typeof interaction>;

export const modelChoice = z.strictObject({
  agent: z.string().trim().min(1),
  model: z.string().trim().min(1),
  effort: z.string().trim().min(1).optional(),
});

export const modelChoiceKey = ({ agent, model, effort }: ModelChoice) =>
  JSON.stringify([agent, model, effort]);

export const modelLevels = z.array(z.array(modelChoice)).superRefine((levels, ctx) => {
  if (levels.every((level) => level.length === 0))
    ctx.addIssue({ code: "custom", message: "Add at least one model choice." });
  const seen = new Set<string>();
  levels.forEach((level, i) => {
    level.forEach((choice, j) => {
      const key = modelChoiceKey(choice);
      if (seen.has(key))
        ctx.addIssue({
          code: "custom",
          message: "List each model choice only once.",
          path: [i, j],
        });
      seen.add(key);
    });
  });
});

export type ModelChoice = z.infer<typeof modelChoice>;
export type ModelLevels = z.infer<typeof modelLevels>;
export const onModelLimit = z.enum(["wait", "next"]);
export type OnModelLimit = z.infer<typeof onModelLimit>;

export type ModelList = {
  name: string;
  levels: ModelLevels;
  version: number;
  onLimit?: OnModelLimit;
};

const pickFrom = z.union([stepName, modelLevels]).optional();

const fix = z.strictObject({
  agent: z.string().min(1).optional(),
  use: z.string().min(1).optional(),
  pick_from: pickFrom,
  other_maker_than: stepName.optional(),
  on_limit: onModelLimit.optional(),
  on_work_limit: z.enum(["ask", "fail"]).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  timeout: z.string().optional(),
  max_tool_calls: z.int().positive().optional(),
  prompt: z.string().optional(),
  rounds: z.int().min(1).max(3).optional(),
});

export type Fix = z.infer<typeof fix>;

export const reuseFiles = z
  .array(
    z
      .string()
      .min(1)
      .refine(
        (path) =>
          !path.startsWith("/") &&
          !path.includes("\\") &&
          !/\p{Cc}/u.test(path) &&
          path.split("/").every((part) => part && part !== ".."),
        "Use a workspace-relative file path or glob.",
      ),
  )
  .min(1, "Name at least one reuse file or pattern.");

export const scriptStep = z.strictObject({
  ...working,
  reuse: z.strictObject({ files: reuseFiles }).optional(),
  type: z.literal("script"),
  image: z.string().min(1),
  run: z.string().min(1),
  replay_safe: z.boolean().optional(),
  fix: fix.optional(),
});

export const agentStep = z.strictObject({
  ...working,
  type: z.literal("agent"),
  agent: z.string().optional(),
  use: z.string().optional(),
  pick_from: pickFrom,
  other_maker_than: stepName.optional(),
  on_limit: onModelLimit.optional(),
  on_work_limit: z.enum(["ask", "fail"]).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  prompt: z.string().min(1).optional(),
  output_schema: z.record(z.string(), z.unknown()).optional(),
  max_tool_calls: z.int().positive().optional(),
  interactive: z.boolean().optional(),
  interaction: interaction.optional(),
  knowledge: knowledgeMode.optional(),
});

export const savedAgentDefinition = z.strictObject({
  cli: z.string().min(1).optional(),
  pick_from: pickFrom,
  model: agentStep.shape.model,
  effort: agentStep.shape.effort,
  instructions: z.string().max(1_000_000).optional(),
  knowledge: agentStep.shape.knowledge,
  tools: agentStep.shape.tools,
  output_schema: agentStep.shape.output_schema,
  timeout: agentStep.shape.timeout,
  max_tool_calls: agentStep.shape.max_tool_calls,
});

export type SavedAgentDefinition = z.infer<typeof savedAgentDefinition>;

export type SavedAgentVersion = {
  version: number;
  purpose: string;
  definition: SavedAgentDefinition;
};

export const savedAgentFields = [
  "agent",
  "model",
  "effort",
  "pick_from",
  "tools",
  "output_schema",
  "interactive",
] as const;

export const approvalStep = z.strictObject({
  ...common,
  type: z.literal("approval"),
  message: z.string().min(1),
  show: z.array(z.string()).optional(),
  on_reject: z.enum(["fail", "continue"]).optional(),
  on_expire: z.enum(["fail", "continue"]).optional(),
  interaction: interaction.optional(),
});

export const step = z.discriminatedUnion("type", [scriptStep, agentStep, approvalStep]);
export type ScriptStep = z.infer<typeof scriptStep>;
export type AgentStep = z.infer<typeof agentStep>;
export type ApprovalStep = z.infer<typeof approvalStep>;
export type Step = z.infer<typeof step>;

export const group = z.strictObject({
  id: stepName,
  parallel: z.array(step).min(1),
  when: condition.optional(),
  fail_fast: z.boolean().optional(),
  fix: fix.optional(),
});

export type Group = z.infer<typeof group>;

export const inputRule = z.strictObject({
  type: z.enum(["string", "number", "boolean"]),
  required: z.boolean().optional(),
  default: value.optional(),
});

export type InputRule = z.infer<typeof inputRule>;

export const pipeline = z.strictObject({
  version: z.literal(1),
  name: z.string().min(1).max(100),
  /** What a run is called, as a template. */
  title: z
    .string()
    .min(1)
    .regex(/^[^\r\n]*$/, "Use one line.")
    .optional(),
  inputs: z.record(z.string(), inputRule).optional(),
  workspace: z
    .strictObject({ connection: z.string(), repo: z.string(), ref: z.string() })
    .optional(),
  concurrency: z
    .strictObject({ key: z.string(), on_conflict: z.enum(["cancel_previous", "queue", "skip"]) })
    .optional(),
  steps: z.array(z.union([step, group])).min(1),
});

export type Pipeline = z.infer<typeof pipeline>;

/** The checked form that the engine works with: every step with the steps it waits for. */
export type Compiled = {
  pipeline: Pipeline;
  steps: {
    step: Step;
    after: StepName[];
    group?: StepName;
    repair?: {
      of: StepName;
      round: number;
      checks: StepName[];
      prompt?: string;
      note?: string;
      manual?: true;
      savedAgentOf?: StepName;
    };
    recheck?: { of: StepName; round: number; original: StepName };
    fixResult?: StepName;
  }[];
};

/** What `${{ }}` and `when` can look up while a run goes on. */
export type Known = {
  inputs: Record<string, Value>;
  steps: Record<
    StepName,
    {
      status: "succeeded" | "failed" | "lost" | "skipped" | "couldnt_check";
      output: string;
      tolerated: boolean;
    }
  >;
};

/**
 * YAML in and out, and every check that needs no outside knowledge. The editor, the CLI and the
 * server give the same messages.
 */
export interface PipelineText {
  /** A draft allows missing agent choices so the editor can draw steps that still need them. */
  read(yaml: string, options?: { draft: true }): Result<Pipeline>;
  /** Keeps comments and order of `previous` where it can, and says which comments would be lost. */
  write(pipeline: Pipeline, previous?: string): { yaml: string; lostComments: string[] };
  compile(pipeline: Pipeline): Result<Compiled>;
  /** Checks given inputs against the pipeline's rules and fills in defaults. */
  inputs(pipeline: Pipeline, given: Record<string, Value>): Result<Record<string, Value>>;
  /** Replaces every `${{ }}`. */
  /** `empty` stands where a value is missing or empty. */
  fill(text: string, known: Known, empty?: string): Result<string>;
  /**
   * The same, but undefined as long as a value isn't there, or if its step failed or was skipped.
   */
  fillKnown(text: string, known: Known): string | undefined;
  /** `false`: skip. A missing field of a step that succeeded is a problem, not `false`. */
  matches(when: Condition, known: Known): Result<boolean>;
}

export type Place =
  { before: StepName } | { after: StepName } | { beside: StepName } | "first" | "last";

export type Edit =
  | { do: "add"; step: Step; at: Place }
  | { do: "move"; step: StepName; at: Place }
  | { do: "remove"; step: StepName }
  | { do: "rename"; step: StepName; to: StepName }
  | { do: "rename_input"; input: string; to: string }
  | { do: "change"; step: StepName; fields: Record<string, unknown> }
  | { do: "settings"; fields: Partial<Omit<Pipeline, "steps" | "version">> };

/**
 * Changes to a pipeline as plain steps. Used by drag and drop, by proposals of the main agent and
 * to show a difference.
 */
export interface PipelineEdit {
  apply(pipeline: Pipeline, edit: Edit): Result<Pipeline>;
  places(pipeline: Pipeline, step: StepName | "new"): Place[];
  difference(
    from: Pipeline,
    to: Pipeline,
  ): { step?: StepName; field: string; before: unknown; after: unknown }[];
}

export type { Problem };
