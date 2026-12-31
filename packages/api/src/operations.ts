import { type Action, operationCatalog, runOwnerDecisions } from "@runvo/core";
import type { z } from "zod";
import {
  connectionPreparation,
  inputs,
  keyPreparation,
  operationChange,
  operationDescription,
  operationRead,
  operationSearch,
  programSettings,
  programTriggerSave,
  secretPreparation,
} from "./inputs";

export function isOperation(value: string): value is Action {
  return !value.startsWith("notification.desktop_") && Object.hasOwn(operationCatalog, value);
}

const areas: Record<string, string> = {
  agent: "agents models usage settings",
  chat: "chat conversations main agent",
  inbox: "inbox questions approvals permissions",
  knowledge: "knowledge learning memories",
  notification: "notifications telegram webhooks",
  person: "account keys password passkey",
  start: "start launch runs",
  system: "system settings audit backups space",
  trigger: "triggers schedules automation",
};

function decides(name: Action) {
  const { owner, handoff, ownerForSomeInputs } = operationCatalog[name];
  return owner || handoff ? "owner" : ownerForSomeInputs ? "key or owner" : "key";
}

export function findOperations(words = "", offset = 0) {
  const terms = words.toLowerCase().match(/[a-z\d]+/g) ?? [];
  const matching = Object.keys(operationCatalog)
    .filter(isOperation)
    .filter((name) => {
      const area = name.split(".")[0] ?? "";
      const text =
        `${name} ${operationCatalog[name].description} ${areas[area] ?? ""}`.toLowerCase();
      return terms.every((word) => text.includes(word));
    })
    .map((name) => {
      const { description, kind } = operationCatalog[name];
      return { name, description, kind, decides: decides(name) };
    });
  return {
    items: matching.slice(offset, offset + 40),
    ...(offset + 40 < matching.length && { nextOffset: offset + 40 }),
  };
}

const descriptions: Record<string, string> = {
  id: "ID of the target, as returned by its read or list operation.",
  project: "ID of the project.",
  pipeline: "ID of the pipeline.",
  run: "ID of the run.",
  execution: "Execution ID from the run steps.",
  attempt: "Attempt ID from the run steps.",
  login: "ID of the agent or tool login.",
  to: "ID of the destination.",
  basedOn:
    "Version or revision from the last read. Use trigger.list for a trigger revision and pipeline.get for savedInputsRevision.",
  basis: "Basis from the last read. Send it unchanged.",
  next: "Cursor from the last page.",
  before: "Cursor from the last page.",
  yaml: "The full pipeline YAML.",
  button: "Name of the run button from the run view.",
  values: "Input names and values. Use null to remove a saved set.",
  about: "What the new conversation is about.",
  account: "Command that prints the signed-in account.",
  action: "What to do with the pending chat message.",
  actions: "Repository event actions that can start this trigger.",
  activity: "ID of the activity shown in a chat message.",
  agent: "Agent provider, such as claude, codex or agy.",
  appliesWhen: "When this knowledge applies.",
  artifactsDays: "Days to retain run artifacts.",
  askAgain: "Refresh the available model choices from the provider.",
  authors: "Repository authors whose events can match.",
  baseBranch: "Branch used as the base for checkout or matching a pull request.",
  body: "Text of the knowledge entry.",
  branch: "Branch to check for project setup.",
  branchPrefix: "Prefix for branches created by the project pipelines.",
  branches: "Repository branch filters for this trigger.",
  browser: "Run endings that should send browser notifications.",
  browserAddress: "Address of the app on localhost inside the browser check step.",
  browserStart:
    "Command that installs what the app needs and starts it for the browser check. It runs in the Playwright image with Node and npm.",
  browserTry: "Try the app in a browser before merging.",
  browserTimeZone: "Browser time zone used when setting the backup schedule.",
  buildReviewers: "Three model choices for build reviews.",
  change: "Kind of link between this idea and the run.",
  checks: "Commands and images for checks run by the project pipelines.",
  choice: "Model and effort to use.",
  choices: "Preferences for the guided project setup.",
  cli: "Agent command-line options.",
  command: "Command to run.",
  commands: "Executable names supplied by this tool image.",
  commentBeginsWith: "Prefix required on a comment for it to match the trigger.",
  comments: "Include comments in the project footer.",
  commitEmail: "Email address for commits made by the project pipelines.",
  commitName: "Author name for commits made by the project pipelines.",
  connection: "Name of the saved repository connection.",
  credentials: "Select a saved secret or tool login by name.",
  days: "Number of days in the comparison window.",
  defaults: "Projects that should use this login by default.",
  definition: "Settings and instructions for the saved agent.",
  descriptions: "Include descriptions in the project footer.",
  device: "ID of the device receiving notifications.",
  done: "Whether the idea is marked done.",
  draft: "Initial message text for the new conversation.",
  draftCommands: "Commands to check before saving project setup.",
  echoInput: "Whether typed input is echoed by the custom tool terminal.",
  effort: "Reasoning effort supported by the selected model.",
  enabled: "Whether the tool is enabled.",
  endings: "Run outcomes that match or send notifications.",
  entry: "Title, applicability and body of the knowledge entry.",
  explanation: "ID of the failure explanation to act on.",
  stopReason: "Optional reason for stopping a run or step, up to 200 characters.",
  failedAttempt: "ID of the failed attempt to act on.",
  favorite: "Whether this model choice is a favorite.",
  files: "Skill files to save or IDs of files uploaded for a message.",
  filter: "Filters that repository events must match.",
  fixTrigger: "Set up a follow-up trigger to fix failed validations.",
  focus: "ID of the Inbox item to show.",
  frequency: "How often to make an automatic backup.",
  from: "Starting position, time or entry ID, depending on the operation.",
  global: "Search installation-wide knowledge.",
  group: "ID of the Inbox item whose group to list.",
  holdAfterMinutes: "Minutes to allow after the due time before holding a start.",
  home: "Home directory used by the tool in its container.",
  host: "Host the tool login is for.",
  hosts: "Network hosts the tool can reach.",
  hour: "Local hour of the scheduled backup.",
  ids: "IDs of held start requests to start or discard.",
  image: "Container image to run.",
  includeArchived: "Include archived knowledge entries in the export.",
  inputs: "Named input values or mappings for the pipeline.",
  install: "Command to install dependencies.",
  installFiles: "Files that determine when dependencies need reinstalling.",
  instructions: "Instructions to give the saved agent.",
  items: "Knowledge entry IDs and versions for the owner to review.",
  kind: "Type of entry, trigger or connection to use or filter by.",
  kinds: "Repository event kinds that can match the trigger.",
  knowledge: "Knowledge settings for the saved agent.",
  labels: "Labels used to filter repository events.",
  levels: "Model choices by usage level.",
  limitBytes: "Maximum total size in bytes for retained automatic backups.",
  location: "Path where the tool stores its login data.",
  logsDays: "Days to retain run logs.",
  main: "Start sign-in for the main agent account.",
  maxAgents: "Maximum number of concurrent agent steps.",
  maxScripts: "Maximum number of concurrent script steps.",
  max_tool_calls: "Maximum tool calls allowed for the saved agent.",
  may: "Access level to propose for the key.",
  memory: "Whether the generated pipeline uses knowledge.",
  merge: "Whether the generated pipeline may merge its changes.",
  message: "ID of the chat message.",
  method: "Start device sign-in or open a terminal for the owner to enter a token.",
  missed: "What to do when Runvo misses a scheduled time.",
  model: "Model ID supported by the selected agent.",
  modelList: "Name of the saved model list to use.",
  modelPickUsageLimit: "Usage threshold the model picker uses when selecting an account.",
  name: "Name to save, select or show to the owner.",
  nextModel: "Model choice to use for the next attempt.",
  note: "Text to save with the action.",
  notices: "Which run events to send to Telegram.",
  notifications: "Run endings to report through each notification channel.",
  now: "Send the message now.",
  on: "Whether to enable the setting or switch it off.",
  onLimit: "What to do when the selected model reaches a usage limit.",
  onboardingHidden: "Whether to hide the onboarding guide.",
  one: "Read a single activity entry.",
  output_schema: "JSON schema the agent output must follow.",
  overlap: "What to do when a previous scheduled run is still active.",
  ownNetwork: "Whether the webhook is on your own network.",
  ownerAccountId: "Numeric GitHub account ID to check for write access.",
  path: "Relative path of this skill file.",
  paths: "Map pipeline inputs to fields in the event payload.",
  pending: "Identify the checked tool image to show for owner review.",
  pick_from: "Saved model list used to pick a model.",
  pipelines: "Pipelines to generate, update or include in this setting.",
  projects: "Project IDs to include in the scope.",
  propose: "Propose permission to send pipeline changes for owner review.",
  protect: "Whether Telegram messages use protected content.",
  protectedPaths: "Paths the generated pipeline must leave alone.",
  published: "Whether the run published the change for this idea.",
  purpose: "What the saved agent is for.",
  readOnly: "Whether the check runs with read-only workspace access.",
  recovered: "List recovered held starts.",
  refresh: "Request current usage from the provider.",
  renews: "Whether the tool can renew its login.",
  repair: "Repair instructions for the failed step.",
  repos: "Repository URLs this project may use.",
  repository: "Repository URL or provider repository name.",
  restore: "Earlier knowledge version to copy into a new version.",
  revision: "Revision from the last read of the skill.",
  sameRepository: "Require the source and target runs to use the same repository.",
  saved: "Name of a saved set of pipeline inputs.",
  search: "Words to match in conversation titles.",
  sendAgain: "The owner may explicitly send a previous answer again.",
  sentence: "Short explanation of the verdict.",
  settings: "Configuration for the selected trigger or learning policy.",
  sign: "Whether to sign outgoing webhook requests.",
  size: "File size in bytes.",
  state: "Only include results in this state.",
  statusContext: "Name of the status check reported to GitHub.",
  step: "ID of the step in the run.",
  telegram: "Run endings that should send Telegram notifications.",
  template: "Template used to format the project footer.",
  text: "Text of the answer, file or message.",
  ticket: "ID from the completed tool image check.",
  time: "Local time for scheduled knowledge learning.",
  timeZone: "Time zone used for the backup schedule.",
  timeout: "Time limit for the saved agent.",
  title: "Title shown for the entry or conversation.",
  tool: "Tool name, such as gh or glab.",
  tools: "Tools available to the saved agent.",
  topic: "Knowledge topic to assign or search.",
  until: "Time in milliseconds since the Unix epoch when the pause ends.",
  unused: "Only include knowledge entries that have not been used.",
  use: "Saved agent reference to use as a base.",
  validationChecks: "Checks used to validate a pull request.",
  validationReviewers: "Models used to review a pull request.",
  validationTrigger: "Set up validation for matching pull request events.",
  variable: "Name of the environment variable that receives the login token in the terminal.",
  verdict: "Judgment recorded for an idea.",
  version: "Version number from the last read.",
  wait: "Wait for updated installation information.",
  why: "Reason the owner should consider the proposed pipeline change.",
  words: "Text to search for.",
  zone: "Time zone for the learning schedule.",
};

type Schema = z.core.JSONSchema.JSONSchema;

const operationDescriptions: Partial<Record<Action, Record<string, string>>> = {
  "run.log": { from: "Log line offset at which to begin." },
  "trigger.ack_gap": { from: "Start time of the gap to acknowledge, as returned by trigger.list." },
  "knowledge.link": { from: "ID of the source knowledge entry." },
  "person.make_key": {
    projects: 'Use "all" for every project or supply the chosen project IDs.',
    pipelines: "Optional pipeline IDs to narrow a read or run key.",
  },
};

function explain(schema: Schema, action: Action) {
  for (const [field, value] of Object.entries(schema.properties ?? {})) {
    if (typeof value === "boolean") continue;
    const description = operationDescriptions[action]?.[field] ?? descriptions[field];
    if (description) value.description ??= description;
    explain(value, action);
  }
  for (const item of [
    ...(schema.anyOf ?? []),
    ...(schema.oneOf ?? []),
    ...(schema.prefixItems ?? []),
    ...arrayItems(schema),
  ])
    if (typeof item !== "boolean") explain(item, action);
  return schema;
}

const arrayItems = (schema: Schema) =>
  Array.isArray(schema.items) ? schema.items : schema.items === undefined ? [] : [schema.items];

function example(schema: Schema | boolean, field = ""): unknown {
  if (typeof schema === "boolean") return undefined;
  const option = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  if (option) return example(option, field);
  if (schema.examples?.length) return schema.examples[0];
  if ("const" in schema) return schema.const;
  if (schema.enum?.length) return schema.enum[0];
  switch (schema.type) {
    case "object":
      return Object.fromEntries(
        (schema.required ?? []).map((key) => [key, example(schema.properties?.[key] ?? {}, key)]),
      );
    case "array":
      if (schema.prefixItems) return schema.prefixItems.map((item) => example(item));
      return Array.from({ length: schema.minItems ?? 0 }, () =>
        example(arrayItems(schema)[0] ?? {}),
      );
    case "boolean":
      return true;
    case "number":
    case "integer":
      return Math.max(schema.minimum ?? 0, 1);
    case "null":
      return null;
    default:
      if (schema.format === "uuid") return "01890000-0000-7000-8000-000000000001";
      if (field === "yaml")
        return "version: 1\nname: Hello\nsteps:\n  - id: hello\n    type: script\n    image: alpine:3.22\n    run: echo Hello";
      return "example";
  }
}

export function operationInputSchema(name: Action) {
  const { owner } = operationCatalog[name];
  const preparations: Partial<Record<Action, z.ZodType>> = {
    "person.make_key": keyPreparation,
    "person.revoke_key": inputs["person.revoke_key"],
    "secret.save": secretPreparation,
    "secret.delete": inputs["secret.delete"],
    "connection.save": connectionPreparation,
    "connection.delete": inputs["connection.delete"],
    "knowledge.decide": inputs["knowledge.decide"].pick({ items: true }).strip(),
    "inbox.permit": inputs["inbox.permit"].pick({ id: true }).strip(),
    "inbox.approve": inputs["inbox.approve"].pick({ id: true }).strip(),
    "inbox.allow_more_work": inputs["inbox.allow_more_work"].pick({ id: true }).strip(),
    "tool.install": inputs["tool.install"],
    "notification.webhook_delete": inputs["notification.webhook_delete"],
    "notification.webhook_save": inputs["notification.webhook_save"].omit({ address: true }),
    "trigger.save": programTriggerSave,
    "system.save_settings": programSettings,
    "notification.telegram_save": inputs["notification.telegram_save"].omit({ token: true }),
  };
  return preparations[name] ?? (owner ? undefined : inputs[name]);
}

export function describeOperation(name: Action) {
  const operation = operationCatalog[name];
  const { owner } = operation;
  const shape = operationInputSchema(name);
  const schema = explain(
    shape?.toJSONSchema({ io: "input", unrepresentable: "any" }) ?? {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    name,
  );
  return {
    name,
    description: operation.description,
    kind: operation.kind,
    decides: decides(name),
    ...(owner && { owner }),
    inputSchema: schema,
    ...(name === "run.press" && {
      ownerDecisions: runOwnerDecisions,
    }),
    example: {
      operation: name,
      input: example(schema),
      ...(operation.kind === "delete" && {
        confirm: name === "system.stop_everything" ? "everything" : "Target name",
      }),
    },
  };
}

/**
 * The generic tool definitions are shared by callers. Its transport supplies the execution and
 * authentication.
 */
export const operationTools = {
  find_operations: {
    description: "Find Runvo operations by words or area. Pass offset from nextOffset for more.",
    schema: operationSearch,
    readOnly: true,
    destructive: false,
  },
  describe_operation: {
    description: "Read an operation's fields, example and who decides.",
    schema: operationDescription,
    readOnly: true,
    destructive: false,
  },
  read: {
    description:
      "Run a read operation. Use find_operations and describe_operation for names and fields.",
    schema: operationRead,
    readOnly: true,
    destructive: false,
  },
  change: {
    description:
      "Run a change or deletion with a Use everything key. Choose and reuse a requestId for retries. Repeat the target name in confirm for deletions.",
    schema: operationChange,
    readOnly: false,
    destructive: true,
  },
};
