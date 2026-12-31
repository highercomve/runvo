import type {
  Action,
  AskId,
  ConversationId,
  ExecutionId,
  FileId,
  KnowledgeId,
  LoginId,
  PipelineId,
  ProjectId,
  ProposalId,
  RunId,
  SecretId,
  TriggerId,
} from "@runvo/core";
import {
  buttonName,
  CHAT_FILES,
  chatSecretDestination,
  chatSecretName,
  chatSecretRequest,
  chatSecretValues,
  id,
  ideaDays,
  ideaVerdict,
  knowledgeKind,
  knowledgeRelation,
  learningSettings,
  memoryState,
  memoryText,
  modelChoice,
  modelLevels,
  onModelLimit,
  runState,
  runTrigger,
  saveChatSecret,
  savedAgentDefinition,
  scheduleSettingsSchema,
  skillFile,
  stepName,
  telegramNotices,
  toolDefinition,
  toolName,
  values,
  webhookEndings,
} from "@runvo/core";
import { z } from "zod";
import { githubSettings, gitlabSettings } from "./github";
import { setupCheckLimit, setupChoices, setupRepository } from "./project-setup";
import type { Outputs } from "./views";

const project = id<"project">() satisfies z.ZodType<ProjectId>;
const pipeline = id<"pipeline">() satisfies z.ZodType<PipelineId>;
const proposal = id<"proposal">();
const yaml = z.string().max(1_000_000);
const run = id<"run">() satisfies z.ZodType<RunId>;
const ask = id<"ask">() satisfies z.ZodType<AskId>;
const trigger = id<"trigger">() satisfies z.ZodType<TriggerId>;
const login = id<"login">() satisfies z.ZodType<LoginId>;
const conversation = id<"conversation">() satisfies z.ZodType<ConversationId>;
const file = id<"file">() satisfies z.ZodType<FileId>;

const mainChoice = z.strictObject({
  agent: z.enum(["claude", "codex", "agy"]),
  model: z.string().min(1),
  effort: z.string().min(1).optional(),
});

const knowledge = id<"knowledge">() satisfies z.ZodType<KnowledgeId>;
const execution = id<"execution">() satisfies z.ZodType<ExecutionId>;

export const runPageFields = z.strictObject({
  id: run,
  execution: execution.optional(),
  attempt: id<"attempt">().optional(),
  before: z.string().max(100).optional(),
});

export const artifactLookup = z.strictObject({
  id: run,
  name: z.string().min(1).optional(),
  artifactId: id<"file">().optional(),
  offset: z.number().int().nonnegative().optional(),
});

const none = z.strictObject({});
const page = { next: z.string().optional() };
const perProject = { project: project.optional(), ...page };
const name = z.string().trim().min(1).max(100);
const settings = z.record(z.string(), z.unknown());
const connectionKind = z.enum(["github", "gitlab", "gmail", "telegram", "slack", "tool", "secret"]);

const textReviewId = z
  .string()
  .regex(/^(github|gitlab):[\w-]+:[\da-f]{64}(?::[\w-]+)?$/)
  .max(256);

/** The longest message to the main agent. */
export const CHAT_TEXT = 64_000;

export const webCallSettings = z.strictObject({
  name: z.string().max(100).trim().min(1),
  proof: z
    .enum(["bearer", "hmac"])
    .optional()
    .describe(
      "How callers authenticate. Changing this requires the owner to replace the credential.",
    ),
  outside: z
    .boolean()
    .optional()
    .describe("Whether calls are treated as outside events. Defaults to true."),
  paths: z
    .record(
      z.string(),
      z
        .string()
        .max(250)
        .regex(/^[\w-]+(?:\.[\w-]+)*$/),
    )
    .optional()
    .describe("Map pipeline inputs to fields like issue.title."),
  rotate: z.boolean().optional().describe("Ask the owner to replace the credential."),
});

const triggerFields = {
  id: trigger.optional(),
  basedOn: z.int().nonnegative().optional(),
  pipeline,
};

function hasTriggerSwitch({ id, kind, on }: { id?: string; kind: string; on?: boolean }) {
  return on !== undefined || (id !== undefined && kind !== "schedule");
}

const scheduleSettings = scheduleSettingsSchema.extend({
  cron: scheduleSettingsSchema.shape.cron
    .describe("Five cron fields, starting with minute.")
    .meta({ examples: ["0 9 * * *"] }),
  timeZone: scheduleSettingsSchema.shape.timeZone
    .describe("IANA time zone, such as UTC or America/New_York.")
    .meta({ examples: ["UTC"] }),
});

const repoName = { examples: ["example/project"] };
const rotation = webCallSettings.shape.rotate;

const triggerUpdate = {
  ...triggerFields,
  on: z
    .boolean()
    .optional()
    .meta({ examples: [true] }),
};

export const programTriggerSave = z
  .discriminatedUnion("kind", [
    z.strictObject({
      ...triggerFields,
      kind: z.literal("schedule"),
      on: z.boolean(),
      settings: scheduleSettings,
    }),
    z.strictObject({
      ...triggerUpdate,
      kind: z.literal("run"),
      settings: runTrigger.extend({
        source: pipeline.describe("ID of the upstream pipeline whose ending starts this pipeline."),
      }),
    }),
    z.strictObject({ ...triggerUpdate, kind: z.literal("http"), settings: webCallSettings }),
    z.strictObject({
      ...triggerUpdate,
      kind: z.literal("github"),
      settings: githubSettings.extend({
        repository: githubSettings.shape.repository.meta(repoName),
        rotate: rotation,
      }),
    }),
    z.strictObject({
      ...triggerUpdate,
      kind: z.literal("gitlab"),
      settings: gitlabSettings.extend({
        repository: gitlabSettings.shape.repository.meta(repoName),
        rotate: rotation,
      }),
    }),
  ])
  .refine(hasTriggerSwitch, { path: ["on"] });

/** The question of every operation. The server checks each request against it. */
const confirmWaiting = z
  .boolean()
  .optional()
  .describe(
    "False asks for a warning if matching inputs are waiting. True confirms another start.",
  );

export const inputs = {
  "project.list": none,
  "project.setup": z.strictObject({ project }),
  "project.setup_look": z.strictObject({
    project,
    repository: setupRepository,
    connection: name.optional(),
    branch: name.optional(),
  }),
  "project.setup_preview": z.strictObject({
    project,
    choices: setupChoices,
    draftCommands: z
      .array(z.string().max(16000))
      .max(3 + 2 * setupCheckLimit * 4)
      .optional(),
  }),
  "project.setup_save": z.strictObject({ project, choices: setupChoices }),
  "project.save": z.strictObject({ id: project.optional(), name }),
  "project.footer.save": z.strictObject({
    project,
    template: z.string().max(400),
    comments: z.boolean(),
    descriptions: z.boolean(),
  }),
  "project.footer.dismiss": z.strictObject({ project }),
  "project.delete": z.strictObject({ id: project }),
  "project.trusted_repos.get": z.strictObject({ project }),
  "project.trusted_repos.set": z.strictObject({
    project,
    repos: z.array(z.string().min(1).max(500)).max(200),
  }),
  "pipeline.list": z.strictObject(perProject),
  "pipeline.get": z.strictObject({ id: pipeline, version: z.int().positive().optional() }),
  "pipeline.check": z.strictObject({
    project,
    id: pipeline.optional(),
    yaml: z.string().max(1_000_000),
  }),
  "pipeline.catalog": z.strictObject({ project, id: pipeline.optional() }),
  "pipeline.propose": z.strictObject({
    project,
    id: pipeline.optional(),
    basedOn: z.int().positive().optional(),
    yaml,
    why: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]+$/),
  }),
  "pipeline.proposal": z.strictObject({ id: proposal }),
  "pipeline.proposals": z.strictObject({ pipeline: pipeline.optional(), ...page }),
  "pipeline.decide_proposal": z.discriminatedUnion("decision", [
    z.strictObject({
      id: proposal,
      decision: z.literal("save"),
      yaml: yaml.optional(),
      basedOn: z.int().positive().optional(),
    }),
    z.strictObject({
      id: proposal,
      decision: z.literal("reject"),
      reason: z.string().trim().min(1).max(500),
    }),
  ]),
  "pipeline.save": z.strictObject({
    project,
    id: pipeline.optional(),
    basedOn: z.int().optional(),
    yaml,
    on: z
      .boolean()
      .optional()
      .describe("Whether the pipeline can start new runs. Omit to keep its current setting."),
  }),
  "pipeline.delete": z.strictObject({ id: pipeline, basedOn: z.int().positive().optional() }),
  "pipeline.examples": z.strictObject({ project: project.optional() }),
  "pipeline.save_inputs": z.strictObject({
    id: pipeline,
    name,
    values: values.nullable(),
    basedOn: z.int().nonnegative().optional(),
  }),
  "start.now": z.strictObject({
    pipeline,
    inputs: values,
    saved: z.string().optional(),
    version: z.int().positive().optional(),
    confirmWaiting,
  }),
  "start.waiting": z.strictObject({
    project: project.optional(),
    pipeline: pipeline.optional(),
    restartOf: run.optional().describe("Only starts that restart this run."),
    recent: z.literal(true).optional().describe("Include recent outcomes."),
  }),
  "start.stop": z.strictObject({ id: z.string().min(1) }),
  "start.get": z.strictObject({ id: z.string().min(1) }),
  "start.held": z.strictObject({ ...perProject, recovered: z.literal(true).optional() }),
  "start.release": z.strictObject({
    ids: z.array(z.string()),
    start: z.boolean().describe("True starts the held requests. False discards them."),
  }),
  "run.list": z.strictObject({
    ...perProject,
    pipeline: pipeline.optional(),
    state: runState.optional(),
  }),
  "run.get": z.strictObject({ id: run }),
  "run.inspect": z.strictObject({ id: run }),
  "run.press": z.strictObject({
    id: run,
    button: z.union([
      buttonName,
      z.enum(["explain_failure", "stop_explanation", "accept_explanation"]),
    ]),
    repair: z
      .strictObject({
        agent: z.string().min(1),
        model: z.string().min(1).optional(),
        effort: z.string().min(1).optional(),
        note: z.string().max(16_000).optional(),
      })
      .optional(),
    nextModel: modelChoice.optional(),
    stopReason: z.string().trim().max(200).optional(),
    failedAttempt: id<"attempt">().optional(),
    explanation: execution.optional(),
    step: stepName.optional(),
    basis: z.string(),
    confirmWaiting,
    /** Resume, when an answer is in doubt: give it to the agent again, or go on without it. */ sendAgain:
      z.boolean().optional(),
  }),
  // Below zero: that many lines before the end, so a long log opens at its end.
  "run.log": z.strictObject({ execution, from: z.int().min(-1000) }),
  "run.page": z.union([
    runPageFields.omit({ attempt: true }).required({ execution: true }),
    runPageFields.omit({ execution: true }).required({ attempt: true }),
  ]),
  /**
   * `words`: only those that hold them, also in what isn't sent. `one`: only this one, with
   * everything in it.
   */
  "run.activity": z.strictObject({
    attempt: id<"attempt">(),
    ...page,
    words: z.string().min(1).max(200).optional(),
    one: z.string().min(1).optional(),
  }),
  "run.given": z.union([
    z.strictObject({ attempt: id<"attempt">(), id: run }),
    z.strictObject({ id: run, step: stepName }),
  ]),
  "run.files": z.strictObject({ id: run }),
  "inbox.list": z.strictObject({
    ...perProject,
    focus: ask.optional(),
    group: ask.optional(),
    ignored: z.boolean().optional().describe("List ignored entries that are still unsettled."),
  }),
  "inbox.ignore": z.strictObject({
    ids: z.array(ask).min(1).describe("IDs of the unclear Inbox entries to ignore."),
  }),
  "inbox.move_back": z.strictObject({
    entries: z
      .array(
        z.strictObject({
          id: ask.describe("ID of an ignored Inbox entry."),
          token: z
            .string()
            .min(1)
            .describe("The token returned when the entry was ignored or listed."),
        }),
      )
      .min(1)
      .describe("Ignored Inbox entries to move back to the open list."),
  }),
  "inbox.get": z.strictObject({ id: ask }),
  "inbox.answer": z.strictObject({ id: ask, text: z.string().min(1) }),
  "inbox.permit": z.strictObject({ id: ask, allow: z.boolean(), basis: z.string() }),
  "inbox.approve": z.strictObject({
    id: ask,
    approve: z.boolean(),
    comment: z.string().optional(),
    basis: z.string(),
  }),
  "inbox.allow_more_work": z.strictObject({ id: ask, goOn: z.boolean() }),
  /** For a step that stays open until the owner is done with it (`interactive`). */
  "inbox.finish": z.strictObject({ id: ask }),
  "agent.list": none,
  "agent.usage": z.strictObject({ login }),
  "agent.refresh_usage": z.strictObject({ login, refresh: z.enum(["stale", "now"]) }),
  "agent.choices": z.strictObject({ login, askAgain: z.boolean().optional() }),
  "agent.sign_in": z.strictObject({
    agent: z.string(),
    login: login.optional(),
    main: z.literal(true).optional(),
  }),
  "agent.accept": z.strictObject({ login, candidate: id<"execution">(), accept: z.boolean() }),
  "agent.sign_out": z.strictObject({ login }),
  "agent.model_lists": none,
  "agent.save_model_list": z.strictObject({
    name: stepName,
    basedOn: z.int().positive().optional(),
    levels: modelLevels.meta({ examples: [[[{ agent: "claude", model: "sonnet" }]]] }),
    onLimit: onModelLimit.optional(),
  }),
  "agent.delete_model_list": z.strictObject({ name: stepName }),
  "agent.saved": none,
  "agent.save": z.strictObject({
    name: stepName,
    basedOn: z.int().positive().optional(),
    purpose: name.regex(/^[^\r\n]+$/),
    definition: savedAgentDefinition,
  }),
  "agent.archive": z.strictObject({ name: stepName }),
  "agent.delete": z.strictObject({ name: stepName }),
  "agent.update_pipelines": z.strictObject({
    name: stepName,
    version: z.int().positive(),
    pipelines: z.array(z.strictObject({ id: pipeline, basedOn: z.int().positive() })).min(1),
  }),
  "skill.list": none,
  "skill.get": z.strictObject({ id: z.uuid() }),
  "skill.save": z.strictObject({
    id: z.uuid().optional(),
    revision: z.string().optional(),
    files: z.array(skillFile),
  }),
  "skill.switch": z.strictObject({ id: z.uuid(), on: z.boolean() }),
  "skill.delete": z.strictObject({ id: z.uuid() }),
  "trigger.text_review": z.strictObject({ id: textReviewId, refresh: z.boolean().optional() }),
  "trigger.decide_text": z.strictObject({
    id: textReviewId,
    basis: z.string().max(2048).optional(),
  }),
  "trigger.list": z.strictObject({
    ...perProject,
    pipeline: pipeline.optional(),
    kind: z.enum(["http", "schedule", "github", "gitlab", "run"]).optional(),
  }),
  "trigger.save": z
    .strictObject({
      ...triggerFields,
      kind: z.enum(["http", "github", "gitlab", "gmail", "schedule", "run"]),
      on: z.boolean().optional(),
      settings,
    })
    .refine(hasTriggerSwitch, { path: ["on"] }),
  "trigger.check": z.strictObject({ id: trigger }),
  "trigger.ack_gap": z.strictObject({ id: trigger, from: z.number(), to: z.number() }),
  "trigger.delete": z.strictObject({ id: trigger, basedOn: z.int().nonnegative().optional() }),
  "trigger.switch": z.strictObject({
    id: trigger,
    on: z.boolean(),
    basedOn: z.int().nonnegative().optional(),
  }),
  "connection.list": none,
  "connection.save": z.strictObject({
    id: z.string().optional(),
    kind: connectionKind,
    name,
    settings,
  }),
  "connection.test": z.strictObject({ id: z.string() }),
  "connection.switch": z.strictObject({ id: z.string(), on: z.boolean() }),
  "connection.delete": z.strictObject({ id: z.string() }),
  "secret.save": z.strictObject({ project: project.optional(), name, value: z.string().min(1) }),
  "secret.list": none,
  "secret.switch": z.strictObject({
    id: id<"secret">() satisfies z.ZodType<SecretId>,
    on: z.boolean(),
  }),
  "secret.delete": z.strictObject({ id: id<"secret">() satisfies z.ZodType<SecretId> }),
  "tool.list": none,
  "tool.names": none,
  "tool.definitions": z.strictObject({
    pending: z.strictObject({ tool: toolName, ticket: id<"execution">() }).optional(),
  }),
  "tool.prepare": toolDefinition,
  "tool.install": z.strictObject({ tool: toolName, ticket: id<"execution">() }),
  "tool.enable": z.strictObject({ tool: toolName, enabled: z.boolean() }),
  "tool.remove": z.strictObject({ tool: toolName }),
  "tool.save": z.strictObject({
    login: login.optional(),
    tool: toolName.optional(),
    host: z.string().max(259).optional(),
    name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
    projects: z.array(project),
    defaults: z.array(project),
  }),
  "tool.sign_in": z.strictObject({ login, method: z.enum(["device", "token"]) }),
  "tool.accept": z.strictObject({ login, candidate: id<"execution">(), accept: z.boolean() }),
  "tool.test": z.strictObject({ login }),
  "tool.switch_off": z.strictObject({ login }),
  "tool.delete": z.strictObject({ login }),
  "knowledge.search": z.strictObject({
    ...perProject,
    global: z.literal(true).optional(),
    state: memoryState.optional(),
    unused: z.literal(true).optional(),
    words: z.string().trim().max(500).optional(),
    kind: knowledgeKind.optional(),
    topic: z.string().trim().max(500).optional(),
  }),
  "knowledge.export": z.strictObject({
    project: project.nullable(),
    includeArchived: z.boolean().optional(),
  }),
  "knowledge.learning": z.strictObject({ project }),
  "knowledge.learning_save": z.strictObject({
    project,
    settings: learningSettings.extend({
      time: learningSettings.shape.time.meta({ examples: ["09:00"] }),
      zone: learningSettings.shape.zone.meta({ examples: ["UTC"] }),
    }),
  }),
  "knowledge.learning_start": z.strictObject({ project }),
  "knowledge.learning_log": z.strictObject({ project, execution }),
  "knowledge.get": z.strictObject({ id: knowledge }),
  "knowledge.ideas": z.strictObject({ project: project.nullable() }),
  "knowledge.idea_start": z.strictObject({
    id: knowledge,
    pipeline,
    version: z.int().positive(),
    inputs: values,
    confirmWaiting,
  }),
  "knowledge.idea_link": z.strictObject({
    id: knowledge,
    run,
    change: z.string().trim().max(1000),
    published: z.string().max(1000).optional(),
  }),
  "knowledge.idea_done": z.strictObject({ id: knowledge, done: z.boolean() }),
  "knowledge.idea_answer": z.strictObject({
    id: knowledge,
    verdict: ideaVerdict,
    sentence: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]+$/),
  }),
  "knowledge.idea_compare": z.strictObject({ id: knowledge, pipeline, days: ideaDays }),
  "knowledge.save": z.strictObject({
    id: knowledge.optional(),
    basedOn: z.int().positive().optional(),
    project: project.nullable(),
    entry: memoryText,
    kind: knowledgeKind.optional(),
    topic: z.string().trim().max(500).optional(),
    restore: z.int().positive().optional(),
  }),
  "knowledge.decide": z.strictObject({
    items: z
      .array(z.strictObject({ id: knowledge, version: z.int().positive() }))
      .min(1)
      .max(200),
    decision: z.enum(["approve", "reject", "retire", "still_true", "restore", "keep"]),
    reason: z.string().max(4000).optional(),
    edit: memoryText.optional(),
  }),
  "knowledge.link": z.strictObject({
    from: knowledge,
    to: knowledge,
    how: knowledgeRelation.describe("Relationship from the first knowledge entry to the second."),
  }),
  "chat.secret_give": z.strictObject({
    conversation,
    name: chatSecretName,
    note: z.string().trim().max(600),
    value: chatSecretValues.element,
    destination: chatSecretDestination,
    replaces: z.string().optional(),
  }),
  "chat.secret_answer": z.discriminatedUnion("decision", [
    z.strictObject({ id: z.string().uuid(), decision: z.literal("no") }),
    z.strictObject({
      id: z.string().uuid(),
      decision: z.literal("give"),
      destination: chatSecretDestination,
      values: chatSecretValues,
      replaces: z.string().optional(),
    }),
  ]),
  "chat.secret_inbox": z.strictObject({}),
  "secret.request": chatSecretRequest.extend({
    destination: saveChatSecret.describe(
      "The project and name under which to save the credential.",
    ),
  }),
  "secret.request_status": z.strictObject({ id: z.string().uuid() }),
  "chat.settings": z.strictObject({}),
  /** For new conversations. */
  "chat.configure": mainChoice,
  "chat.choose": z.strictObject({ id: conversation, choice: mainChoice }),
  "chat.preference": z.strictObject({ choice: mainChoice, favorite: z.boolean().optional() }),
  "chat.rename": z.strictObject({ id: conversation, title: z.string().trim().min(1).max(200) }),
  /** Says that a file will come; its bytes go to `chatFilePath`. */
  "chat.upload": z.strictObject({
    to: conversation,
    name: z.string().max(1000),
    size: z.int().min(0).max(CHAT_FILES.file, "A file can have at most 50 MB."),
  }),
  "chat.drop_file": z.strictObject({ id: file }),
  "chat.get": z.strictObject({ id: conversation }),
  "chat.activity": z.strictObject({
    id: conversation,
    message: z.string().min(1),
    activity: z.string().min(1),
  }),
  "chat.pending": z.strictObject({
    id: conversation,
    message: z.string().min(1),
    action: z.enum(["send", "remove", "edit", "now"]),
  }),
  "chat.delete": z.strictObject({ id: conversation }),
  "chat.list": z.strictObject({ ...page, search: z.string().trim().max(200).optional() }),
  "chat.open": z.union([
    z.strictObject({ id: conversation }),
    z.strictObject({
      kind: z.enum(["normal", "closed"]),
      draft: z.literal(true).optional(),
      about: z.strictObject({ run: run.optional(), pipeline: pipeline.optional() }).optional(),
    }),
  ]),
  "chat.send": z
    .strictObject({
      to: conversation,
      choice: mainChoice.optional(),
      text: z.string().max(CHAT_TEXT),
      files: z.array(file).max(CHAT_FILES.count).optional(),
      /** Ends the running turn and goes before the messages that wait. */
      now: z.literal(true).optional(),
    })
    .refine(({ text, files }) => text.trim().length > 0 || !!files?.length),
  "chat.stop_turn": z.strictObject({ id: conversation }),
  "chat.without_asking": z.strictObject({ id: conversation, on: z.boolean() }),
  "chat.answer_owner": z.strictObject({
    id: proposal,
    answers: z
      .array(z.array(z.string().trim().min(1).max(2000)).min(1).max(5))
      .min(1)
      .max(4),
  }),
  "chat.decide_proposal": z.strictObject({
    id: id<"proposal">() satisfies z.ZodType<ProposalId>,
    approve: z.boolean(),
    basis: z.string(),
  }),
  "notification.webhook_list": z.strictObject({ project }),
  "notification.webhook_save": z.strictObject({
    project,
    id: z.uuid().optional(),
    name,
    address: z.string().min(1).max(2048).optional(),
    ownNetwork: z.boolean(),
    sign: z.boolean(),
    waits: z.boolean().describe("Send a notification when a run waits for an answer."),
    chatSecrets: z
      .boolean()
      .optional()
      .describe("Send a notification when a secret is requested in Chat or the Inbox."),
    pipelines: z.union([z.literal("all"), z.array(pipeline).min(1)]),
    endings: z.array(z.enum(webhookEndings)).max(webhookEndings.length),
  }),
  "notification.webhook_switch": z.strictObject({ project, id: z.uuid(), on: z.boolean() }),
  "notification.webhook_delete": z.strictObject({ project, id: z.uuid() }),
  "notification.webhook_test": z.strictObject({ project, id: z.uuid() }),
  "notification.telegram_status": none,
  "notification.telegram_save": z.strictObject({
    token: z
      .string()
      .trim()
      .regex(/^\d{1,20}:[A-Za-z0-9_-]{20,100}$/)
      .optional(),
    projects: z.union([z.literal("all"), z.array(project).max(1000)]),
    notices: z.array(z.enum(telegramNotices)).max(telegramNotices.length),
    protect: z.boolean().optional(),
  }),
  "notification.telegram_switch": z.strictObject({ on: z.boolean() }),
  "notification.telegram_remove": none,
  "notification.telegram_unlink": none,
  "notification.telegram_test": none,
  "notification.status": z.strictObject({ device: z.uuid() }),
  "notification.prepare": none,
  "notification.enable": z.strictObject({
    device: z.uuid(),
    endpoint: z.string().max(2048),
    p256dh: z
      .string()
      .length(87)
      .regex(/^[A-Za-z0-9_-]+$/),
    auth: z
      .string()
      .length(22)
      .regex(/^[A-Za-z0-9_-]+$/),
  }),
  "notification.disable": z.strictObject({ device: z.uuid() }),
  "notification.desktop_status": z.strictObject({ id: z.uuid() }),
  "notification.desktop_switch": z.discriminatedUnion("on", [
    z.strictObject({
      id: z.uuid(),
      on: z.literal(true),
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    z.strictObject({ id: z.uuid(), on: z.literal(false) }),
  ]),
  "notification.desktop_read": z.strictObject({
    after: z
      .string()
      .regex(/^\d{16}$/)
      .optional(),
    seen: z
      .array(z.string().regex(/^\d{16}$/))
      .max(256)
      .optional(),
    quiet: z
      .array(z.string().regex(/^\d{16}$/))
      .max(256)
      .optional(),
  }),
  "notification.test": z.strictObject({ device: z.uuid() }),
  "person.set_up": z.strictObject({
    code: z.string(),
    name,
    password: z.string().min(12).max(1000),
    timeZone: z.string().max(100).optional(),
  }),
  "person.me": none,
  "person.sign_in": z.union([
    z.strictObject({ password: z.string().max(1000) }),
    z.strictObject({ passkey: z.unknown() }),
  ]),
  "person.sign_out": z.strictObject({
    everywhere: z.boolean().optional(),
    device: z.uuid().optional(),
  }),
  "person.pair": z.strictObject({ with: z.enum(["telegram", "slack"]) }),
  "person.keys": none,
  "person.make_key": z.strictObject({
    name,
    may: z.enum(["read", "read_and_run", "use_everything"]),
    projects: z.union([z.array(project), z.literal("all")]),
    pipelines: z.array(pipeline).min(1).optional(),
    propose: z.boolean().optional(),
  }),
  "person.revoke_key": z.strictObject({ id: z.string() }),
  "system.status": none,
  "system.about": z.strictObject({ wait: z.boolean().optional() }),
  "system.pause": z.strictObject({
    project: project.optional(),
    on: z.boolean(),
    until: z.number().optional(),
    note: z.string().optional(),
  }),
  "system.stop_everything": none,
  "system.space_to_free": z.strictObject({ id: run.optional() }),
  "system.free_up_space": z.strictObject({ id: run.optional(), basis: z.string().max(64) }),
  "system.settings": none,
  "system.save_settings": settings,
  "system.backups": none,
  "system.backup_settings": z.union([
    z.strictObject({
      frequency: z.enum(["off", "daily", "weekly"]),
      hour: z.number().int().min(0).max(23),
      timeZone: z.string().min(1).max(100),
      limitBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    }),
    z.strictObject({ browserTimeZone: z.string().min(1).max(100) }),
  ]),
  "system.backup_now": none,
  "system.backup": none,
  "system.standby": none,
  "system.go_live": z.strictObject({ confirmOriginalOff: z.boolean() }),
  "system.recovery_make": z.strictObject({ password: z.string().min(1).max(1000) }),
  "system.recovery_confirm": z.strictObject({
    password: z.string().min(1).max(1000),
    key: z.string().min(1).max(200),
  }),
  "system.audit": z.strictObject(page),
} satisfies Record<Action, z.ZodType>;

/**
 * Every operation with its question and answer. Doesn't compile if one is missing in `inputs` or
 * `Outputs`.
 */
export type Operations = { [A in Action]: { in: z.infer<(typeof inputs)[A]>; out: Outputs[A] } };

export type NothingExtra<T extends never = Exclude<keyof Outputs | keyof typeof inputs, Action>> =
  T;

const topicShape = z.union([
  z.strictObject({ run }),
  z.strictObject({ log: execution }),
  z.strictObject({ activity: id<"attempt">() }),
  z.strictObject({ conversation }),
  z.literal("overview"),
]);

/** What an open page wants to hear about. */
export const topics = z.array(topicShape).max(20);
export type Topic = z.infer<typeof topicShape>;
export const fileId = file;

// HTTP trigger creation returns a credential for the owner to copy.
export const chatRunPress = inputs["run.press"]
  .omit({
    repair: true,
    nextModel: true,
    failedAttempt: true,
    explanation: true,
    sendAgain: true,
    confirmWaiting: true,
  })
  .extend({
    button: buttonName.extract([
      "stop_run",
      "stop_step",
      "resume_run",
      "resume_step",
      "restart_run",
      "restart_step",
    ]),
  });

export const chatTriggerSave = z.union([
  inputs["trigger.save"].safeExtend({
    kind: inputs["trigger.save"].shape.kind.extract(["schedule", "run"]),
  }),
  inputs["trigger.save"].safeExtend({
    kind: inputs["trigger.save"].shape.kind.extract(["github", "gitlab"]),
    id: trigger,
    settings: z.intersection(settings, z.looseObject({ rotate: z.literal(false).optional() })),
  }),
]);

/** Fields a program can prepare before handing a credential form to the owner. */
export const secretPreparation = inputs["secret.save"].omit({ value: true });

export const operationName = z
  .string()
  .refine((value): value is Action => Object.hasOwn(inputs, value))
  .describe("Operation name from find_operations.");

const operationFields = {
  operation: operationName,
  input: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Fields shown by describe_operation."),
  offset: z.int().nonnegative().optional().describe("Offset from the previous answer."),
};

export const operationRead = z.strictObject(operationFields);

export const operationChange = z.strictObject({
  ...operationFields,
  requestId: id<"request">()
    .optional()
    .describe("A UUID for this change. Reuse it if the reply is lost."),
  data: z
    .base64()
    .optional()
    .describe("For chat.upload, the bytes of the attachment encoded as base64."),
  confirm: z
    .string()
    .optional()
    .describe("For a deletion, repeat the name. To stop everything, use everything."),
});

export const keyPreparation = inputs["person.make_key"].partial({ may: true, projects: true });

export const operationSearch = z.strictObject({
  words: z.string().max(200).optional(),
  offset: z.int().nonnegative().optional(),
});

export const operationDescription = z.strictObject({ operation: operationName });
export type OperationRead = z.infer<typeof operationRead>;
export type OperationChange = z.infer<typeof operationChange>;

/** App preferences a program can set without handing the server arbitrary credential fields. */
export const programSettings = z.strictObject({
  onboardingHidden: z.boolean().optional(),
  modelPickUsageLimit: z.number().positive().max(100).optional(),
  artifactsDays: z.number().nonnegative().optional(),
  logsDays: z.number().nonnegative().optional(),
  maxScripts: z.int().positive().optional(),
  maxAgents: z.int().positive().optional(),
});

export const connectionPreparation = inputs["connection.save"].omit({ settings: true });
