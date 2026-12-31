import type * as api from "@runvo/api";
import {
  agentStep,
  approvalStep,
  inputRule,
  interaction as interactionSchema,
  pipeline,
} from "@runvo/core";
import type { Field } from "./interfaces";

type Description = {
  name: string;
  label: string;
  help: string;
  kind: Field["kind"];
  inGroup: string;
};

const describe = (
  name: string,
  label: string,
  kind: Field["kind"],
  inGroup: string,
  help = "",
): Description => ({ name, label, kind, inGroup, help });

export const pipelineFields = [
  describe("name", "Name", "text", "Pipeline"),
  // biome-ignore lint/suspicious/noTemplateCurlyInString: refers to pipeline YAML syntax
  describe(
    "title",
    "Runs are called",
    "text",
    "Pipeline",
    "For example, #${{ inputs.number }} ${{ steps.fetch.output.title }}.",
  ),
  describe("inputs", "Inputs", "inputs", "Pipeline", "For example, a required branch name."),
  describe("workspace.connection", "Connection", "text", "Workspace"),
  describe("workspace.repo", "Repository", "text", "Workspace"),
  describe("workspace.ref", "Branch, tag or commit", "text", "Workspace", "For example, main."),
  describe(
    "concurrency.key",
    "Only one at a time for",
    "text",
    "Concurrency",
    "For example, use an input such as a pull request URL.",
  ),
  describe(
    "concurrency.on_conflict",
    "If already running",
    "choice",
    "Concurrency",
    "Choose what happens when this key is already in use.",
  ),
];

export const common = [
  describe("id", "Name", "text", "What it does"),
  describe(
    "when",
    "Only if",
    "condition",
    "When it runs",
    "For example, steps.review.status = succeeded.",
  ),
];

const working = [
  describe("timeout", "Stop after", "text", "When it runs", "For example, 10m."),
  describe("retry", "Try again", "number", "When it runs"),
  describe("continue_on_error", "Go on if this fails", "switch", "When it runs"),
  describe(
    "env",
    "Values",
    "pairs",
    "Tools and secrets",
    "For example, BRANCH from inputs.branch.",
  ),
  describe("secrets", "Secrets", "list", "Tools and secrets"),
  describe("tools", "Command-line tools", "list", "Tools and secrets"),
  describe(
    "workspace",
    "Works without files",
    "switch",
    "Limits and files",
    "Use this when the step needs no project files.",
  ),
  describe("publish", "Pass files on", "switch", "Limits and files"),
  describe("network", "Internet sites", "list", "Limits and files", "For example, github.com."),
  describe("resources.cpu", "CPU", "number", "Limits and files"),
  describe("resources.memory", "Memory", "text", "Limits and files", "For example, 512mb."),
];

const interaction = [
  describe(
    "interaction.permissions",
    "Commands and file changes",
    "choice",
    "When it needs you",
    "Ask before each command or file change.",
  ),
  describe("interaction.timeout", "Wait at most", "text", "When it needs you", "For example, 24h."),
  describe("interaction.on_timeout", "If you do not answer", "choice", "When it needs you"),
  describe("interaction.notify", "Tell me on", "list", "When it needs you"),
];

export const agentFields = [
  describe(
    "prompt",
    "Task",
    "code",
    "What it does",
    "Use results of earlier steps with the insert button.",
  ),
  describe("pick_from", "Model", "model-pick", "What it does"),
  describe("other_maker_than", "Not the same CLI as step", "choice", "What it does"),
  describe("agent", "Agent", "choice", "What it does"),
  describe("use", "Saved agent", "choice", "What it does"),
  describe("model", "Model", "choice", "What it does"),
  describe("effort", "Effort", "choice", "What it does"),
  describe("output_schema", "Answer as fields", "code", "What it does"),
  describe(
    "knowledge",
    "Knowledge",
    "choice",
    "Knowledge and tools",
    "Read is the default. Suggest lets the agent send entries and changes for your review.",
  ),
  describe("max_tool_calls", "Tool calls at most", "number", "Limits and files"),
  describe("interactive", "Stays open", "switch", "When it needs you"),
  ...working,
  ...interaction,
];

export const scriptFields = [
  describe("run", "Commands", "code", "What it does"),
  describe("image", "Image", "text", "What it does"),
  describe(
    "replay_safe",
    "Safe to run twice",
    "switch",
    "When it runs",
    "It may run again after a crash.",
  ),
  ...working,
];

export const approvalFields = [
  describe("message", "Question", "code", "What it asks"),
  describe("show", "Show the results of", "list", "What it asks"),
  describe(
    "on_reject",
    "If you reject",
    "choice",
    "What it asks",
    "When rejection continues, a later step should check this approval's answer.",
  ),
  describe(
    "on_expire",
    "If no one answers in time",
    "choice",
    "What it asks",
    "When expiry continues, a later step that needs permission must check for approval.",
  ),
  ...interaction.filter(
    (field) => field.name !== "interaction.permissions" && field.name !== "interaction.on_timeout",
  ),
];

export const groupFields = [
  describe("when", "Only if", "condition", "When it runs"),
  describe("fail_fast", "Stop others if one fails", "switch", "When it runs"),
];

export const fixFields = [
  describe("fix", "Let an AI fix a failure", "switch", "Repair failed checks"),
  describe("fix.pick_from", "Model", "model-pick", "Repair failed checks"),
  describe("fix.other_maker_than", "Not the same CLI as step", "choice", "Repair failed checks"),
  describe("fix.agent", "Agent", "choice", "Repair failed checks"),
  describe("fix.use", "Saved agent", "choice", "Repair failed checks"),
  describe("fix.model", "Model", "choice", "Repair failed checks"),
  describe("fix.effort", "Effort", "choice", "Repair failed checks"),
  describe("fix.rounds", "Rounds", "number", "Repair failed checks"),
  describe("fix.prompt", "Extra instructions", "code", "Repair failed checks"),
];

const labels: Record<string, string> = {
  cancel_previous: "Stop the older run",
  queue: "Wait in line",
  skip: "Skip the new one",
  allow: "Allow",
  ask: "Ask me",
  fail: "Fail",
  continue: "Continue",
  off: "Off",
  read: "Read",
  suggest: "Read and suggest",
  string: "Text",
  number: "Number",
  boolean: "Yes or no",
};

const asChoices = (options: readonly string[]): api.Choice[] =>
  options.map((id) => ({ id, name: labels[id] ?? id }));

export function fixedChoices(name: string): api.Choice[] | undefined {
  switch (name) {
    case "concurrency.on_conflict":
      return asChoices(pipeline.shape.concurrency.unwrap().shape.on_conflict.options);
    case "interaction.permissions":
      return asChoices(interactionSchema.shape.permissions.unwrap().options);
    case "interaction.on_timeout":
      return asChoices(interactionSchema.shape.on_timeout.unwrap().options);
    case "on_reject":
      return asChoices(approvalStep.shape.on_reject.unwrap().options);
    case "on_expire":
      return asChoices(approvalStep.shape.on_expire.unwrap().options);
    case "knowledge":
      return asChoices(agentStep.shape.knowledge.unwrap().options);
    case "inputs":
      return asChoices(inputRule.shape.type.options);
    default:
      return undefined;
  }
}
