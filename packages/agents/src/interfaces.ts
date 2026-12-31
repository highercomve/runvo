// Runs inside the container, in the shim: one driver per agent CLI turns its own language into
// ours.
import type * as c from "@runvo/core";
import type { ShimEvent, ShimStart, ShownPicture } from "@runvo/protocol";

/** What the conversation tells. The shim adds number, time and turn, and writes it down first. */
export type Said =
  | { is: "ready"; session?: string; model?: string }
  /** Something began that no message asked for. */
  | { is: "began_by_itself" }
  | Omit<Extract<ShimEvent, { is: "turn_ended" }>, "number" | "at" | "turn" | "used">
  | { is: "activity"; activity: c.Activity; savedCall?: string }
  | { is: "asks"; ask: c.AskId; kind: "permission"; text: string }
  | { is: "settled"; ask: c.AskId };

export type StartOptions = Omit<ShimStart, "execution" | "callLimit" | "seconds" | "env"> & {
  explainerWorkspace?: string;
  learner?: true;
  folder: string;
  /**
   * Our own tools for the agent (`ask_human`), as the command of an MCP server that speaks over its
   * standard input and output.
   */
  tools?: { name: string; command: string[] };
  /**
   * Starts a program as the agent's user, with the step's variables. What is in `env` counts more.
   * File readers and other programs before the CLI use `helper`.
   */
  spawn(
    command: string[],
    options: { cwd: string; env: Record<string, string>; helper?: true },
  ): AgentProcess;
};

export type AgentProcess = {
  write(text: string): void;
  closeInput(): void;
  output: AsyncIterable<Uint8Array>;
  errors: AsyncIterable<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
};

/** The one interface a new CLI needs. */
export interface AgentDriver {
  agent: c.AgentName;
  start(options: StartOptions): Promise<c.Result<AgentSession>>;
}

/** With its bytes, which were read before the turn was noted. */
export type GivenPicture = ShownPicture & { bytes: Uint8Array };

/** A driver must give text in whole blocks, since masking looks at one activity at a time. */
export interface AgentSession {
  /** Ends with the CLI. An end reported after killing an interrupted turn is marked cutOff. */
  events: AsyncIterable<Said>;
  /** `message` is the id of our message, so that `saved` can find it again. */
  send(text: string, message: string, pictures?: GivenPicture[]): Promise<void>;
  /** `taken: false`: nobody waits for that decision any more. */
  decide(ask: c.AskId, allow: boolean): Promise<{ taken: boolean }>;
  /**
   * Pauses the turn. Its end is then reported as usual, also when the CLI had to be ended for it.
   */
  interrupt(): Promise<void>;
  /**
   * The message and any end the CLI reported are on disk, so the conversation can be loaded again.
   */
  saved(message: string): Promise<boolean>;
  close(): Promise<void>;
}
