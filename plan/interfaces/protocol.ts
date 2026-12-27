// Layer 2, a contract: what server, runner and shim say to each other. No client ever imports it.
import type * as c from "./core";

export type Epoch = { owner: string; epoch: number };
export type LaunchSpec = Epoch & {
  execution: c.ExecutionId; startKey: string;
  kind: "agent" | "script" | "main_agent" | "checkout" | "source_check" | "ask_cli" | "account_check" | "explainer" | "learner";
  image: string; command?: string[]; env: Record<string, string>; secrets: { id: c.SecretId; version: number; as: string }[]; login?: { id: c.LoginId; folder: string }; tools: string[];
  files: { from: c.FileId | "empty" | "none"; siblings: Record<c.StepName, c.FileId> }; hosts: string[] | "any_public"; limits: { seconds: number; cpu: number; memoryMb: number; diskMb: number; logMb: number };
};
/** The only facts the engine uses. Container ids, folders and exit codes stay with the backend. */
export type ExecutionFacts = { execution: c.ExecutionId; state: "never_started" | "possibly_started" | "running" | "over"; why?: string; ending?: c.Ending; log: "complete" | "lost" | number; result: "complete" | "lost" | "none"; spool: "complete" | "lost" | number };

/** Requests to the runner. Each can be repeated safely; at most one start is ever made for a launch. */
export interface RunnerRequests {
  launch(spec: LaunchSpec): Promise<{ admitted: true } | { admitted: false; why: "old_epoch" | "blocked" | "update" | "login_changed" | "disk_full" | "locked" | "already"; facts?: ExecutionFacts }>;
  /** A fence: confirmed means that it can never start any more. */
  stop(execution: c.ExecutionId, reason: string): Promise<{ confirmed: true }>;
  raise_epoch(to: Epoch): Promise<{ confirmed: true }>;
  block(what: { login?: c.LoginId; secret?: c.SecretId; version: number }): Promise<{ confirmed: true }>;
  lock(reason: string): Promise<{ confirmed: true }>;
  update_mode(on: boolean): Promise<{ quiet: boolean }>;
  inspect(execution: c.ExecutionId): Promise<ExecutionFacts>;
  list(): Promise<ExecutionFacts[]>;
  list_installations(): Promise<{ id: string; roles: string[] }[]>;
  usage(): Promise<{ diskFreeMb: number; memoryFreeMb: number }>;
  collect(execution: c.ExecutionId): Promise<c.Result<{ output: string; artifacts: { id: c.FileId; name: string; size: number }[] }>>;
  /** Files are safely on disk before this answers. */
  publish(from: c.ExecutionId, as: c.FileId, epoch: Epoch): Promise<c.Result<{ hash: string }>>;
  copy(from: c.FileId, to: c.ExecutionId): Promise<c.Result<null>>;
  delete_files(files: c.FileId[]): Promise<null>;
  cleanup(execution: c.ExecutionId, disposition: "saved" | "dropped"): Promise<null>;
  prepare_image(name: string): Promise<c.Result<{ digest: string; user: string; volumes: string[] }>>;
  set_allowed_images(digests: string[]): Promise<null>;
  auth_session(login: c.LoginId, agent: c.AgentName): Promise<{ execution: c.ExecutionId; folder: string }>;
  clean_login(login: c.LoginId, folder: string): Promise<null>;
  use_login(login: c.LoginId, folder: string): Promise<null>;
  read_log(execution: c.ExecutionId, from: number): AsyncIterable<c.LogLine>;
  read_spool(execution: c.ExecutionId, from: number): AsyncIterable<ShimEvent>;
  connect_shim(execution: c.ExecutionId): Promise<ShimLine>;
  open_terminal(execution: c.ExecutionId): Promise<Terminal>;
}
export interface Terminal { write(keys: Uint8Array): void; resize(columns: number, rows: number): void; output: AsyncIterable<Uint8Array>; close(): void }

/** Commands have ids; the shim keeps its decision for each and repeats it. */
export type ShimCommand = { id: string } & ({ do: "message"; text: string } | { do: "decide"; ask: c.AskId; allow: boolean } | { do: "checkpoint" } | { do: "finish" } | { do: "interrupt" } | { do: "allow_calls"; more: number } | { do: "confirm"; upTo: number });
export type ShimEvent = { number: number; at: c.Time } & (
  | { is: "ready"; session?: string } | { is: "handed"; message: string } | { is: "turn_ended"; how: "normal" | "error" | "quota" | "sign_in" | "interrupted"; until?: c.Time; text?: string }
  | { is: "activity"; activity: c.Activity } | { is: "asks"; ask: c.AskId; kind: "question" | "permission" | "work_limit"; text: string; choices?: string[] }
  | { is: "knowledge"; call: string; input: unknown } | { is: "checkpointed"; hash: string } | { is: "finished"; output: string });
export interface ShimLine { send(command: ShimCommand): Promise<{ done: true } | { done: false; why: "too_late" | "turn_active" | "open_question" }>; events(after: number): AsyncIterable<ShimEvent>; close(): void }
