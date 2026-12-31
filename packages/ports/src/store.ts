import type {
  Actor,
  ConversationId,
  ExecutionId,
  FileId,
  Given,
  IdeaNumbers,
  KnowledgeId,
  KnowledgeKind,
  KnowledgeState,
  LoginId,
  LogLine,
  PipelineId,
  ProjectId,
  Result,
  RunId,
  RunJob,
  Time,
  TriggerId,
  WebhookMessage,
} from "@runvo/core";
import type { Tables } from "./rows";

/**
 * The work of a transaction must not wait for anything, so a promise isn't accepted. If it throws,
 * nothing is kept.
 */
type Now<T> = T extends PromiseLike<unknown> ? never : T;

export interface Store {
  change<T>(work: (tx: Tx) => Now<T>): T;
  read<T>(work: (tx: ReadTx) => Now<T>): T;
  /** Called after a transaction that added events is safely saved. */
  saved(tell: (upTo: number) => void): () => void;
  /** A consistent copy for the backup. The server pauses while SQLite copies it. */
  snapshot(to: string): Promise<void>;
  close(): void;
}

export type Row<N extends keyof Tables> = Tables[N];

export type Page = {
  limit: number /** The id of the last row of the page before. */;
  next?: string;
};

export interface ReadTable<R extends { id: string }> {
  get(id: R["id"]): R | undefined;
  /** Newest id first. Fields that aren't given don't matter. */
  find(where?: Partial<R>, page?: Page): R[];
}

export interface Table<R extends { id: string }> extends ReadTable<R> {
  /** Throws if the id exists. */
  add(row: R): void;
  /** False, and nothing changed, if the stored row is no longer `was`. */
  replace(was: R, row: R): boolean;
  remove(id: R["id"]): void;
}

export type SpaceCleanup = { run: RunId; generations: FileId[]; executions: ExecutionId[] };

export type Job = {
  key: string;
  run?: RunId;
  notBefore?: Time;
  job:
    | RunJob
    | { do: "learning_due"; project: ProjectId; at: Time }
    | { do: "learn"; session: ExecutionId }
    | { do: "stop_learning"; execution: ExecutionId }
    | { do: "explain_failure"; execution: ExecutionId }
    | { do: "stop_explanation"; execution: ExecutionId }
    | { do: "allow_tool_images" }
    | { do: "prepare_image"; version: string; image: string }
    | { do: "check_start"; start: string }
    | { do: "cleanup_check"; execution: ExecutionId; disposition: "saved" | "dropped" }
    | {
        do: "delete_check_file";
        file: FileId;
        execution?: ExecutionId;
        owner?: string;
        epoch?: number;
      }
    | {
        do: "http_dispatch" | "http_expire" | "github_dispatch" | "github_expire" | "run_dispatch";
        start: string;
      }
    | { do: "schedule_due"; trigger?: TriggerId; at?: Time }
    | { do: "setup_webhook"; trigger: TriggerId }
    | { do: "push"; batch: string }
    | { do: "telegram_message"; message: string; expire?: true }
    | { do: "telegram_update"; update: import("@runvo/core").RequestId }
    | {
        do: "webhook";
        project: ProjectId;
        address: string;
        revision: number;
        message: WebhookMessage;
        failures: number;
      }
    | { do: "tidy_up"; spaceCleanup?: SpaceCleanup[] }
    | { do: "lock_runner" }
    | { do: "chat_work"; conversation: ConversationId }
    | { do: "chat_files" }
    | { do: "sign_in"; login: LoginId }
    | { do: "end_tool_check"; execution: ExecutionId; stopped?: string }
    | { do: "tool_sign_in" | "tool_test"; login: LoginId }
    | { do: "ask_models"; login: LoginId }
    | { do: "ask_usage" | "stop_usage"; login: LoginId; execution: ExecutionId }
    /** Ends what isn't a step, and removes the folder as soon as no step works with it. */
    | {
        do: "clean_login";
        login: LoginId;
        folder: string;
        executions: ExecutionId[];
        block?: boolean;
      }
    | {
        do: "block_secret";
        secret: import("@runvo/core").SecretId;
        version: number;
        executions: ExecutionId[];
      };
};

export type Taken = Job & { id: string; lease: string; tries: number };

export type SavedEvent = {
  number: number;
  at: Time;
  about: { run?: RunId; execution?: ExecutionId; project?: ProjectId };
  is: string;
  data: unknown;
  by?: Actor;
};

export interface ReadTx {
  learningRuns(
    project: ProjectId,
    after: Time,
    through: Time,
    pipeline?: PipelineId,
  ): Row<"runs">[];
  learningReviews(
    project: ProjectId,
    after: Time,
    through: Time,
  ): {
    asks: Row<"asks">[];
    explanations: Row<"executions">[];
    decisions: Row<"knowledge_decisions">[];
  };
  searchKnowledge?(
    search: { words: string; kind?: KnowledgeKind; topic?: string; limit: number } & (
      | { project: ProjectId; rejected?: boolean; exclude?: readonly string[]; owner?: never }
      | {
          owner: {
            project?: ProjectId | null;
            state?: KnowledgeState;
            next?: string;
            unusedBefore?: Time;
          };
          project?: never;
          rejected?: never;
          exclude?: never;
        }
    ),
  ): (Tables["knowledge_items"] & { last_used?: Time | null })[];
  knowledgeVersionRuns?(item: Tables["knowledge_items"]["id"]): RunId[];
  knowledgeTopics?(project: ProjectId | null | undefined): { topic: string; count: number }[];
  knowledgeHistory?(query: { project: ProjectId; pipeline?: string; step?: string }): {
    pipeline: string;
    pipeline_id: string;
    step?: string;
    agent?: string;
    model?: string;
    runs: number;
    failed: number;
    timed: number;
    total_ms: number;
    average_ms?: number;
  }[];
  ideaNumbers?(pipeline: string, from: Time, until: Time): IdeaNumbers;
  knowledgeDue?(project: ProjectId | undefined, cutoff: Time): Tables["knowledge_items"][];
  table<N extends keyof Tables>(name: N): ReadTable<Tables[N]>;
  events: { after(number: number, limit: number): SavedEvent[]; last(): number };
}

export interface Tx extends ReadTx {
  table<N extends keyof Tables>(name: N): Table<Tables[N]>;
  events: ReadTx["events"] & { add(event: Omit<SavedEvent, "number">): number };
  jobs: {
    /** A job with a key that is still waiting is the same job. */
    add(job: Job): void;
    /** Bring a waiting job forward, or add it if it is absent or leased. */
    wake(job: Job): void;
    take(now: Time, seconds: number): Taken | undefined;
    /** False if the lease is no longer ours: somebody else has the job now. */
    done(id: string, lease: string): boolean;
    again(id: string, lease: string, at: Time): boolean;
  };
  /**
   * The run that has this start key; the first one to ask gets it for good. One event starts one
   * run.
   */
  claim(startKey: string, run: RunId): RunId;
}

/** One append-only file per execution (CONTRACTS 8). */
export interface LogStore {
  create(execution: ExecutionId): Promise<void>;
  /** Safely on disk before it answers. The first line must have the position that comes next. */
  append(execution: ExecutionId, lines: LogLine[]): Promise<void>;
  /** After the transaction with that position is saved: writes the number beside the log. */
  confirm(execution: ExecutionId, position: number): Promise<void>;
  /**
   * At a start: cuts what the database doesn't know. A problem means that the database is an old
   * copy: lock.
   */
  compare(execution: ExecutionId, position: number): Promise<Result<null>>;
  /**
   * The number beside every log that is kept, without reading the logs. A problem means that one is
   * damaged: lock.
   */
  numbers(): Promise<Result<Map<ExecutionId, number>>>;
  read(execution: ExecutionId, from: number, limit: number): Promise<LogLine[]>;
  remove(execution: ExecutionId): Promise<void>;
}

/** Files the server itself keeps, by id. */
export interface Files {
  /** Safely on disk before it answers. */
  save(id: FileId, data: AsyncIterable<Uint8Array>): Promise<{ hash: string; size: number }>;
  read(id: FileId): AsyncIterable<Uint8Array>;
  remove(id: FileId): Promise<void>;
}

export interface Clock {
  now(): Time;
  newId(): string;
  /** 64 random hex digits, for cookies and codes. Ids can be guessed, this can't. */
  secret(): string;
  /** Runs work later; the answer cancels it. */
  after(milliseconds: number, work: () => void): () => void;
}

export const given = (clock: Clock): Given => ({ now: clock.now(), newId: () => clock.newId() });
