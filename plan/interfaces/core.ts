// Layer 1, the library everybody uses: words and rules. No network, disk, clock or database, so it runs in the server, a browser, a phone and the CLI.
// In the code each data type is a Zod schema and the type is taken from it, so there is one definition, not two.

export type Id<Kind extends string> = string & { readonly kind: Kind };
export type ProjectId = Id<"project">; export type PipelineId = Id<"pipeline">; export type RunId = Id<"run">; export type AttemptId = Id<"attempt">;
export type ExecutionId = Id<"execution">; export type UserId = Id<"user">; export type RequestId = Id<"request">; export type AskId = Id<"ask">;
export type LoginId = Id<"login">; export type SecretId = Id<"secret">; export type FileId = Id<"file">; export type ConversationId = Id<"conversation">;
export type TriggerId = Id<"trigger">; export type KnowledgeId = Id<"knowledge">; export type ProposalId = Id<"proposal">;
/** The name a step has in its pipeline, such as "checks". */
export type StepName = string;
export type Time = number;

/** What went wrong, in words for a person. Expected problems are values, never exceptions. */
export type Problem = { code: "invalid" | "not_found" | "not_allowed" | "changed_meanwhile" | "paused" | "locked" | "unavailable"; text: string; at?: { step?: StepName; field?: string; line?: number } };
export type Result<T> = { ok: true; value: T } | { ok: false; problems: Problem[] };

// ---------------------------------------------------------------- pipelines
/** Whatever `AgentCatalog.list()` names: one for each driver, no list here. */
export type AgentName = string;
export type Value = string | number | boolean;
export type Condition = Record<string, Value | Value[] | { not: Value }>;
type Common = { id: StepName; when?: Condition };
type Working = Common & { timeout?: string; retry?: number; env?: Record<string, string>; secrets?: string[]; tools?: string[]; workspace?: "none"; continue_on_error?: boolean; publish?: boolean; network?: string[]; resources?: { cpu?: number; memory?: string } };
export type Interaction = { permissions?: "allow" | "ask"; timeout?: string; on_timeout?: "fail" | "continue"; notify?: string[] };
export type ScriptStep = Working & { type: "script"; image: string; run: string; replay_safe?: boolean };
export type AgentStep = Working & { type: "agent"; agent?: AgentName; use?: string; model?: string; effort?: string; prompt: string; output_schema?: object; max_tool_calls?: number; interactive?: boolean; interaction?: Interaction; knowledge?: "off" | "read" | "suggest" };
export type ApprovalStep = Common & { type: "approval"; message: string; show?: string[]; on_reject?: "fail" | "continue"; interaction?: Interaction };
export type Step = ScriptStep | AgentStep | ApprovalStep;
export type Group = { id: StepName; parallel: Step[]; when?: Condition; fail_fast?: boolean };
export type InputRule = { type: "string" | "number" | "boolean"; required?: boolean; default?: Value };
export type Pipeline = { version: 1; name: string; inputs?: Record<string, InputRule>; workspace?: { connection: string; repo: string; ref: string }; concurrency?: { key: string; on_conflict: "cancel_previous" | "queue" | "skip" }; steps: (Step | Group)[] };
/** The checked form that the engine works with: every step with the steps it waits for. */
export type Compiled = { pipeline: Pipeline; steps: { step: Step; after: StepName[]; group?: StepName }[] };

/** YAML in and out, and every check that needs no outside knowledge. The editor, the CLI and the server give the same messages. */
export interface PipelineText {
  read(yaml: string): Result<Pipeline>;
  /** Keeps comments and order of `previous` where it can, and says which comments would be lost. */
  write(pipeline: Pipeline, previous?: string): { yaml: string; lostComments: string[] };
  compile(pipeline: Pipeline): Result<Compiled>;
}

export type Place = { before: StepName } | { after: StepName } | { beside: StepName } | "first" | "last";
export type Edit =
  | { do: "add"; step: Step; at: Place } | { do: "move"; step: StepName; at: Place } | { do: "remove"; step: StepName }
  | { do: "rename"; step: StepName; to: StepName } | { do: "change"; step: StepName; fields: Record<string, unknown> } | { do: "settings"; fields: Partial<Omit<Pipeline, "steps" | "version">> };
/** Changes to a pipeline as plain steps. Used by drag and drop, by proposals of the main agent and to show a difference. */
export interface PipelineEdit {
  apply(pipeline: Pipeline, edit: Edit): Result<Pipeline>;
  places(pipeline: Pipeline, step: StepName | "new"): Place[];
  difference(from: Pipeline, to: Pipeline): { step?: StepName; field: string; before: unknown; after: unknown }[];
}

// ---------------------------------------------------------------- runs
export type RunState = "queued" | "running" | "waiting" | "succeeded" | "failed" | "stopped" | "interrupted";
export type AttemptState = "pending" | "starting" | "running" | "waiting_input" | "collecting" | "succeeded" | "failed" | "stopped" | "replaced" | "lost" | "skipped";
export type Actor = { user: UserId } | { service: "trigger" | "schedule" | "main_agent" | "app"; id: string; setUpBy: UserId };
/** `known: false` means nothing trustworthy says how it ended; it is never treated as a success. */
export type Ending = { known: true; success: boolean; endedBeforeSignal: boolean; reason?: string } | { known: false };
export type Attempt = { id: AttemptId; step: StepName; epoch: number; state: AttemptState; reason?: string; held: boolean; toleratedBy?: Actor; tries: number; nextTryAt?: Time };
export type RunFacts = { id: RunId; compiled: Compiled; state: RunState; wantStop: boolean; attempts: Attempt[]; quiet: Record<AttemptId, boolean>; outputs: Record<AttemptId, string> };
export type RunEvent =
  | { is: "tap"; button: ButtonName; step?: StepName; by: Actor; allows?: StepName[] }
  | { is: "admitted" | "refused" | "started" | "quiet"; attempt: AttemptId; reason?: string } | { is: "ended"; attempt: AttemptId; ending: Ending }
  | { is: "saved"; attempt: AttemptId; output: string; files: FileId[] } | { is: "notSaved"; attempt: AttemptId; reason: string }
  | { is: "answered"; attempt: AttemptId; approved: boolean } | { is: "time" };
/** What must be done after the transaction. Saved as jobs together with the change, so a crash can't lose one. */
export type Job = { do: "launch" | "stop" | "raise_epoch" | "collect" | "publish" | "cleanup"; attempt: AttemptId } | { do: "notify"; about: string } | { do: "look_again"; at: Time };
export type ButtonName = "stop_run" | "resume_run" | "restart_run" | "stop_step" | "resume_step" | "restart_step" | "continue_anyway";
export type Button = { name: ButtonName; step?: StepName; /** Steps that started or may have, and would run again. The page shows them. */ runsAgain: StepName[]; warning?: string };

/** The engine's rules: old facts and one event in, new facts and jobs out. The models in ../model are replayed against it. */
export interface RunRules {
  begin(id: RunId, compiled: Compiled, inputs: Record<string, Value>): { facts: RunFacts; jobs: Job[] };
  next(facts: RunFacts, event: RunEvent, now: Time): Result<{ facts: RunFacts; jobs: Job[] }>;
  /** Every page, bot and the CLI shows exactly these buttons, and none that would be refused. */
  buttons(facts: RunFacts): Button[];
}

export type Wait = { for: "permission" | "question" | "finish" | "sign_in" | "quota" | "work_limit"; ask?: AskId; until?: Time };
export type AgentFacts = { waits: Wait[]; turn: "none" | "active" | "ended" | "cut_off"; ready: boolean; messages: { id: string; state: "due" | "handed" | "applied" }[]; inDoubt: string[]; calls: number; callLimit: number };
/** One agent step: what it waits for and what it is told next. Follows agent.model.ts. */
export interface AgentRules {
  state(facts: AgentFacts, ending?: Ending): { state: AttemptState; reason?: string };
  next(facts: AgentFacts, ending: Ending | undefined, now: Time): "wait" | "send_messages" | "checkpoint" | "wake" | "interrupt" | "finish" | "ask_owner";
}

/** Runs with the same `concurrency` key. Follows queue.model.ts. */
export interface QueueRules {
  arrive(mode: "cancel_previous" | "queue" | "skip", holder: RunId | undefined, waiting: RunId[], arriving: RunId): { hold: boolean; replace: RunId[]; skip: boolean };
}

// ---------------------------------------------------------------- who may do what
/** Every action of the app by name. `api.ts` must describe each one, and `AccessTable` must decide on each one, or it doesn't compile. */
export type Action =
  | "project.list" | "project.save" | "project.delete"
  | "pipeline.list" | "pipeline.get" | "pipeline.check" | "pipeline.save" | "pipeline.delete" | "pipeline.examples" | "pipeline.save_inputs"
  | "start.now" | "start.held" | "start.release"
  | "run.list" | "run.get" | "run.press" | "run.log" | "run.activity" | "run.files"
  | "inbox.list" | "inbox.answer" | "inbox.permit" | "inbox.approve" | "inbox.allow_more_work"
  | "agent.list" | "agent.choices" | "agent.sign_in" | "agent.sign_out" | "agent.save"
  | "trigger.list" | "trigger.save" | "trigger.delete" | "trigger.switch"
  | "connection.list" | "connection.save" | "connection.test" | "connection.delete" | "secret.save" | "secret.delete" | "tool.sign_in"
  | "knowledge.search" | "knowledge.get" | "knowledge.save" | "knowledge.decide" | "knowledge.link"
  | "chat.list" | "chat.open" | "chat.send" | "chat.stop_turn" | "chat.decide_proposal"
  | "person.me" | "person.sign_in" | "person.sign_out" | "person.pair" | "person.keys" | "person.make_key" | "person.revoke_key"
  | "system.status" | "system.pause" | "system.stop_everything" | "system.settings" | "system.save_settings" | "system.backup" | "system.audit";
/** Where a request came in. The same person may do less from some places. */
export type Entry = "app" | "public_app" | "cli" | "telegram" | "slack" | "email_link" | "main_agent" | "service";
export type Caller = { actor: Actor; entry: Entry };
export type Verdict = "yes" | "needs_button" | "needs_button_in_app" | "no";
export type Subject = { project?: ProjectId; owner?: UserId; fields?: string[]; trust?: Trust };
/** Every action needs a line. An entry that isn't named in it gets "no". */
export type AccessTable = Record<Action, Partial<Record<Entry, Verdict>>>;
export interface AccessRules { table: AccessTable; can(caller: Caller, action: Action, on: Subject): Verdict }
/** Limits that hold for everybody. Asked when saving and again before every start and Resume. */
export interface PolicyRules { check(compiled: Compiled, context: { project: ProjectId; trust: Trust; images: string[] }): Result<null> }

export type Trust = "trusted" | "untrusted" | "run_as_trusted";
export type Origin = { starter: "owner" | "trusted_author" | "authenticated" | "stranger" | "chat_rule"; code: { none: true } | { repositoryListed: boolean; sameRepository: boolean; onBranch: boolean }; text: { by: "trusted" | "stranger" | "unknown" }[] };
/** The lowest of who started it, the code and the text. A failed lookup counts as not trusted. */
export interface TrustRules { of(origin: Origin): { trust: Trust; because: string } }

// ---------------------------------------------------------------- knowledge and activity
export type KnowledgeKind = "lesson" | "finding" | "decision" | "how-to" | "pitfall" | "idea";
export type KnowledgeState = "suggested" | "in_use" | "still_true" | "rejected" | "retired";
export type Source = { kind: "link" | "run" | "commit" | "issue" | "file" | "person"; ref: string; atCommit?: string; quote?: string };
export type KnowledgeEntry = { id: KnowledgeId; project?: ProjectId; kind: KnowledgeKind; state: KnowledgeState; topic: string; title: string; appliesWhen: string; body: string; version: number; fromInternet: boolean; sources: Source[] };
export type KnowledgeDecision = "approve" | "reject" | "still_true" | "retire";
/** Follows knowledge.model.ts. */
export interface KnowledgeRules {
  onSuggest(entry: Omit<KnowledgeEntry, "id" | "state" | "version">, openSuggestions: number, saveByItself: boolean): Result<KnowledgeState>;
  onDecide(state: KnowledgeState, decision: KnowledgeDecision): Result<KnowledgeState>;
}

export type ActivityKind = "message" | "thinking" | "tool_call" | "mcp_call" | "command" | "file_edit" | "search" | "subagent" | "permission" | "question" | "plan" | "usage" | "error" | "unknown";
/** One format for what any agent does. Drivers write it, the activity view draws it. */
export type Activity = { id: string; parent?: string; kind: ActivityKind; status: "running" | "done" | "failed"; title: string; begin: Time; end?: Time; input?: unknown; result?: unknown };
export type LogLine = { at: Time; stream: "out" | "err"; text: string; position: number };
