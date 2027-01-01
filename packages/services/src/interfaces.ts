// What the app does. Pages, triggers, bots, the CLI and the main agent all end up here, so a rule holds for all of them.
import type { LiveEvent, Operations, Topic } from "@runvo/api";
import type * as c from "@runvo/core";
import type {
  Incoming,
  Job,
  Listener,
  Ports,
  ReadTx,
  Row,
  ShimAnswer,
  ShimCommand,
  Tx,
} from "@runvo/ports";

type Of<Group extends string> = Extract<c.Action, `${Group}.${string}`>;
/** A module answers all operations of its groups. A missing one doesn't compile. */
export type Handles<Group extends string> = {
  [A in Of<Group>]: (
    who: c.Caller,
    input: Operations[A]["in"],
    request: c.RequestId,
  ) => Promise<c.Result<Operations[A]["out"]>>;
};

/** Somebody at the door: not signed in yet, or a caller. `session` and `listener` come from the web layer. */
export type Visitor = {
  caller?: c.Caller;
  operation?: { confirm: unknown };
  session?: string;
  chatApproved?: true;
  listener: Listener;
  address: string;
};
/** The one way in: checks sign-in, input and access, then calls the module, then writes the audit row. A repeated request id gets the first answer again.
 *  If the app stopped before it could answer, a repeat isn't done again: the person is told to look first. */
export interface Door {
  review<A extends c.Action>(
    who: Visitor,
    action: A,
    input: unknown,
  ): c.Result<Operations[A]["in"]>;
  handle<A extends c.Action>(
    who: Visitor,
    action: A,
    input: unknown,
    request?: c.RequestId,
  ): Promise<c.Result<Operations[A]["out"]>>;
}

export interface Projects extends Handles<"project"> {}
export interface Pipelines extends Handles<"pipeline"> {
  prepareSave(
    tx: ReadTx,
    project: c.ProjectId,
    yaml: string,
    before?: Row<"pipelines">,
  ): c.Result<{
    compiled: c.Compiled;
    save(tx: Tx, who: c.Caller): c.Result<Operations["pipeline.save"]["out"]>;
  }>;
  updateAgent(
    who: c.Caller,
    id: c.PipelineId,
    basedOn: number,
    name: string,
    version: number,
  ): c.Result<Operations["pipeline.save"]["out"]>;
  compiled(
    id: c.PipelineId,
    version?: number,
  ): c.Result<{ compiled: c.Compiled; version: number; images: string[] }>;
}
export type StartRequest = {
  confirmWaiting?: boolean;
  keyName?: string;
  restartOf?: c.RunId;
  idea?: c.KnowledgeId;
  eventCheckout?: { repo: string; commit?: string; repositoryId: c.ProviderId };
  pipeline: c.PipelineId;
  inputs: Record<string, c.Value>;
  by: c.Actor;
  startKey: string;
  origin: c.Origin;
  tapped: boolean;
  chatStops?: c.RunId[];
  endedStates?: c.RunTriggerEnding[];
};
/** From "something wants a run" to a run or a refusal: inputs, commit, trust, approval, pause, waiting line. */
export interface Starts extends Handles<"start"> {
  request(
    tx: Tx,
    start: StartRequest,
  ): c.Result<{ run?: c.RunId; ask?: c.AskId; held?: true }> /** The job `check_start`. */;
  check(start: string): Promise<void>;
}
/** The engine. The only one that writes runs, attempts and executions; decides nothing itself but asks `RunRules`. */
export interface Runs extends Handles<"run"> {
  workspace(who: c.Caller, run: string, attempt: string): c.Result<AsyncIterable<string>>;
  /** For a run as trusted, pass the exact login folders named in the approval. */
  create(
    tx: Tx,
    start: StartRequest,
    compiled: c.Compiled,
    trust: c.Trust,
    approvedAgentLogins?: { id: c.LoginId; folder: string }[],
    approvedHosts?: string[],
  ): c.RunId;
  repeatOutside(
    tx: Tx,
    run: Row<"runs">,
    target: NonNullable<Row<"start_requests">["outsideAgain"]>,
    by: c.Actor,
  ): c.Result<null>;
  apply(
    tx: Tx,
    run: c.RunId,
    event: c.RunEvent,
  ): c.Result<null> /** At boot, regularly, and after losing the runner. */;
  reconcile(): Promise<void> /** Takes jobs until stopped. */;
  work(): { stop(): Promise<void> };
  stopAll(tx: Tx, by?: c.Actor): void;
}
/** Everything that waits for a person, whatever asked. */
export interface Inbox extends Handles<"inbox"> {
  ask(
    tx: Tx,
    ask: {
      run?: c.RunId;
      attempt?: c.AttemptId;
      kind: c.AskKind;
      text: string;
      choices?: string[];
      mayAnswer: c.UserId[];
      until?: c.Time;
    },
  ): c.AskId;
  close(tx: Tx, ask: c.AskId, why: "answered" | "expired" | "cancelled"): void;
}
/** Agent logins, model lists, and the live line to each shim. The slots are counted with those of the scripts (runs/change.ts). */
export interface Agents extends Handles<"agent"> {
  mainViews(): import("@runvo/api").MainAgentLogin[];
  /** What agent steps of a pipeline ask for and can't have. */
  check(compiled: c.Compiled): c.Result<null>;
  /** Saves what the agent says until its execution is over. Following twice is the same. */
  follow(execution: c.ExecutionId): Promise<void>;
  /** After the end: saves what is still in the spool. Throws if that can't be read. */
  drain(execution: c.ExecutionId): Promise<void>;
  /** Undefined without a line, or if it ended before the answer: send the same command again. */
  send(execution: c.ExecutionId, command: ShimCommand): Promise<ShimAnswer | undefined>;
  close(): void;
  /** Ends containers in which an agent only waits for a person. Its step goes on in a new one after the answer. */
  rest(): Promise<void>;
  /** Works on a job of a login. Answers after how many milliseconds it wants to be called again. */
  perform(
    job: Extract<
      Job["job"],
      { do: "sign_in" | "ask_models" | "ask_usage" | "stop_usage" | "clean_login" }
    >,
  ): Promise<number | undefined>;
  /** Ends open sign-ins and usage checks, and returns what "Stop everything" must wait for. */
  stopSignIns(tx: Tx): string[];
  /** The execution behind the terminal of an open sign-in. Undefined too while the app is locked or a standby copy. */
  terminal(id: string): c.ExecutionId | undefined;
}
export interface Tools extends Handles<"tool"> {
  prepared(tool: string, ticket: c.ExecutionId): c.SavedTool | undefined;
  perform(kind: "tool_sign_in" | "tool_test", id: c.LoginId): Promise<number | undefined>;
  terminal(id: string): c.ExecutionId | undefined;
  stopSignIns(tx: Tx): string[];
}
export type RepositoryDelivery = {
  event: c.WebhookEvent;
  headKey?: string;
  objectKey?: string;
  verifiedCommit?: string;
  textEdit?: true;
  subjectNode?: string;
  commentNode?: string;
  subjectVersion?: number;
  commentVersion?: number;
  confidential?: boolean;
};

export type RepositoryFacts = {
  sourceRepositoryId?: c.ProviderId;
  baseBranch?: string;
  branch?: string;
  resolvedCommit?: string;
  authors: c.AuthorAnswer[];
  lastEditors: c.LastEditors;
  textRevisions: Partial<Record<c.EventTextName, number | null>>;
  names: Map<number, string>;
  subjectRevision?: number;
  commentRevision?: number;
  texts: c.EventText[];
  identity?: number;
  sender?: c.WebhookEvent["sender"];
  subjectUrl?: string;
  confidential?: boolean;
};

export type RepositoryEvent = {
  deliveryId: unknown;
  repository: unknown;
  test?: boolean;
  edit?: boolean;
  details: Omit<RepositoryDelivery, "event" | "headKey" | "objectKey" | "verifiedCommit">;
};

export interface Triggers extends Handles<"trigger"> {
  saveRepositoryIn(
    tx: Tx,
    who: c.Caller,
    input: Operations["trigger.save"]["in"],
  ): c.Result<{ row: Row<"triggers"> }>;
  arrived(trigger: c.TriggerId, event: Incoming): c.Result<null> /** Schedules that are due. */;
  due(now: c.Time, trigger?: c.TriggerId): void;
  checkRepositoryHooks(): Promise<void>;
  hasHttp(id: c.TriggerId): boolean;
  repositoryHook(id: c.TriggerId): c.EventProvider | undefined;
  http(
    id: c.TriggerId,
    key: string | undefined,
    body: Uint8Array,
    verify: (mode: "bearer" | "hmac", secret: string) => boolean,
    proof: string[],
  ): string | undefined;
  dispatchHttp(start: string): void;
  repository(
    kind: c.EventProvider,
    id: c.TriggerId,
    headers: Record<string, unknown>,
    body: Uint8Array,
    verify: (secret: string) => boolean,
  ): Promise<string | undefined>;
  /** Both repository providers use the existing dispatch and expiry jobs. */
  dispatchGitHub(start: string): Promise<void>;
  recheckTextStart(start: string): Promise<c.Result<{ limitedUntil?: number }>>;
  expireGitHub(start: string): void;
  expireHttp(start: string): void;
}
export interface Connections
  extends Omit<Handles<"connection" | "secret">, "secret.request" | "secret.request_status"> {
  forStep(
    tx: Tx,
    project: c.ProjectId,
    names: string[],
    trust: c.Trust,
  ): c.Result<{ id: c.SecretId; version: number; as: string }[]>;
  forCheckout(
    tx: ReadTx,
    name: string,
    origin: string,
    version?: number,
  ): c.Result<{ id: c.SecretId; version: number; value: string }>;
}
export interface Knowledge extends Handles<"knowledge"> {}
/** Conversations with the main agent, and its control tools. */
export interface Chat
  extends Handles<"chat">,
    Pick<Handles<"secret">, "secret.request" | "secret.request_status"> {
  openCount(): number;
  work(id: c.ConversationId, allowed: () => boolean): Promise<number | undefined>;
  stopAll(tx: Tx): c.ExecutionId[];
  fences(): Promise<void>;
  runnerLost(): void;
  /** Ends the containers in which no turn runs, so that an update needn't wait for them. */
  rest(): Promise<void>;
  /** Deletes the attachments that nobody needs any more. False: not now. */
  tidyFiles(): Promise<boolean>;
  /** The bytes of a file that `chat.upload` announced. Sending them again is safe; the newest attempt counts. */
  receive(
    file: c.FileId,
    bytes: AsyncIterable<Uint8Array>,
  ): Promise<c.Result<import("@runvo/api").ChatFile>>;
  file(
    file: c.FileId,
  ): c.Result<{ file: import("@runvo/api").ChatFile; bytes: AsyncIterable<Uint8Array> }>;
  /** One part of a reply as it is now. */
  reply(
    conversation: c.ConversationId,
    message: string,
    index: number,
  ): import("@runvo/api").MessagePart | undefined;

  message(
    conversation: c.ConversationId,
    from: c.Caller,
    messageId: string,
    text: string,
  ): c.Result<null>;
  tool(
    conversation: c.ConversationId,
    action: c.Action,
    input: unknown,
  ): Promise<c.Result<unknown>>;
}
export interface People extends Handles<"person"> {
  verifyPassword(password: string): Promise<c.Result<null>>;
  /** Who a cookie belongs to on this listener. Also checks the CSRF value of a write. */
  callerOf(
    proof: { cookie?: string; csrf?: string; write: boolean },
    listener: Listener,
  ): c.Result<c.Caller>;
  /** Who a CLI key (`Authorization: Bearer`) belongs to. Never on the public address. Wrong keys are limited per address, apart from passwords. */
  callerByKey(
    key: string,
    listener: Listener,
    address: string,
    desktopFeed?: boolean,
  ): c.Result<c.Caller>;
  /** The answer of `person.sign_in` and `person.set_up` is only "ok"; the web layer sets this cookie. */
  open(
    proof: Operations["person.sign_in"]["in"] | Operations["person.set_up"]["in"],
    listener: Listener,
    address: string,
  ): Promise<c.Result<{ cookie: string; until: c.Time }>>;
  close(cookie: string, device?: string): void;
  /** For whoever has the computer: sets the owner's password and ends all browser sessions. Never reachable through the `Door`. */
  resetPassword(password: string): Promise<c.Result<null>>;
  /** Makes the setup code if nobody has signed up yet, to print it in the server's log. */
  setUpCode(): string | undefined;
}
export interface System extends Handles<"system"> {
  pausedAt(
    project: c.ProjectId,
    at: c.Time,
  ): boolean /** Why the app is locked (CONTRACTS 11.2). */;
  locked(): string | undefined;
  standby(): { backupAt?: c.Time; originals: string[]; recoveryMissing?: boolean } | undefined;
  backupFromHost(hooksEnabled?: boolean): ReturnType<Handles<"system">["system.backup"]>;
  configureBackup(options: import("./system/backup").BackupRuntimeOptions): void;
  tickBackups(): Promise<void>;
  ensureLiveClaim(): Promise<boolean>;
  liveClaimed(): boolean;
  lock(reason: string): Promise<void>;
  problem(key: string, text: string | undefined): void;
}
/** Tells people through their channels, once each, and updates copies that are answered. */
export interface Notifier {
  tell(tx: Tx, who: c.UserId, about: { ask?: c.AskId; run?: c.RunId; text: string }): void;
}
/** Tells open pages. Reads the saved events, so nothing is announced that a crash could take back. */
export interface Live {
  follow(who: c.Caller, topics: Topic[], after?: number): AsyncIterable<LiveEvent>;
}

/** The modules of M1a. */
export type Services = {
  door: Door;
  projects: Projects;
  pipelines: Pipelines;
  starts: Starts;
  runs: Runs;
  inbox: Inbox;
  chat: Chat;
  agents: Agents;
  tools: Tools;
  skills: Handles<"skill">;
  knowledge: Knowledge;
  people: People;
  system: System;
  triggers: Triggers;
  live: Live;
  connections: Connections;
};
/** Each module is made from the ports; it finds the others through `all()`, and only after everything is made. */
export type Make<M> = (ports: Ports, all: () => Services) => M;
