// The line between the server and a working agent.
import type * as c from "@runvo/core";
import {
  ATTACHMENTS,
  chatSecretField,
  chatSecretValues,
  id,
  knowledgeMode,
  knowledgeTool,
  PICTURES,
} from "@runvo/core";
import { z } from "zod";

/** A picture in the agent's private folder, which the CLI also gets as a picture. */
export const shownPicture = z.strictObject({
  path: z.string().regex(new RegExp(`^${ATTACHMENTS}/[^/]+/(?!\\.\\.?$)[^/]+$`)),
  type: z.enum(PICTURES),
});

export type ShownPicture = z.infer<typeof shownPicture>;

/**
 * Commands have ids; the shim keeps its decision for each on disk and repeats it. `turn` is the
 * last turn the server knew of when it decided.
 */
const turnSecret = z.strictObject({
  id: z.string().uuid(),
  ms: z.int().min(1).max(900_000),
  files: z
    .array(z.strictObject({ name: chatSecretField.shape.name, value: chatSecretValues.element }))
    .min(1)
    .max(8),
});

export type TurnSecret = z.infer<typeof turnSecret>;

export const shimCommand = z.discriminatedUnion("do", [
  /** `moreCalls` is the owner's "Go on" after the work limit. */
  z.strictObject({
    id: z.string().min(1),
    do: z.literal("message"),
    text: z.string().min(1),
    moreCalls: z.int().positive().optional(),
    ownerAnswer: z.literal(true).optional(),
    pictures: z.array(shownPicture).optional(),
    chatSecrets: z.array(turnSecret).max(8).optional(),
  }),
  z.strictObject({
    id: z.string().min(1),
    do: z.literal("chat_secret"),
    message: z.string(),
    secret: turnSecret,
  }),
  z.strictObject({
    id: z.string().min(1),
    do: z.literal("decide"),
    ask: id<"ask">(),
    allow: z.boolean(),
  }),
  /** The CLI saves its session and the container ends; the step goes on later. */
  z.strictObject({ id: z.string().min(1), do: z.literal("checkpoint"), turn: z.int().min(0) }),
  z.strictObject({ id: z.string().min(1), do: z.literal("finish"), turn: z.int().min(0) }),
]);

export type ShimCommand = z.infer<typeof shimCommand>;

export type ShimAnswer =
  | { done: true }
  | {
      done: false;
      why:
        | "too_late"
        | "turn_active"
        | "newer_turn" /** A picture can't be read, so no turn began. */
        | "no_picture"
        | "no_secret";
    };

/**
 * Every event is on disk in the spool before anybody hears of it, and before the CLI gets the
 * message it speaks of.
 */
export type ShimEvent = { number: number; at: c.Time } & (
  | { is: "ready"; session?: string; model?: string }
  /** `message` is the id of the command. Without it the agent began by itself. */
  | { is: "turn_began"; turn: number; message?: string; ownerAnswer?: true }
  | {
      is: "turn_ended";
      turn: number;
      nativeTurn?: string;
      cutOff?: true;
      promptRefused?: true;
      couldntCheck?: true;
      /**
       * `work_limit`: paused after its running calls had ended. `timeout`: `seconds` were used up,
       * and the shim ends too.
       */
      how: "normal" | "error" | "quota" | "sign_in" | "work_limit" | "timeout";
      until?: c.Time;
      reason?: string;
      /** What the agent said last. */
      text?: string;
      /** Titles of calls without a result, and of those that ended in an error or a timeout. */
      calls: { total: number; open: string[]; failed: string[] };
      /** What this container has used of `callLimit` and `seconds`, all its turns together. */
      used: c.AgentUse;
    }
  /** The same id again replaces what was said before. */
  | { is: "activity"; activity: c.Activity; savedCall?: string }
  | { is: "asks"; ask: c.AskId; kind: "question" | "permission"; text: string; choices?: string[] }
  /**
   * A permission is over: the CLI took your no or stopped waiting, or what you allowed has ended
   * (as in agent.model.ts). That the CLI took a decision says the answer to `decide`.
   */
  | { is: "remember"; call: c.KnowledgeId; delivery: string; text: c.MemoryText }
  | { is: "settled"; ask: c.AskId }
  | { is: "checkpointed" }
  | { is: "checkpoint_failed" }
  | { is: "finished"; output: string }
  /**
   * The spool had no room for what came next. Always the last event: the shim ends everything, and
   * a turn stays open.
   */
  | { is: "log_limit" }
);

export const knowledgeRequest = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  tool: knowledgeTool,
  args: z.unknown(),
});

export type KnowledgeRequest = z.infer<typeof knowledgeRequest>;

export const knowledgeReply = z.strictObject({
  id: z.string().min(1).max(200),
  sent: z.boolean(),
  text: z.string().max(8192),
});

export type KnowledgeReply = z.infer<typeof knowledgeReply>;
export const KNOWLEDGE_UNAVAILABLE = "Not available now, go on without it";

export const mainRequest = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  tool: z.string().min(1).max(120),
  args: z.unknown(),
});

export type MainRequest = z.infer<typeof mainRequest>;
export const mainCall = mainRequest.extend({ message: z.string().min(1).max(256) });
export type MainCall = z.infer<typeof mainCall>;
export const mainReply = knowledgeReply.extend({ text: z.string().max(50_000) });
export type MainReply = z.infer<typeof mainReply>;

export interface ShimLine {
  main?(handle: (request: MainCall) => Promise<Omit<MainReply, "id">>): void;
  knowledge?(handle: (request: KnowledgeRequest) => Omit<KnowledgeReply, "id">): void;
  send(command: ShimCommand, beforeWrite?: () => void): Promise<ShimAnswer>;
  /** What came after that number, then what comes. Ends when the shim or the line is gone. */
  events(after: number): AsyncIterable<ShimEvent>;
  close(): void;
}

/**
 * What the runner writes for the shim before it starts the container. No prompt: that is the first
 * message.
 */
export const shimStart = z.strictObject({
  execution: id<"execution">(),
  agent: z.string().min(1),
  /** Absent: the CLI's own default. */
  model: z.string().optional(),
  effort: z.string().optional(),
  /** Goes on with this conversation of the CLI. */
  session: z.string().optional(),
  sessionCheck: z
    .strictObject({
      turns: z.array(
        z.strictObject({
          message: z.string().optional(),
          ended: z.boolean(),
          nativeTurn: z.string().optional(),
        }),
      ),
      call: z.string().optional(),
    })
    .optional(),
  permissions: z.enum(["allow", "ask"]),
  explainer: z.literal(true).optional(),
  main: z.literal(true).optional(),
  learner: z.literal(true).optional(),
  noProviderWebSearch: z.literal(true).optional(),
  remember: z.literal(true).optional(),
  knowledge: knowledgeMode.optional(),
  knowledgeNotes: z.string().max(8192).optional(),
  memoryIndex: z
    .string()
    .max(16 * 1024)
    .optional(),
  /**
   * The step's own variables and secrets. Only for the CLI: they must not reach the shim itself,
   * which is root.
   */
  env: z.record(z.string(), z.string()),
  /** PATH assembled by the runner for the unprivileged CLI. */
  toolPath: z.string().optional(),
  callLimit: z.int().positive(),
  /** Only turns count, and not while only a permission is open. */
  seconds: z.number().positive(),
});

export type ShimStart = z.infer<typeof shimStart>;
/**
 * An execution's own folder, mounted at `SHIM_FOLDER`: root and the server's group, never the
 * agent's user.
 */
export const SHIM_FOLDER = "/run/runvo-shim";
/**
 * The attachments once more, for the shim: it may not enter the workspace, which belongs to the
 * agent.
 */
export const SHIM_ATTACHMENTS = "/run/runvo-attachments";

export const SHIM_FILES = {
  start: "start.json",
  /** 64 hex digits from the runner. Who can read it may use the socket. */
  token: "token",
  socket: "control.sock",
  /** One `ShimEvent` as JSON per line. Only whole lines count. */
  spool: "spool.ndjson",
  /** Written every 30 seconds. Older than 5 minutes: the runner stops the execution. */
  alive: "alive",
} as const;

/**
 * The socket speaks JSON, one value per line. The first line must be `{ token, after }`; then the
 * shim sends every event after that number and answers each command.
 */
export type ShimHello = { token: string; after: number };

export type ShimSays =
  | { event: ShimEvent }
  | { answer: { id: string } & ShimAnswer }
  | { knowledge: KnowledgeRequest }
  | { main: MainCall };
