// What each screen knows and can do, without drawing anything. Web, phone and desktop draw the same screens in their own way.
import type * as api from "@runvo/api";
import type { Client, Loaded, Watched } from "@runvo/client";
import type * as c from "@runvo/core";

/** A screen has a state to draw and things to do. One small React hook connects any of them. */
export interface Screen<State> extends Watched<State> {
  close(): void;
}
export type OpenScreen<Input, S extends Screen<unknown>> = (
  client: Client,
  device: Device,
  input: Input,
) => S;
/** What only the device can do. */
export interface Device {
  openLink(url: string): void;
  saveFile(name: string, data: AsyncIterable<Uint8Array>): Promise<void>;
  push?: {
    id(): string;
    blocked(): string | undefined;
    subscribed(): Promise<boolean>;
    askPermission(): Promise<boolean>;
    subscribe(publicKey: string): Promise<c.PushSubscription>;
    unsubscribe(): Promise<void>;
  };
  copy(text: string): Promise<void>;
  /** The version of the desktop app around the page. */
  desktopApp?: string;
  remember: { get(name: string): string | undefined; set(name: string, value: string): void };
}

export type DesktopNotificationState = { id: string; fingerprint: string } | { blocked?: string };
export interface DesktopNotificationDevice extends Watched<DesktopNotificationState | undefined> {
  prepare(id: string): Promise<boolean>;
  wake(): void;
}

export type GettingStartedStep = {
  id: "recovery" | "project" | "example";
  title: string;
  why: string;
  done: boolean;
  next: boolean;
  button: string;
};

export type GettingStarted = {
  steps: GettingStartedStep[];
  hidden: boolean;
  allDone: boolean;
  blocked?: "standby" | "paused" | "locked";
};

export interface HomeScreen
  extends Screen<{
    projects: Loaded<api.ProjectView[]>;
    openAsks: number;
    runningCount: number;
    updating?: true;
    paused?: string;
    pauseInfo?: { since?: c.Time; until?: c.Time; note?: string };
    stopping?: { left: number; done: boolean; unclear?: number };
    locked?: string;
    standby?: { backupAt?: c.Time; originals: string[]; recoveryMissing?: boolean };
    gettingStarted?: GettingStarted;
    runningExample: boolean;
    backupProblem?: string;
    statusProblems: c.Problem[];
    connection: "connected" | "connecting" | "offline";
    problems: c.Problem[];
  }> {
  pause(
    on: boolean,
    project?: c.ProjectId,
    options?: { until?: c.Time; note?: string },
  ): Promise<void>;
  stopEverything(): Promise<void>;
  setGettingStartedHidden(hidden: boolean): Promise<void>;
  runExample(): Promise<c.Result<{ run?: c.RunId; waitsFor?: c.AskId; checking?: string }>>;
}
/** One row per item, a group's steps side by side. The same drawing for the editor and the run page. */
export type Drawing = {
  rows: {
    steps: {
      name: c.StepName;
      type: c.Step["type"];
      title: string;
      problems: c.Problem[];
      state?: api.StepView["state"];
      changed?: boolean;
    }[];
    group?: c.StepName;
    fixes?: { name: c.StepName; rounds: number }[];
    repairOf?: c.StepName;
    title?: string;
    note?: string;
  }[];
};
type FieldBase = {
  name: string;
  label: string;
  help: string;
  problem?: string;
  inGroup: string;
};
/** A condition value is c.Condition: keys are inputs or earlier results, and
 * values are fixed values, nonempty lists, or { not: value }. While editing,
 * incomplete entries may also be present. Pass the map back to set(). */
export type Field = FieldBase &
  (
    | {
        kind: "model-pick";
        value: string | c.ModelLevels | undefined;
        choices: Loaded<c.ModelList[]>;
        canEnable: boolean;
        onLimit?: c.OnModelLimit;
        draft?: { levels: c.ModelLevels; unchecked: string[] };
      }
    | {
        kind: "condition";
        value: c.Condition | Record<string, unknown> | undefined;
        choices: Loaded<api.Choice[]>;
      }
    | { kind: "choice"; value: string | undefined; choices: Loaded<api.Choice[]> }
    | {
        kind: "inputs";
        value: c.Pipeline["inputs"] | Record<string, unknown> | undefined;
        choices: Loaded<api.Choice[]>;
      }
    | {
        kind: "pairs";
        value: Record<string, string> | Record<string, unknown> | undefined;
        choices?: never;
      }
    | { kind: "list"; value: string[] | unknown[] | undefined; choices?: never }
    | { kind: "switch"; value: boolean | undefined; choices?: never }
    | { kind: "text" | "code" | "number"; value: unknown; choices?: never }
  );
/** New, edit, copy, from an example and "apply a proposal" are this one screen. */
export interface EditorScreen
  extends Screen<{
    drawing: Drawing;
    picked?: c.StepName;
    fields: Field[];
    savedAgentChoices: api.Choice[];
    savedAgentVersion?: c.SavedAgentVersion;
    savedAgentNotice?: string;
    yaml: string;
    yamlBroken?: c.Problem;
    canUndo: boolean;
    canRedo: boolean;
    canSave: boolean;
    saving: boolean;
    changedMeanwhile: boolean;
    reviewBase?: { yaml: string; version: number };
    problems: c.Problem[];
    lostComments: string[];
    commentsAtRisk: string[];
    draft?: string;
    loading: boolean;
  }> {
  edit(edit: c.Edit): void;
  pick(step?: c.StepName): void;
  /** Pass a condition map, input rules, text pairs, or a text array back as the field's kind describes. */
  set(field: string, value: unknown): void;
  typeYaml(yaml: string): void;
  undo(): void;
  redo(): void;
  /** Where a step may be dropped. The drawing layer only finds the nearest one. */
  places(step: c.StepName | "new"): c.Place[];
  insertResultOf(step: c.StepName, field: string): void;
  refreshUsage(login: c.LoginId): void;
  askChoicesAgain(): void;
  restoreDraft(): void;
  discardDraft(): void;
  confirmCommentLoss(yes: boolean): void;
  takeNewerVersion(): Promise<c.Result<null>>;
  reviewNewerVersion(): Promise<c.Result<null>>;
  saveAnyway(): Promise<c.Result<c.PipelineId>>;
  save(): Promise<c.Result<c.PipelineId>>;
}
export interface RunScreen
  extends Screen<{
    run: Loaded<api.RunView>;
    drawing: Drawing;
    picked?: c.StepName;
    confirm?: { button: c.Button; text: string };
    problems: c.Problem[];
  }> {
  pick(step?: c.StepName): void;
  press(button: c.Button, basis: string, sendAgain?: boolean, nextModel?: c.ModelChoice): void;
  repair(step: c.StepName, basis: string, choice: c.RepairChoice): Promise<c.Result<null>>;
  explain(
    step: c.StepName,
    attempt: c.AttemptId,
    stop?: c.ExecutionId,
    accept?: c.ExecutionId,
  ): Promise<c.Result<null>>;
  confirm(yes: boolean, sendAgain?: boolean): Promise<c.Result<null>>;
}
export interface LogScreen
  extends Screen<{
    lines: c.LogLine[];
    follow: boolean;
    over: boolean;
    missing?: string;
    found: number[];
    matchIndex: number;
    loadedTail: boolean;
  }> {
  follow(on: boolean): void;
  earlier(): void;
  search(words: string): void;
  nextMatch(): void;
  prevMatch(): void;
  setEnded(ended: boolean): void;
}
export interface PipelineScreen
  extends Screen<{
    loading: boolean;
    loadProblems: c.Problem[];
    pipelineId?: c.PipelineId;
    name: string;
    version?: number;
    yaml: string;
    dirty: boolean;
    changedMeanwhile: boolean;
    checkProblems: c.Problem[];
    inputRules: Record<string, c.InputRule>;
    inputValues: Record<string, string | boolean>;
    savedInputs: { name: string; values: Record<string, c.Value>; complete: boolean }[];
    saving: boolean;
    savingInputs: boolean;
    starting: boolean;
    savedNote?: string;
    waitsFor?: c.AskId;
    canSave: boolean;
    canStart: boolean;
    problems: c.Problem[];
  }> {
  typeYaml(yaml: string): void;
  setInput(name: string, value: string | boolean): void;
  pickPreset(name: string): void;
  saveInputs(name: string): Promise<c.Result<null>>;
  deleteInputs(name: string): Promise<c.Result<null>>;
  save(): Promise<c.Result<c.PipelineId>>;
  start(): Promise<c.Result<{ run?: c.RunId; waitsFor?: c.AskId }>>;
}
export interface ActivityScreen
  extends Screen<{
    /** `held`: so many bytes of it aren't here. `whole` gives them. */
    items: { activity: c.Activity; depth: number; open: boolean; held?: number }[];
    /** Some may be missing in `items`. */
    filtering: boolean;
    only?: c.ActivityKind[];
    errorsOnly: boolean;
    follow: boolean;
    query: string;
    total: number;
    loading: boolean;
    problems: c.Problem[];
  }> {
  show(only?: c.ActivityKind[]): void;
  errorsOnly(on: boolean): void;
  toggle(id: string): void;
  search(words: string): void;
  setFollow(on: boolean): void;
  /** One with everything in it. */
  whole(id: string): Promise<c.Result<c.Activity>>;
}
export interface InboxScreen
  extends Screen<{
    asks: Loaded<api.Ask[]>;
    openCount?: number;
    picked?: api.Ask;
    draft: string;
    busy: boolean;
    problems: c.Problem[];
    notice?: string;
  }> {
  pick(id?: c.AskId): void;
  type(text: string): void;
  answer(text?: string): Promise<c.Result<null>>;
  permit(allow: boolean): Promise<c.Result<null>>;
  decide(yes: boolean, comment?: string): Promise<c.Result<null>>;
  allowMoreWork(goOn: boolean): Promise<c.Result<null>>;
  finish(): Promise<c.Result<null>>;
  ignore(ids: c.AskId[]): Promise<c.Result<api.IgnoredAsk[]>>;
  moveBack(entries: api.IgnoredAsk[]): Promise<c.Result<c.AskId[]>>;
}
export interface ChatScreen
  extends Screen<{
    conversations: Loaded<api.Page<api.Conversation>>;
    conversation?: Loaded<api.OpenConversation>;
    setup?: string;
    busy: boolean;
    confirmDelete: boolean;
    problems: c.Problem[];
    /** Add it to this device's clock for the server's. */
    ahead: number;
  }> {
  /** One call with everything in it, which wasn't sent because it is large. */
  whole(message: string, activity: string): Promise<c.Result<c.Activity>>;
  more(): void;
  pending(message: string, action: "send" | "remove"): Promise<void>;
  /** Ends what goes on in the background too. */
  stop(): Promise<void>;
  rename(title: string): Promise<boolean>;
  askDelete(show: boolean): void;
  remove(): Promise<boolean>;
}
/** A file to attach. `bytes` is for the platform; whether it is a picture was read from its first bytes. */
export type NewFile = { name: string; size: number; picture: boolean; bytes: unknown };
/** A file at the box. Without `again` there is nothing left to try: it has to be added once more. */
export type BoxFile = {
  key: string;
  id?: c.FileId;
  name: string;
  size: number;
  picture: boolean;
  bytes?: unknown;
  state: "sending" | "ready" | "failed";
  sent: number;
  problem?: string;
  again: boolean;
};
export type MenuAgent = api.MainAgentLogin & { models: Loaded<api.Choice[]> };
/** What stands at the bottom of a conversation: the draft with its files, the messages that wait, the model, Send and Stop. */
export interface ChatBoxScreen
  extends Screen<{
    text: string;
    files: BoxFile[];
    waiting: { message: api.Message; status?: string }[];
    /** What the round button does now. */
    button: "send" | "stop";
    /** "Send" is there because of files alone: "Stop" stays beside it. */
    alsoStop: boolean;
    empty: boolean;
    canSend: boolean;
    stopping: boolean;
    /** Escape was pressed once. */
    askStop: boolean;
    /** The long text that was just pasted can become a file. */
    longPaste: boolean;
    model?: api.ChatModel;
    /** Why nothing can be sent now. */
    problem?: string;
    problems: c.Problem[];
    connections: Loaded<MenuAgent[]>;
    preferences: Record<string, api.ChatPreference>;
    menu?: { agents: Loaded<MenuAgent[]>; efforts: string[] };
  }> {
  type(text: string): void;
  secretConversation(): Promise<c.ConversationId | undefined>;
  pasted(text: string): void;
  pasteAsFile(): void;
  add(files: NewFile[]): void;
  refuse(text: string): void;
  again(key: string): void;
  drop(key: string): void;
  send(now?: boolean): Promise<void>;
  stop(): Promise<void>;
  /** True if it meant something here. */
  escape(): boolean;
  pending(message: api.Message, action: "now" | "edit" | "remove"): Promise<void>;
  openMenu(show: boolean): void;
  choose(choice: c.ModelChoice): Promise<void>;
  favorite(choice: c.ModelChoice, favorite: boolean): Promise<void>;
  accept(account: Pick<MenuAgent, "login" | "candidate">, accept: boolean): Promise<void>;
  signIn(agent: string): Promise<string | undefined>;
}
export interface KnowledgeScreen
  extends Screen<{
    entries: Loaded<c.KnowledgeEntry[]>;
    picked?: c.KnowledgeEntry;
    marked: c.KnowledgeId[];
  }> {
  search(words: string, state?: c.KnowledgeState): void;
  pick(id?: c.KnowledgeId): void;
  mark(ids: c.KnowledgeId[]): void;
  decide(decision: c.KnowledgeDecision, reason?: string): Promise<c.Result<null>>;
  save(entry: api.Operations["knowledge.save"]["in"]): Promise<c.Result<null>>;
}
export interface TriggersScreen
  extends Screen<{
    triggers: Loaded<api.TriggerView[]>;
    held: Loaded<api.Page<{ id: string; about: string }>>;
  }> {
  save(trigger: api.Operations["trigger.save"]["in"]): Promise<c.Result<null>>;
  switch(id: c.TriggerId, on: boolean): Promise<void>;
  release(ids: string[], start: boolean): Promise<void>;
}
export interface ConnectionsScreen
  extends Screen<{ connections: Loaded<api.ConnectionView[]>; agents: Loaded<api.AgentView[]> }> {
  test(id: string): Promise<void>;
  signIn(what: { agent: c.AgentName } | { tool: string }): Promise<SignInScreen>;
}
export interface SignInScreen extends Screen<{ done: boolean; link?: string; problem?: string }> {
  type(keys: Uint8Array): void;
  resize(columns: number, rows: number): void;
  shown: AsyncIterable<Uint8Array>;
}
export type SetupStep = "repository" | "work" | "checks" | "models" | "notifications" | "summary";
export type SetupDraftStore = { get(): string | undefined; set(value: string): void };
export type SetupDestination =
  "trusted" | "connection" | "secret" | "login" | "models" | "notifications";
export type SetupChangeView = Omit<api.SetupChange, "id"> & {
  label: string;
  statusText: string;
  pipeline?: c.PipelineId;
  trigger?: c.TriggerId;
};
export type SetupScreenState = {
  inventory: Loaded<api.SetupState>;
  step: SetupStep;
  steps: {
    id: SetupStep;
    name: string;
    question: string;
    state: "Done" | "Now" | "Missing" | "To do";
  }[];
  choices: api.SetupChoices;
  credentials: NonNullable<api.SetupChoices["credentials"]>[];
  models: string[];
  needs: { detail: string; destination: SetupDestination; label: string }[];
  gitLab: boolean;
  browserEnabled: boolean;
  canStartFix: boolean;
  canAddCheck: Record<"checks" | "validationChecks", boolean>;
  unchanged: boolean;
  looked: boolean;
  /** Runvo looks only at repositories on the trusted list. */
  trusted: boolean;
  busy?: "look" | "preview" | "save";
  problems: string[];
  preview?: api.SetupSave;
  saved?: api.SetupSave;
  changes: SetupChangeView[];
  webhook?: api.SetupWebhook;
};
export interface SetupScreen extends Screen<SetupScreenState> {
  edit(answers: api.SetupChoices): void;
  togglePipeline(role: api.SetupPipeline, on: boolean): void;
  toggleNotice(channel: "telegram" | "browser", ending: api.SetupEnding, on: boolean): void;
  go(step: SetupStep): Promise<void>;
  next(): Promise<void>;
  skip(): void;
  look(): Promise<void>;
  save(): Promise<void>;
  /** The page may go away: also keep the commands that the server hasn't answered for yet. */
  leave(): void;
  addCheck(field: "checks" | "validationChecks"): void;
  editCheck(
    field: "checks" | "validationChecks",
    index: number,
    change?: Partial<NonNullable<api.SetupChoices["checks"]>[number]>,
  ): void;
}

/** The words and colours for states, the same everywhere: "unclear", never "lost". */
export interface Words {
  state(state: api.StepView["state"] | c.RunState | "couldnt_check"): {
    label: string;
    tone: "quiet" | "busy" | "good" | "bad" | "asks";
  };
  button(button: c.Button): { label: string; explains?: string };
  time(from: c.Time, now: c.Time): string;
}
