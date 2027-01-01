// A contract: everything a client can ask of the server, and what the server tells by itself. Nothing here is ever a secret's value.
import type * as c from "@runvo/core";
import type { About } from "./about";
import type { SetupSave, SetupState, SetupSuggestion } from "./project-setup";

export type ProjectView = {
  id: c.ProjectId;
  name: string;
  paused: boolean;
  footer?: c.Footer;
  footerHint?: true;
  pause?: { since?: c.Time; until?: c.Time; note?: string };
  running: number;
  asks: number;
};
export type PipelineView = {
  id: c.PipelineId;
  project: c.ProjectId;
  name: string;
  on: boolean;
  version: number;
  lastRun?: RunLine;
  images: { name: string; state: "fetching" | "ready" | "failed"; problem?: string }[];
  savedInputsRevision?: number;
  savedInputs: { name: string; values: Record<string, c.Value>; complete: boolean }[];
};
export type PipelineProposalStatus = {
  id: c.ProposalId;
  project: c.ProjectId;
  pipeline?: c.PipelineId;
  state: "open" | "saved" | "rejected" | "replaced";
  reason?: string;
  savedPipeline?: c.PipelineId;
  savedVersion?: number;
  problems: c.Problem[];
  warnings?: { step: c.StepName; text: string }[];
};
export type PipelineProposal = PipelineProposalStatus & {
  keyName: string;
  why: string;
  yaml: string;
  baseYaml: string;
  basedOn?: number;
  changed: boolean;
};
export type PipelineCatalog = {
  agents: { login: c.LoginId; agent: c.AgentName; models: Choice[] }[];
  modelLists: c.ModelList[];
  savedAgents: Pick<SavedAgentView, "name" | "archived" | "versions">[];
  tools: {
    tool: c.ToolName /** Of the login. A tool without a login has none. */;
    name?: string;
    ready: boolean;
  }[];
  secrets: string[];
  connections: string[];
};
export type RunLine = {
  id: c.RunId;
  project: c.ProjectId;
  pipeline: c.PipelineId;
  name: string;
  state: c.RunState;
  startedBy: string;
  ending?: c.RunTriggerEnding;
  stop?: string;
  begin: c.Time;
  end?: c.Time;
  trust: c.Trust;
  waitingFor?: { id: c.RunId; name: string };
  /** What tells this run from the others of its pipeline: the pipeline's own `title`, or else the input `title` or the first text that was given. */
  title?: string;
  progress: StepLine[];
};
/** A step in a list of runs. The times and the open question are only there while the run isn't over. `doing` is what the agent did last, and when. */
export type StepLine = {
  name: c.StepName;
  group?: c.StepName;
  attempt?: c.AttemptId;
  state: StepView["state"];
  continuedAnyway?: true;
  fixResult?: true;
  couldntCheck?: true;
  retryAt?: c.Time;
  reason?: string;
  /** The last line of a script that failed, beside its reason. */
  words?: string;
  doing?: { title: string; kind?: c.ActivityKind; at?: c.Time };
  begin?: c.Time;
  end?: c.Time;
  ask?: { id: c.AskId; text: string; since: c.Time };
};
export type StepView = {
  fix?: { fixed: boolean; why: string };
  failureHelp?: string;
  repairDefault?: Omit<c.RepairChoice, "note">;
  explain?: { available: boolean; reason?: string; latest?: c.FailureExplanation };
  skills?: string[];
  memories?: string[];
  name: c.StepName;
  attempt?: c.AttemptId;
  state: c.AttemptState | "waiting";
  couldntCheck?: true;
  retryAt?: c.Time;
  reason?: string;
  /** The last line of a script that failed, beside its reason. */
  words?: string;
  begin?: c.Time;
  end?: c.Time;
  tool?: { name: c.ToolName; login?: string };
  tools?: { name: c.ToolName; login?: string }[];
  /** Only for an agent. `model` is the one that really works, as the CLI says. */
  model?: string;
  modelPick?: Pick<c.ModelPick, "choice" | "reasons">;
  quotaChanges?: {
    attempt: c.AttemptId;
    execution?: c.ExecutionId;
    from: string;
    to: string;
    started: boolean;
    files?: true;
  }[];
  calls?: number;
  callLimit?: number;
  quotaUntil?: c.Time;
  quotaExpiresAt?: c.Time;
  waitsFor?: { kind: Ask["kind"]; ask?: c.AskId; until?: c.Time }[];
  /** After a bad ending: what the agent may or may not have got or done. Resume shows it, and asks about an answer. */
  inDoubt?: ({ kind: "answer" } | { kind: "permission" | "call"; text: string })[];
  continuedAnyway: boolean;
  when?: { run: boolean; saw: Record<string, unknown> };
  executions: c.ExecutionId[];
  currentExecution?: c.ExecutionId;
  approval?: {
    id: c.AskId;
    message: string;
    shown: { name: string; value: string }[];
    /** Long texts are cut. `inbox.get` gives all of it. */
    shortened?: boolean;
    facts: { name: string; value: string }[];
    until?: c.Time;
    answer?: "approved" | "rejected";
    comment?: string;
    by?: string;
    at?: c.Time;
    basis?: string;
  };
};
type DrawingStep = { id: c.StepName; type: c.Step["type"]; continue_on_error?: boolean };
export type RunDrawing = {
  pipeline: {
    steps: (DrawingStep | { id: c.StepName; parallel: DrawingStep[]; fail_fast?: boolean })[];
  };
  steps: {
    step: DrawingStep;
    group?: c.StepName;
    repair?: { of: c.StepName; round: number };
    recheck?: { of: c.StepName; round: number; original: c.StepName };
    fixResult?: c.StepName;
  }[];
};
/** `basis` names what the page showed. A button sends it back, and the server refuses if the run has moved on. */
export type RunView = RunLine & {
  outsideReason?: string;
  replacedByStart?: true;
  review?: string;
  idea?: { id: c.KnowledgeId; project: c.ProjectId | null };
  version: number;
  compiled: RunDrawing;
  follows?: c.RunId;
  startedRuns?: c.RunId[];
  inputs: Record<string, c.Value>;
  repo?: string;
  ref?: string;
  commit?: string;
  steps: StepView[];
  groups?: Record<c.StepName, { state: StepView["state"]; reason?: string; couldntCheck?: true }>;
  diskBytes?: number;
  filesDeleted?: boolean;
  canFreeSpace?: true;
  spaceCleanupPending?: true;
  spaceFreedAt?: c.Time;
  buttons: c.Button[];
  basis: string;
};
export type StepGiven =
  | { type: "script"; image: string; command: string; env: string[]; secrets: string[] }
  | {
      type: "agent";
      agent?: string;
      model?: string;
      effort?: string;
      actualModel?: string;
      pickReasons?: string[];
      saved?: { name: string; version: number };
      timeout: string;
      callLimit: number;
      text:
        | { state: "template" | "skipped"; prompt: string }
        | {
            state: "recorded";
            prompt: string;
            messages: (Pick<c.AgentMessage, "id" | "kind" | "text"> & { inDoubt?: true })[];
          }
        | { state: "removed" };
    };
export type Ask = {
  whole?: { message: string; shown: { name: string; value: string }[] };
  closed?: boolean;
  id: c.AskId;
  run?: c.RunId;
  /** What the run is called in every list. */
  runName?: string;
  step?: c.StepName;
  kind: c.AskKind;
  waitLeavesUnclear?: true;
  canIgnore?: true;
  ignored?: { token: string; startedAgain?: c.RunId };
  tool?: c.ToolName;
  title: string;
  text: string;
  choices?: string[];
  until?: c.Time;
  basis: string;
};
export type IgnoredAsk = { id: c.AskId; token: string };
export type AgentUsage = {
  windows: (Omit<c.UsageWindow, "used"> & { used?: number })[];
  at?: c.Time;
  checking: boolean;
  failed: boolean;
};
export type Choice = {
  id: string;
  name: string;
  description?: string;
  efforts?: string[];
  default?: true;
  defaultEffort?: string;
};
export type ToolLoginView = Omit<c.ToolLoginRef, "accountId"> & {
  projects: c.ProjectId[];
  defaults: c.ProjectId[];
  enabled: boolean;
  ready: boolean;
  checking: boolean;
  problem?: string;
  otherAccount?: { account: string; candidate: c.ExecutionId };
};

export type SavedAgentView = {
  name: string;
  archived: boolean;
  versions: c.SavedAgentVersion[];
  pipelines: {
    id: c.PipelineId;
    project: c.ProjectId;
    name: string;
    version: number;
    uses: number[];
  }[];
};
export type AgentView = {
  login: c.LoginId;
  agent: c.AgentName;
  /** The CLI's name for people. */
  name: string;
  account?: string;
  /** `other_account`: the last sign-in was for `newAccount`; the owner says whether to use it. */
  state: "ready" | "signed_out" | "quota" | "checking" | "other_account";
  newAccount?: string;
  /** The sign-in that `newAccount` came from. `agent.accept` sends it back, so that the answer is for what the page showed. */
  candidate?: c.ExecutionId;
  problem?: string;
  slots: number;
  /** Steps that work with it now. */
  working: number;
  /** Those steps by name: signing out stops them. */
  workingOn?: { run: c.RunId; name: string; step: c.StepName }[];
  until?: c.Time;
};
export type WebCall = {
  event?: string;
  id: string;
  at: c.Time;
  state: "pending" | "checking" | "held" | "refused" | "skipped" | "started";
  run?: c.RunId;
  reason?: string;
  inputs?: Record<string, c.Value>;
  canStart?: boolean;
  textReview?: true;
};
export type TextReviewSummary = {
  id: string;
  event: string;
  pipeline: string;
  reason?: string;
  checking?: true;
  checkRound?: number;
  outside?: true;
};
export type TextReview = TextReviewSummary & {
  repository: string;
  original?: string;
  commit?: string;
  pipelineVersion: number;
  fork?: boolean;
  outsideReason?: string;
  blocked?: string;
  inputs?: Record<string, c.Value>;
  hosts?: Record<string, string[]>;
  texts: { name: c.EventTextName; value: string; author: string; editor: string | null }[];
  basis?: string;
};
export type RunStart = Omit<WebCall, "inputs"> & { follows: c.RunId };
export type ExampleNeed = {
  kind: "agent" | "connection" | "secret" | "tool" | "repository";
  name: string;
  missing: boolean;
};
export type PipelineExample = {
  name: string;
  about: string;
  yaml: string;
  group: string;
  needs: ExampleNeed[];
  offer?: "weekly" | "pull_request";
};
export type TriggerView = {
  project?: c.ProjectId;
  revision?: number;
  id: c.TriggerId;
  pipeline: c.PipelineId;
  kind: "http" | "github" | "gitlab" | "gmail" | "schedule" | "run";
  on: boolean;
  settings: Record<string, unknown>;
  address?: string;
  calls?: WebCall[];
  connected?: boolean;
  recovery?: {
    lastAt?: c.Time;
    fetched: number;
    problem?: string;
    missing?: { since: c.Time; oversized?: boolean };
    fetchedOnly?: { since: c.Time; count: number; rejected?: boolean };
    gap?: { from: c.Time; to: c.Time };
  };
  runStarts?: RunStart[];
  credential?: string;
  nextAt?: c.Time;
  lastResult?: {
    at: c.Time;
    plannedAt?: c.Time;
    outcome: "started" | "skipped" | "failed";
    reason: string;
    run?: c.RunId;
  };
  problem?: string;
};
export type ConnectionView = {
  id: string;
  kind: "github" | "gitlab" | "gmail" | "telegram" | "slack" | "tool" | "secret";
  name: string;
  state: "works" | "broken" | "unchecked";
  usedBy: { id: c.PipelineId; name: string }[];
  on?: boolean;
  address?: string;
  account?: string;
  problem?: string;
};
export type SecretView = {
  id: c.SecretId;
  project?: c.ProjectId;
  name: string;
  version: number;
  on: boolean;
  createdAt: c.Time;
  replacedAt?: c.Time;
  usedBy: { id: c.PipelineId; name: string }[];
  problem?: string;
};
/** `held`: so many bytes of its input and result aren't here, since it is large. `chat.activity` gives them, or `run.activity` with `one`. */
export type SentActivity = { activity: c.Activity; held?: number };
export type MessagePart =
  /** `writing`: more of it will come. */
  | { is: "text"; markdown: string; writing?: true }
  | ({ is: "activity" } & SentActivity)
  | { is: "run"; run: c.RunId }
  | { is: "ask"; ask: c.AskId }
  | {
      is: "proposal";
      id: c.ProposalId;
      action: c.Action;
      shown: string;
      needs: c.Verdict;
      basis: string;
    };
export type ChatMessageState =
  "waiting" | "not_sent" | "running" | "answered" | "failed" | "interrupted" | "stopped";
/** A file that the owner attached. `picture` was decided by its first bytes. */
export type ChatFile = {
  id: c.FileId;
  name: string;
  size: number;
  picture?: c.PictureType /** A restored backup did not have it. */;
  missing?: true;
};
/** `name` is what the CLI calls the model. */
export type ChatModel = c.ModelChoice & { name: string };
export type MainAgentLogin = Omit<AgentView, "login"> & {
  login?: c.LoginId;
  windows?: AgentUsage["windows"];
  defaultModel?: ChatModel;
};
export type ChatPreference = { favorite?: boolean; effort?: string };
export type MainAgent = {
  agents: MainAgentLogin[];
  model?: ChatModel;
  preferences?: Record<string, ChatPreference>;
  choice?: c.ModelChoice /** Why no turn can begin with this choice now. */;
  problem?: string;
};
export type SecretCard = {
  id: string;
  at?: c.Time;
  message?: string;
  requester: string;
  request: c.ChatSecretRequest;
  state: "open" | "pending" | "once" | "saved" | "declined" | "expired" | "again";
  name?: string;
  inbox?: true;
  expiresIn: number;
};
export type SecretRequestStatus = { id: string; state: SecretCard["state"]; name?: string };
export type ChatCard = {
  at?: c.Time;
  run?: c.RunId;
  id: c.ProposalId;
  message?: string;
  state: "open" | "doing" | "done" | "declined" | "expired" | "failed";
  question?: ReturnType<typeof import("@runvo/core").ownerQuestions.parse>;
  shown?: string;
  previous?: string;
  basis: string;
  result?: string;
  blocked?: string;
};
export type ChatRun = {
  id: c.RunId;
  message?: string;
  at?: c.Time;
  name: string;
  state: c.RunState;
  waitingFor?: "usage_reset";
  ending?: c.RunTriggerEnding;
  stop?: string;
  steps: Pick<StepLine, "name" | "state" | "reason" | "couldntCheck" | "retryAt">[];
};
type ChatAsk = Ask & { at?: c.Time; message?: string };
export type OpenConversation = Conversation & {
  cards?: ChatCard[];
  secretCards?: SecretCard[];
  runs?: ChatRun[];
  asks?: ChatAsk[];
  withoutAsking?: boolean;
  messages: Message[];
  paused: boolean;
  working: boolean;
  restored: boolean;
  /** Other conversations use all containers. */
  crowded: boolean;
  /** Counts from the next message. */
  model?: ChatModel;
  /** Why no message can be sent with this model now. */
  problem?: string;
  /** Attachments that are here but belong to no message yet. */
  unsent: ChatFile[];
  /** The agent's container is up, so what it left in the background may go on. */
  awake: boolean;
  /** The server's clock. */
  now: c.Time;
};
export type Message = {
  id: string;
  from: "person" | "agent" | "runvo";
  via: c.Entry;
  at: c.Time;
  state?: ChatMessageState;
  /** When the turn began and ended. */
  began?: c.Time;
  ended?: c.Time;
  problem?: string;
  reply?: MessagePart[];
  parts: MessagePart[];
  files?: ChatFile[];
  /** The id of the request that sent it, so that a page that lost the answer knows. */
  request?: string;
  quota?: { until?: c.Time };
  /** What it was sent with. */
  model?: ChatModel;
  /** The agent began a new session here, with the record of the conversation. */
  fresh?: true;
};
export type Conversation = {
  id: c.ConversationId;
  title: string;
  at?: c.Time;
  agent?: string;
  openCards?: number;
  kind: "normal" | "closed";
  about?: { run?: c.RunId; pipeline?: c.PipelineId };
};
/** A key for the CLI. It can never approve, permit, or read a secret, since a program on the computer could use it. */
export type KeyView = c.KeyScope & { lastUsed?: c.Time };
export type Page<T> = { items: T[]; next?: string };

export type WaitingStart = {
  id: string;
  project: c.ProjectId;
  pipeline: c.PipelineId;
  name: string;
  startedBy: string;
  at: c.Time;
  restartOf?: c.RunId;
  restartAt?: c.Time;
  reason: string;
  since: c.Time;
  stopping?: true;
};

export type StartCheck = {
  stoppedBy?: string;
  state: "checking" | "refused" | "started";
  problem?: string;
  reason?: string;
  run?: c.RunId;
  target?: { project: c.ProjectId; pipeline: c.PipelineId };
};

export type StandbyView = {
  standby: boolean;
  backupAt?: c.Time;
  originals: string[];
  recoveryMissing?: boolean;
  missedSchedules: { id: c.TriggerId; pipeline: c.PipelineId; name?: string; nextAt: c.Time }[];
  offSecrets: { id: string; name: string; problem?: string }[];
  offConnections: { id: string; name: string; problem?: string }[];
};

/** The answer of every operation. The questions are in `inputs.ts`. */
export interface Outputs {
  "project.list": ProjectView[];
  "project.setup": SetupState;
  "project.setup_look": SetupSuggestion;
  "project.setup_preview": SetupSave;
  "project.setup_save": SetupSave;
  "project.save": ProjectView;
  "project.footer.save": c.Footer;
  "project.footer.dismiss": null;
  "project.delete": null;
  "project.trusted_repos.get": { repos: string[] };
  "project.trusted_repos.set": { repos: string[] };
  "pipeline.list": Page<PipelineView>;
  "pipeline.get": PipelineView & { yaml: string };
  "pipeline.check": { problems: c.Problem[]; warnings?: PipelineProposalStatus["warnings"] };
  "pipeline.catalog": PipelineCatalog;
  "pipeline.propose": PipelineProposalStatus;
  "pipeline.proposal": PipelineProposalStatus | PipelineProposal;
  "pipeline.proposals": Page<PipelineProposal> & { openCount: number };
  "pipeline.decide_proposal": PipelineProposalStatus;
  "pipeline.save": PipelineView;
  "pipeline.delete": null;
  "pipeline.examples": PipelineExample[];
  "pipeline.save_inputs": PipelineView;
  "start.now": { run?: c.RunId; checking?: string; waitsFor?: c.AskId };
  "start.waiting": {
    items: WaitingStart[];
    serverTime?: c.Time;
    recent?: ({
      id: string;
      name: string;
      project: c.ProjectId;
      pipeline: c.PipelineId;
      at: c.Time;
      expiresAt: c.Time;
    } & ({ run: c.RunId } | { stoppedBy: string } | { problem: string }))[];
  };
  "start.stop": null;
  "start.get": StartCheck;
  "start.held": Page<{
    id: string;
    trigger: c.TriggerId;
    about: string;
    at: c.Time;
    event?: string;
    canStart?: boolean;
    recoveredAt?: c.Time;
  }>;
  "start.release": null;
  "run.list": Page<RunLine>;
  "run.get": RunView;
  "run.press": RunView & { checking?: string };
  "run.log": { lines: c.LogLine[]; next: number; over: boolean; missing?: string };
  "run.inspect": {
    run:
      | RunView
      | (Omit<RunLine, "title" | "progress" | "startedBy"> & {
          basis: string;
          steps: Pick<StepView, "name" | "state">[];
        });
    questions: Pick<Ask, "id" | "step" | "kind" | "title" | "text" | "choices" | "until">[];
    needsOwner: boolean;
    hidden?: true;
  };
  "run.page": { text?: string; next?: string; hidden?: true; missing?: string };
  "run.activity": Page<c.Activity & { held?: number }>;
  "run.given": StepGiven;
  "run.files": {
    id: c.FileId;
    step: c.StepName;
    name: string;
    size: number;
    preview: "text" | "image" | "none";
  }[];
  "inbox.list": Page<Ask> & {
    openCount?: number;
    textReviews?: TextReviewSummary[];
    outsideOverflow?: number;
    openSecretRequests?: number;
  };
  /** An approval with its whole texts, exactly as they were asked. */
  "inbox.ignore": IgnoredAsk[];
  "inbox.move_back": c.AskId[];
  "inbox.get": { message: string; shown: { name: string; value: string }[] };
  "inbox.answer": null;
  "inbox.permit": null;
  "inbox.approve": null;
  "inbox.allow_more_work": null;
  "inbox.finish": null;
  "agent.list": AgentView[];
  "agent.usage": AgentUsage;
  "agent.refresh_usage": null;
  "agent.choices": { models: Choice[]; at: c.Time };
  "agent.sign_in": { terminal: string };
  "agent.accept": null;
  "agent.sign_out": null;
  "agent.model_lists": c.ModelList[];
  "agent.save_model_list": c.ModelList;
  "agent.delete_model_list": null;
  "agent.saved": SavedAgentView[];
  "agent.save": { name: string; version: number };
  "agent.archive": null;
  "agent.delete": null;
  "agent.update_pipelines": { id: c.PipelineId; result: c.Result<PipelineView> }[];
  "skill.list": c.SkillInfo[];
  "skill.get": c.Skill;
  "skill.save": { id: string };
  "skill.switch": null;
  "skill.delete": null;
  "trigger.text_review": TextReview;
  "trigger.decide_text": null;
  "trigger.list": Page<TriggerView>;
  "trigger.save": TriggerView;
  "trigger.check": TriggerView;
  "trigger.ack_gap": null;
  "trigger.delete": null;
  "trigger.switch": TriggerView;
  "connection.list": ConnectionView[];
  "connection.save": ConnectionView;
  "connection.test": ConnectionView;
  "connection.switch": ConnectionView;
  "connection.delete": null;
  "secret.save": SecretView;
  "secret.list": SecretView[];
  "secret.switch": SecretView;
  "secret.delete": null;
  "tool.list": ToolLoginView[];
  "tool.names": c.ToolName[];
  "tool.definitions": c.SavedTool[];
  "tool.prepare": { ticket: c.ExecutionId; previous?: string; digest: string; url?: string };
  "tool.install": null;
  "tool.enable": null;
  "tool.remove": null;
  "tool.save": c.LoginId;
  "tool.sign_in": { terminal: string; tool?: c.ToolName };
  "tool.accept": null;
  "tool.test": null;
  "tool.switch_off": null;
  "tool.delete": null;
  "knowledge.search": Page<c.Memory> & { topics: { topic: string; count: number }[] };
  "knowledge.learning": c.LearningView;
  "knowledge.learning_save": null;
  "knowledge.learning_start": null;
  "knowledge.learning_log": c.LearningLog;
  "knowledge.get": c.MemoryDetail;
  "knowledge.ideas": c.Idea[];
  "knowledge.idea_start": Outputs["start.now"];
  "knowledge.idea_link": null;
  "knowledge.idea_done": null;
  "knowledge.idea_answer": null;
  "knowledge.idea_compare": {
    before: c.IdeaNumbers;
    after: c.IdeaNumbers;
    enough: boolean;
    comparedMs: number;
  };
  "knowledge.save": c.Memory;
  "knowledge.decide": null;
  "knowledge.export": Uint8Array<ArrayBuffer>[];
  "knowledge.link": null;
  "chat.secret_give": null;
  "chat.secret_answer": null;
  "chat.secret_inbox": SecretCard[];
  "secret.request": SecretRequestStatus;
  "secret.request_status": SecretRequestStatus;
  "chat.settings": MainAgent;
  "chat.configure": null;
  "chat.choose": null;
  "chat.preference": null;
  "chat.rename": null;
  "chat.upload": ChatFile;
  "chat.drop_file": null;
  "chat.get": OpenConversation;
  /** One activity with everything that `held` kept back. */
  "chat.activity": c.Activity;
  "chat.pending": null;
  "chat.delete": null;
  "chat.list": Page<Conversation>;
  "chat.open": OpenConversation;
  "chat.send": Message;
  "chat.stop_turn": null;
  "chat.without_asking": null;
  "chat.answer_owner": null;
  "chat.decide_proposal": null;
  "notification.webhook_list": {
    addresses: c.WebhookView[];
    pipelines: { id: c.PipelineId; name: string }[];
    standby: boolean;
  };
  "notification.webhook_save": { signingSecret?: string };
  "notification.webhook_switch": null;
  "notification.webhook_delete": null;
  "notification.webhook_test": null;
  "notification.telegram_status": c.TelegramSettings;
  "notification.telegram_save": null;
  "notification.telegram_switch": null;
  "notification.telegram_remove": null;
  "notification.telegram_unlink": null;
  "notification.telegram_test": {
    name: string /** A message went to the linked account. */;
    sent: boolean;
  };
  "notification.status": { enabled: boolean; standby: boolean };
  "notification.prepare": { publicKey: string };
  "notification.enable": null;
  "notification.disable": null;
  "notification.desktop_status": { enabled: boolean; standby: boolean };
  "notification.desktop_switch": null;
  "notification.desktop_read": { through: string; checkpoint?: string; messages: c.PushMessage[] };
  "notification.test": null;
  "person.me": {
    id: c.UserId;
    name: string;
    entry: c.Entry;
    keyMay?: c.KeyScope["may"];
    keyPropose?: true;
    /** Sent back in the header `x-runvo-csrf` with every write. */
    csrf: string;
  };
  "person.sign_in": null;
  "person.sign_out": null;
  "person.pair": { code: string; until: c.Time };
  "person.keys": KeyView[];
  "person.make_key": { key: string; view: KeyView };
  "person.revoke_key": null;
  "system.status": {
    openChatCards?: number;
    backupProblem?: string;
    backupTimeZoneNeeded?: boolean;
    /** Empty for a stranger. */
    version: string;
    api: number;
    needsSetUp: boolean;
    updating?: true;
    signedIn: boolean;
    paused?: { since?: c.Time; until?: c.Time; note?: string };
    lastStopAt?: c.Time;
    stopping?: { left: number; done: boolean; unclear?: number };
    locked?: string;
    standby?: { backupAt?: c.Time; originals: string[]; recoveryMissing?: boolean };
    problems: c.Problem[];
    recoveryConfirmed: boolean;
  };
  "system.about": About;
  "system.pause": null;
  "system.stop_everything": null;
  "system.space_to_free": { runs: number; bytes?: number; basis: string };
  "system.free_up_space": { runs: number };
  "system.settings": Record<string, unknown>;
  "system.save_settings": null;
  "system.backups": BackupView;
  "system.backup_settings": null;
  "system.backup_now": null;
  "system.backup": { file: c.FileId; path: string; size: number; sealed: boolean };
  "system.standby": StandbyView;
  "system.go_live": { originals: string[]; claimed: string };
  "system.recovery_make": { key: string };
  "system.recovery_confirm": null;
  "system.audit": Page<{ at: c.Time; who: string; action: c.AuditAction; about: string }>;
  "person.set_up": null;
}

/** What the server tells open pages by itself. Each has a number, so a client that was away gets what it missed, or `start_over`. */
export type LiveEvent = { number: number } & (
  | { is: "run"; run: Omit<RunView, "inputs"> }
  | { is: "log"; execution: c.ExecutionId; lines: c.LogLine[] }
  | ({ is: "activity"; attempt: c.AttemptId } & SentActivity)
  | { is: "asks"; open: number }
  | { is: "message"; conversation: c.ConversationId; message: Message }
  /** Part `index` of the reply to a message is new or has changed. */
  | {
      is: "reply";
      conversation: c.ConversationId;
      message: string;
      index: number;
      part: MessagePart;
    }
  | {
      is: "changed";
      what:
        | "projects"
        | "pipelines"
        | "agents"
        | "tools"
        | "skills"
        | "triggers"
        | "connections"
        | "knowledge"
        | "system"
        | "chat";
    }
  | { is: "start_over" }
);

export type BackupSettings = {
  frequency: "off" | "daily" | "weekly";
  hour: number;
  timeZone: string;
  limitBytes: number;
};
export type BackupFile = {
  name: string;
  at: number;
  size: number;
  source: "automatic" | "manual" | "update" | "other";
  sealed?: boolean;
  missing?: number;
};
export type BackupView = {
  settings: BackupSettings;
  files: BackupFile[];
  totalBytes: number;
  automaticBytes: number;
  freeBytes?: number;
  last?: { at: number; text: string };
  problem?: string;
  recoveryRequired: boolean;
  standby: boolean;
  running: boolean;
};
