// Every table of `app.db` in M1a, and the one service that writes it. Later milestones add theirs.
import type {
  Action,
  Activity,
  Actor,
  AgentName,
  AskId,
  AskKind,
  AttemptId,
  AuditAction,
  Compiled,
  ConversationId,
  Entry,
  ExecutionId,
  FileId,
  Footer,
  IdeaAnswer,
  KnowledgeId,
  KnowledgeKind,
  KnowledgeState,
  LearningLog,
  LearningResult,
  LearningSettings,
  LoginId,
  MemorySnapshot,
  Origin,
  PictureType,
  PipelineId,
  ProjectId,
  ProviderId,
  PushItem,
  PushQueue,
  PushSubscription,
  RequestId,
  RunFacts,
  RunId,
  RunState,
  SessionCheck,
  SkillContent,
  SkillInfo,
  Source,
  StepFooter,
  StepName,
  TelegramNotice,
  TelegramPreferences,
  Time,
  TriggerId,
  Trust,
  UsageWindow,
  UserId,
  Value,
  WebhookView,
} from "@runvo/core";
import type { ExecutionFacts } from "@runvo/protocol";
import type { ModelChoice } from "./outside";

type Choice = import("@runvo/core").ModelChoice;

export type SkillSnapshot = { hash: string; entries: { name: string; revision: string }[] };

export type SavedWebhook = WebhookView & { sealed: string; signing?: string; revision: number };

export type TelegramAction =
  | { kind: "ask"; ask: AskId; basis: string; choice?: number; yes?: boolean }
  | { kind: "start"; pipeline: PipelineId; version: number }
  | { kind: "stop"; run: RunId; basis: string };
export type TelegramItem =
  | { secretRequest: string }
  | { ask: AskId; basis: string }
  | { ask: AskId; unclear: { reason?: string; words?: string; agent?: true } }
  | {
      run: RunId;
      state: TelegramNotice | "stopped" | "couldnt_check";
      step?: string;
      reason?: string;
      words?: string;
      agent?: true;
    };

export interface Tables {
  conversations: {
    id: ConversationId;
    title: string;
    /** The owner gave the title, so it stays. */
    named?: true;
    draft?: true;
    titleMessage?: string;
    /** Counts from the next message. */
    choice?: Choice;
    updated?: string;
    lastAgent?: string;
    request: string;
    at: Time;
    deleted?: true;
    withoutAsking?: boolean;
    toolCalls?: Time[];
    stopMark?: string;
    restored?: true;
    generation?: number;
    box?: {
      generation: number;
      id: ExecutionId;
      agent: string;
      login: LoginId;
      folder: string;
      model: string;
      effort?: string;
      attempted?: true;
      toolAccess?: true;
      /** It was given a secret to use once. Its own notes may hold it, so they go when it ends. */
      secret?: true;
      resumed?: true;
      ready?: true;
      stop?: true;
      fenced?: true;
      checkpoint?: Time;
      cursor: number;
      turn: number;
      idleAt: Time;
      message?: string;
      deadline?: Time;
      handed?: true;
    };
    sessions?: Record<string, ExecutionId>;
    resumes?: Record<string, NonNullable<Tables["conversations"]["resume"]>>;
    resume?: {
      id: string;
      check: SessionCheck;
      agent: string;
      folder: string;
      model: string;
      effort?: string;
    };
  };
  chat_secrets: {
    id: string;
    conversation?: ConversationId;
    message?: string;
    delivery?: string;
    stopMark?: string;
    program?: string;
    requester: string;
    request: import("@runvo/core").ChatSecretRequest;
    at: Time;
    state: "open" | "pending" | "once" | "saved" | "declined" | "expired" | "again";
    name?: string;
    answered?: Time;
    target?: string;
  };
  chat_cards: {
    id: import("@runvo/core").ProposalId;
    conversation: ConversationId;
    message: string;
    delivery: string;
    stopMark?: string;
    at: Time;
    state: "open" | "doing" | "done" | "declined" | "expired" | "failed";
    question?: ReturnType<typeof import("@runvo/core").ownerQuestions.parse>;
    operation?: Action;
    input?: unknown;
    basis?: string;
    shown?: string;
    previous?: string;
    result?: string;
    run?: RunId;
    checking?: string;
    notified?: "waiting" | "ended";
    notifiedAsks?: string[];
    stops?: RunId[];
    automatic?: boolean;
    approvedBy?: UserId;
    approvedEntry?: Entry;
  };
  chat_messages: {
    id: string;
    conversation: ConversationId;
    request: string;
    at: Time;
    text: string;
    via: import("@runvo/core").Entry;
    automatic?: true;
    notice?: string;
    /** What it was sent with, and what the CLI called that model. */
    choice?: Choice & { name: string };
    files?: FileId[];
    /** The agent got the record of the conversation with it. */
    fresh?: true;
    state: "waiting" | "not_sent" | "running" | "answered" | "failed" | "interrupted" | "stopped";
    order: string;
    retried?: string[];
    removed?: true;
    answer?: string;
    activities?: Activity[];
    problem?: string;
    began?: Time;
    ended?: Time;
    turnOrder?: string;
    contextFiles?: string[];
    quota?: { until?: Time };
  };
  chat_files: {
    id: FileId;
    conversation: ConversationId;
    at: Time;
    name: string;
    size: number;
    /** All of it is safely on disk. */
    hash?: string;
    picture?: PictureType;
    message?: string;
    /** Its name in the agent's folder. */
    as?: string;
    /** To be deleted, here and in the agent's folder. */
    gone?: true;
    /** The restored backup did not have it. */
    missing?: true;
  };

  idea_runs: {
    id: RunId;
    run_id: RunId;
    item_id: KnowledgeId;
    change_ref?: string;
    published_refs?: string[];
    change_edits?: [string, string][];
  };
  idea_answers: IdeaAnswer & { item_id: KnowledgeId };
  idea_merges: { id: string; at: Time };
  telegram_bot: TelegramPreferences & {
    id: string;
    generation: string;
    sealed?: string;
    on: boolean;
    deliveryGeneration?: string;
    offset?: number;
    offsetAt?: Time;
    account?: { id: string; name: string; user: UserId };
    pairing?: { hash: string; until: Time; tries: number; user: UserId };
    problem?: string;
    delivery?: string;
  };
  telegram_updates: {
    id: RequestId;
    generation: string;
    remote: number;
    at: Time;
    text?: string;
    replyTo?: number;
    replyRef?: string;
    callback?: { id: string; data: string; message: number };
    decision?: true;
    confirmation?: string;
  };
  telegram_questions: { id: string; ask: AskId; message: string };
  telegram_messages: {
    id: string;
    generation: string;
    at: Time;
    items?: TelegramItem[];
    pending?: true;
    /** When a notice goes out. Until then more can join it. */
    sendAt?: Time;
    /** When it went out, or was last tried. */
    sentAt?: Time;
    actions?: Record<string, TelegramAction>;
    text?: string;
    buttons?: { label: string; action: TelegramAction }[];
    replies?: { ask: AskId; basis: string; number?: number }[];
    callback?: string;
    question?: true;
    deliveryGeneration?: string;
    deferred?: true;
    remote?: number;
    copies?: number[];
    replyRef?: string;
    retryFrom?: Time;
    failures?: number;
    shown?: string;
    shownButtons?: number[];
    consumed?: RequestId;
  };
  learners: {
    id: ProjectId;
    settings: LearningSettings;
    nextAt?: Time;
    lastStart?: Time;
    lastRunId?: ExecutionId;
    since?: Time;
    last?: LearningResult;
  };
  learning_sessions: {
    id: ExecutionId;
    project: ProjectId;
    at: Time;
    active: boolean;
    settings: LearningSettings;
    result: LearningResult;
    execution: ExecutionId;
    started?: Time;
    retryAt?: Time;
    retried?: true;
    stop?: string;
    input?: {
      text: string;
      runs: RunId[];
      lessons: { id: KnowledgeId; version: number }[];
      through: Time;
    };
    selection?: { agent: string; model?: string; effort?: string; instructions?: string };
    log: LearningLog["log"];
    currentLog?: LearningLog["log"];
    note?: string;
  };
  knowledge_items: {
    id: KnowledgeId;
    project_id: ProjectId | null;
    kind: KnowledgeKind;
    state: KnowledgeState;
    topic?: string;
    from_internet?: number;
    always_given?: number;
    learning_id?: ExecutionId;
    version: number;
    created_at: Time;
    confirmed_at?: Time;
    done_at?: Time;
    attempt_id?: AttemptId;
  };
  knowledge_versions: {
    id: string;
    item_id: KnowledgeId;
    version: number;
    title: string;
    applies_when: string;
    body: string;
    actor: Actor;
    run_id?: RunId;
    step_id?: StepName;
    reason?: string;
    created_at: Time;
  };
  knowledge_decisions: {
    id: string;
    item_id: KnowledgeId;
    version: number;
    decision: "approve" | "reject" | "still_true" | "retire" | "edit";
    actor: Actor;
    reason?: string;
    at: Time;
  };
  knowledge_sources: {
    id: string;
    item_id: KnowledgeId;
    version: number;
    kind: Source["kind"];
    ref: string;
    web_ref?: string;
    at_commit?: string;
    quote?: string;
    seen_at: Time;
  };
  knowledge_links: {
    id: string;
    from_id: KnowledgeId;
    to_id: KnowledgeId;
    relation: "supports" | "contradicts" | "part_of" | "replaces" | "led_to";
  };
  knowledge_uses: {
    id: string;
    item_id: KnowledgeId;
    version: number;
    run_id: RunId;
    step_id: StepName;
    attempt_id: AttemptId;
    how: "given" | "searched";
    verdict?: "helped" | "not_needed" | "wrong";
    sentence?: string;
    feedback_at?: Time;
    reviewed?: number;
    at: Time;
  };
  knowledge_proposals: {
    id: KnowledgeId;
    target_id: KnowledgeId;
    target_version: number;
    other_id?: KnowledgeId;
    other_version?: number;
    action:
      | "edit"
      | "wrong"
      | "double"
      | "replaces"
      | "supports"
      | "contradicts"
      | "part_of"
      | "confirm"
      | "feedback";
    feedback?: NonNullable<import("@runvo/core").Memory["wrongReports"]>;
    reason: string;
  };
  knowledge_calls: { id: string; project_id: ProjectId; result: string };
  /** Skills. Revisions are immutable, including when a skill is edited or deleted. */
  skills: SkillInfo;
  skill_revisions: SkillContent & { id: string; retired?: true };
  /** Projects */
  projects: {
    id: ProjectId;
    name: string;
    createdBy: Actor;
    createdAt: Time;
    removedAt?: Time;
    footer?: Footer;
    footerHint?: "pending" | "seen";
    webhooks?: SavedWebhook[];
  };
  /** Pipelines */
  pipelines: {
    id: PipelineId;
    project: ProjectId;
    name: string;
    on: boolean;
    version: number;
    savedInputsRevision?: number;
    removedAt?: Time;
  };
  model_lists: {
    id: string;
    levels: import("@runvo/core").ModelLevels;
    version: number;
    onLimit?: import("@runvo/core").OnModelLimit;
    deleted?: true;
  };
  saved_agents: { id: string; version: number; archived: boolean; deleted?: boolean };
  saved_agent_versions: import("@runvo/core").SavedAgentVersion & { id: string; name: string };
  /** Pipelines. Never changed, except `images`, where a name gets its approved digest. `id` is `<pipeline>/<version>`. */
  pipeline_versions: {
    id: string;
    pipeline: PipelineId;
    version: number;
    yaml: string;
    compiled: Compiled;
    modelLists?: import("@runvo/core").ModelList[];
    savedAgents?: Record<
      string,
      { name: string; version: import("@runvo/core").SavedAgentVersion }
    >;
    images: Record<string, { digest?: string; problem?: string }>;
    by: Actor;
    at: Time;
  };
  /** Starts */
  start_requests: {
    id: string;
    pipeline: PipelineId;
    version: number;
    inputs: Record<string, Value>;
    by: Actor;
    startKey: string;
    origin: Origin;
    scheduleId?: TriggerId;
    httpTrigger?: TriggerId;
    runTrigger?: TriggerId;
    follows?: RunId;
    followDepth?: number;
    runPaused?: true;
    endedStates?: import("@runvo/core").RunTriggerEnding[];
    httpPaths?: Record<string, string>;
    httpPaused?: true;
    githubEvent?: string;
    githubRepositoryId?: ProviderId;
    idea?: KnowledgeId;
    githubRevision?: number;
    githubObject?: string;
    githubHead?: string;
    githubBranch?: string;
    githubAdmittedAt?: Time;
    githubPaused?: true;
    githubRecoveryHold?: string;
    githubRecoveredAt?: Time;
    githubRestoreRefetch?: true;
    githubTapped?: true;
    textReview?: true;
    outsideEvent?: true;
    outside?: { reason: string; overflow?: true };
    pull?: {
      repository: ProviderId;
      number: number;
      commit: string;
      fork: boolean;
      push?: true;
      deliveryCommit?: string;
    };
    pullRef?: string;
    restartOf?: RunId;
    outsideAgain?: {
      run: RunId;
      requestedAt?: Time;
      commit?: string;
      step?: StepName;
      button?: "restart_step" | "resume_run" | "resume_step";
      basis: number;
    };
    outsideApproved?: true;
    textCheck?: { key: string; commit?: string };
    textConfirmed?: {
      snapshot: string;
      texts: Tables["confirmed_texts"][];
      ref?: { key: string; commit: string };
    };
    githubRetried?: true;
    state: "pending" | "checking" | "held" | "refused" | "skipped" | "started";
    run?: RunId;
    problem?: string;
    reason?: string;
    repo?: string;
    ref?: string;
    connection?: string;
    connectionId?: import("@runvo/core").SecretId;
    connectionVersion?: number;
    commit?: string;
    checkoutFile?: FileId;
    checkStep?: "source_check" | "checkout";
    checkTry?: number;
    checkRound?: number;
    checkExecution?: ExecutionId;
    checkAdmitted?: boolean;
    /** GitHub answers no more questions before this time. */
    limitedUntil?: Time;
    checkPublished?: boolean;
    checkStopping?: boolean;
    reasonSince?: Time;
    checkEndedAt?: Time;
    stoppedBy?: string;
    keyName?: string;
    chatStops?: RunId[];
    /** Asked by a key or a schedule: a pause also refuses it at the end of the check. */
    untapped?: true;
    at: Time;
  };
  /** Runs. `facts` is the one truth about attempts; `state`, `begin` and `end` repeat it for lists. */
  runs: {
    id: RunId;
    project: ProjectId;
    pipeline: PipelineId;
    version: number;
    startKey: string;
    by: Actor;
    scheduleId?: TriggerId;
    trust: Trust;
    followDepth?: number;
    endedStates?: import("@runvo/core").RunTriggerEnding[];
    approvedHosts?: string[];
    approvedAgentLogins?: { id: LoginId; folder: string }[];
    queueKey?: string;
    repo?: string;
    commit?: string;
    checkoutFile?: FileId;
    queueState?: "holder" | "waiting" | "replaced";
    queueSeq?: number;
    spaceFreedAt?: Time;
    spaceCleanupEnded?: true;
    facts: RunFacts;
    state: RunState;
    begin: Time;
    end?: Time;
  };
  /** Inbox. The exact approval text and basis are immutable for one attempt. */
  asks: {
    id: AskId;
    run?: RunId;
    attempt?: AttemptId;
    step?: StepName;
    project?: ProjectId;
    kind: AskKind;
    title: string;
    text: string;
    parts?: {
      message: string;
      results: { name: string; value: string }[];
      facts: { name: string; value: string }[];
    };
    choices?: string[];
    tool?: import("@runvo/core").ToolName;
    mayAnswer: UserId[];
    until?: Time;
    basis: string;
    state: "open" | "answered" | "expired" | "cancelled";
    ignored?: { token: string; at: Time; startedAgain?: RunId };
    answer?: "approved" | "rejected";
    comment?: string;
    by?: Actor;
    at?: Time;
  };
  /** Runs. `position` counts the log records stored so far. */
  executions: {
    id: ExecutionId;
    run: RunId;
    step: StepName;
    attempt: string;
    epoch: number;
    generation: number;
    /** Set for an agent step: the CLI whose login it needs. */
    agent?: AgentName;
    /** The shared skills chosen for this execution. An empty set is saved too. */
    footer?: StepFooter;
    skills?: SkillSnapshot;
    memories?: MemorySnapshot;
    knowledgeNotes?: string;
    fittingKnowledge?: { id: KnowledgeId; version: number; title: string }[];
    remember?: true;
    /** The login it was started with. */
    login?: { id: LoginId; folder: string };
    tools?: (import("@runvo/core").ToolSelection & {
      folder?: string;
      check?: ExecutionId;
      checked?: boolean;
      waiting?: boolean;
      failedFolder?: string;
      /** Since when the account check of an own tool fails. */
      failingSince?: Time;
      renewed?: boolean;
      renewalCheck?: ExecutionId;
    })[];
    /** Which launch of the attempt this is, so that what it says can't be taken for another one's. */
    launchVersion?: number;
    /** The number of the last event of the shim that is saved. */
    spool?: number;
    /** What of its activity is kept, and how many calls it made. */
    activity?: { items: number; bytes: number; calls: number };
    secretRefs?: { id: import("@runvo/core").SecretId; version: number; as: string }[];
    facts?: ExecutionFacts;
    observedRunning?: true;
    stopReason?: string;
    explanation?: {
      acceptedAt?: Time;
      source: AttemptId;
      model?: string;
      effort?: string;
      instructions?: string;
      input?: { lines: string[]; note?: string };
      checkoutNote?: string;
      checkout?: { execution: ExecutionId; file: FileId; ready?: boolean };
      result?: import("@runvo/core").FailureExplanation;
    };
    position: number;
    logOver: boolean;
    logMissing?: string;
    disposition?: "saved" | "dropped";
    reuseCandidates?: FileId[];
    /** Container and network are gone. */
    cleaned: boolean;
    /** The step's own files are gone too. */
    filesGone?: boolean;
    /** True once the log file itself has been deleted after `logMissing` was noted. */
    logDeleted?: true;
    /** Set while this execution holds a global script slot. */
    slotAt?: Time;
    /** Shown while this execution waits for a free script slot. */
    waitReason?: string;
    toolWait?: { since: Time; holder?: ExecutionId; notice?: string };
    /** Why this execution has not started, apart from a script slot. */
    notStarted?: string;
    begin: Time;
    end?: Time;
  };
  /** Runs. Published files of a step; a published one never changes. */
  generations: {
    id: FileId;
    run: RunId;
    step: StepName;
    execution: ExecutionId;
    state: "publishing" | "published" | "taken_back" | "removing" | "removed";
    hash?: string;
    at: Time;
    lower?: FileId;
    layer?: FileId;
    reuse?: {
      project: ProjectId;
      pipeline: PipelineId;
      key: string;
      bytes: number;
      lastUsed: Time;
      savedAt: Time;
      usedBy: RunId[];
      retired?: true;
    };
  };
  /** Runs. What may still need a folder. */
  pins: {
    id: string;
    run: RunId;
    file: FileId | ExecutionId;
    by: string;
    reason: "input" | "sibling" | "publishing" | "resume" | "checkpoint";
    until?: Time;
  };
  /** Runs */
  artifacts: {
    id: FileId;
    run: RunId;
    step: StepName;
    execution: ExecutionId;
    name: string;
    size: number;
    at: Time;
    removedAt?: Time;
    deleted?: true;
    changeRef?: string;
    published?: boolean;
  };
  /** Agents. What an agent did, masked. `id` is `<attempt>/<position>`, `key` the CLI's own id. */
  activities: { id: string; attempt: AttemptId; key: string; activity: Activity };
  /** Agents. One login for each CLI. `folder` is the one that steps use; without it nobody is signed in. */
  logins: {
    id: LoginId;
    agent: AgentName;
    main?: true;
    connectedAt?: Time;
    folder?: string;
    /** The sign-in that made `folder`. Cleaning it up deletes the folder too. */
    madeBy?: ExecutionId;
    /** Kept after a sign-out, since steps may wait for exactly this account. */
    account?: string;
    /** Set when the CLI said that this login doesn't work any more. */
    expired?: true;
    problem?: string;
    /** A sign-in that isn't over. `terminal`: a person types; `asking`: the CLI is asked who that is; `accept`: the owner must decide; `use`: from now on steps get it. */
    signIn?: {
      step: "terminal" | "asking" | "accept" | "use";
      execution: ExecutionId;
      folder: string;
      check?: ExecutionId;
      account?: string;
    };
    models?: ModelChoice[];
    modelsAt?: Time;
    usage?: { windows: UsageWindow[]; at: Time };
    usageFailedAt?: Time;
    /** The pending question. Once started, sign-out keeps it until the runner confirms it has stopped. */
    usageAsk?: { execution: ExecutionId; started?: true; stopping?: true };
    /** The CLI is being asked for its models by this execution. */
    asking?: ExecutionId;
  };
  tool_definitions: import("@runvo/core").SavedTool;
  tool_accounts: { id: string; account: string; host?: string };
  tool_logins: import("@runvo/core").ToolLoginRef & {
    projects: ProjectId[];
    defaults: ProjectId[];
    folder?: string;
    madeBy?: ExecutionId;
    enabled: boolean;
    revision: number;
    problem?: string;
    signIn?: NonNullable<Tables["logins"]["signIn"]> & {
      accountId?: string;
      method?: "device" | "token";
    };
    test?: ExecutionId;
  };
  /** People. `secret` is Argon2id, made by `Bun.password`. */
  users: { id: UserId; name: string; secret: string; createdAt: Time };
  /** People. `id` is the hash of the cookie, never the cookie. */
  sessions: {
    id: string;
    user: UserId;
    listener: Listener;
    csrf: string;
    createdAt: Time;
    lastUsed: Time;
    until: Time;
  };
  /** Notifications. Each registration has its own id, even when replacing one on the same device. */
  push_subscriptions: PushSubscription & {
    id: string;
    user: UserId;
    device: string;
    session: string;
  };
  /** Notifications. One outstanding job per group, including its cooldown. */
  push_batches: PushQueue & {
    id: string;
    user: UserId;
    step?: StepName;
    pipeline?: string;
  };
  desktop_notifications: {
    id: string;
    user: UserId;
    item: PushItem;
    group?: string;
    step?: StepName;
    pipeline?: string;
  };
  /** People. `hash` is SHA-256 of the CLI key, never the key itself. */
  pipeline_proposals: {
    id: import("@runvo/core").ProposalId;
    key: string;
    keyName: string;
    project: ProjectId;
    pipeline?: PipelineId;
    basedOn?: number;
    baseYaml: string;
    yaml: string;
    why: string;
    state: "open" | "saved" | "rejected" | "replaced";
    reason?: string;
    savedPipeline?: PipelineId;
    savedVersion?: number;
    problems: import("@runvo/core").Problem[];
    warnings?: { step: StepName; text: string }[];
  };
  api_keys: {
    id: string;
    user: UserId;
    name: string;
    hash: string;
    may: import("@runvo/core").KeyScope["may"];
    notificationStart?: string;
    projects: ProjectId[] | "all";
    pipelines?: PipelineId[];
    propose?: boolean;
    createdAt: Time;
    lastUsed?: Time;
  };
  /** System. One row for each setting, also `locked` and the setup code. */
  settings: { id: string; value: unknown };
  secrets: {
    id: import("@runvo/core").SecretId;
    project?: ProjectId;
    name: string;
    version: number;
    sealed: string;
    old: { version: number; sealed: string }[];
    on: boolean;
    problem?: string;
    createdAt: Time;
    createdBy: Actor;
    replacedAt?: Time;
    removedAt?: Time;
  };
  connections: {
    id: import("@runvo/core").SecretId;
    kind: "github" | "gitlab";
    name: string;
    address: string;
    version: number;
    sealed: string;
    old: { version: number; sealed: string }[];
    on: boolean;
    problem?: string;
    createdAt: Time;
    createdBy: Actor;
    replacedAt?: Time;
    account?: string;
    removedAt?: Time;
  };
  /** Door */
  audit: {
    id: string;
    at: Time;
    by?: Actor;
    entry: Entry;
    action: AuditAction;
    about: string;
    allowed: boolean /** The name of the key that asked. */;
    key?: string;
  };
  /** Door. The answer of a write, so that the same request id gets the same answer; `null` while it is being worked on. Kept for a day. */
  requests: { id: string; action: Action; answer: unknown; at: Time };
  /** Masked payload, kept separately from the start request and its outcome. */
  confirmed_texts: { id: string; project: ProjectId; fingerprint: string };
  trigger_events: { id: string; payload?: string; problem?: string };
  /** Triggers */
  triggers: {
    id: TriggerId;
    project: ProjectId;
    pipeline: PipelineId;
    kind: "http" | "github" | "gitlab" | "gmail" | "schedule" | "run";
    revision?: number;
    on: boolean;
    settings: Record<string, unknown>;
    runSource?: PipelineId;
    httpProof?: { sealed: string; version: number };
    githubConnected?: true;
    githubDelivery?: { origin: string; proofVersion: number };
    recovery?: {
      since: Time;
      goodSince?: Time;
      gapAcknowledgedTo?: Time;
      enabledSince?: Time;
      hookProblem?: string;
      restoreCompleteAt?: Time;
      restoreOriginalAddress?: string;
      restoreOriginalRead?: true;
      restoreOriginalHook?: { scope: number; id: number };
      address?: string;
      providerAddress?: string;
      repository?: string;
      hook?: { scope: number; id: number };
      lastAt?: Time;
      fetched?: number;
      publicAt?: Time;
      resendRefused?: { connection: string; until: Time };
      fetchedOnly?: {
        since: Time;
        count: number;
        firstAt?: Time;
        lastAt?: Time;
        rejected?: boolean;
      };
      fastChecks?: { firstAt: Time; lastAt: Time };
      pending?: Record<
        string,
        {
          at: Time;
          attemptAt?: Time;
          original?: true;
          id: string;
          event?: string;
          retryAt: Time;
          attempts?: number;
          fetchFailures?: number;
          oversized?: boolean;
          destination: string;
          hold?: true;
          restore?: true;
        }
      >;
      testFrom?: Time;
      testUntil?: Time;
      refused?: { connection: string; until: Time };
      problem?: string;
      gap?: { from: Time; to: Time };
      restoreAt?: Time;
      restoreCompleteAddress?: string;
    };
    githubRevision?: number;
    by: Actor;
    nextAt?: Time;
    lastAt?: Time;
    lastResult?: {
      at: Time;
      plannedAt?: Time;
      outcome: "started" | "skipped" | "failed";
      reason: string;
      run?: RunId;
    };
    problem?: string;
    removedAt?: Time;
  };
}
/** Where a request arrived. Sessions of one don't count on another. */
export type Listener = "local" | "private" | "public_app";
