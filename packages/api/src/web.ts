// How requests travel. Client (R8) and server (R11) both follow this.
import type { Action, Problem, Result } from "@runvo/core";

/** Goes up when an older client would no longer understand the answers. */
export const API = 1;
/**
 * Reads: `GET <path>?input=<JSON>`. Writes: `POST <path>` with a `Write`. The answer is a `Result`
 * as JSON. A successful `knowledge.export` returns ZIP bytes.
 */
export const pathOf = (action: Action): string => `/api/${action}`;
export type Write = { input: unknown; request: string };

/**
 * Actions that change nothing. All others are writes and need a request id and, with a cookie, the
 * CSRF header.
 */
export const READS: readonly Action[] = [
  "project.list",
  "project.setup",
  "project.setup_look",
  "project.setup_preview",
  "project.trusted_repos.get",
  "pipeline.list",
  "pipeline.get",
  "pipeline.check",
  "pipeline.examples",
  "pipeline.catalog",
  "pipeline.proposal",
  "pipeline.proposals",
  "start.waiting",
  "start.get",
  "start.held",
  "run.list",
  "run.get",
  "run.log",
  "run.activity",
  "run.page",
  "run.inspect",
  "run.given",
  "run.files",
  "inbox.list",
  "inbox.get",
  "agent.list",
  "agent.model_lists",
  "agent.saved",
  "tool.list",
  "tool.names",
  "tool.definitions",
  "agent.usage",
  "agent.choices",
  "skill.list",
  "skill.get",
  "trigger.list",
  "connection.list",
  "secret.list",
  "knowledge.search",
  "knowledge.learning",
  "knowledge.learning_log",
  "knowledge.get",
  "knowledge.export",
  "knowledge.ideas",
  "knowledge.idea_compare",
  "chat.list",
  "chat.get",
  "chat.activity",
  "chat.settings",
  "chat.secret_inbox",
  "secret.request_status",
  "notification.webhook_list",
  "notification.desktop_status",
  "notification.desktop_read",
  "notification.status",
  "notification.telegram_status",
  "person.me",
  "person.keys",
  "system.status",
  "system.about",
  "system.backups",
  "system.space_to_free",
  "system.settings",
  "system.standby",
  "system.audit",
];

/** YAML can be larger than an HTTP request line. This read also accepts a JSON body. */
export const BODY_READS: readonly Action[] = ["pipeline.check", "project.setup_preview"];
export const OPERATION_HEADER = "x-runvo-operation";
export const CSRF_HEADER = "x-runvo-csrf";
/** Who asks: a browser by its cookie, the CLI by `Authorization: Bearer <key>`, on every path below too.
 *  `?topics=<JSON array of Topic>`. Server-sent events: `id` is the event's number, `data` a `LiveEvent`. A client that was away sends `after=<number>`. Without `after` only new events come. The headers are sent at once. A comment line every 15 seconds shows that the line is alive. */
export const LIVE_PATH = "/api/live";
export const LIVE_CURSOR = "x-runvo-live-cursor";
/** Advertised on system.status when the server accepts a shared browser live connection. */
export const LIVE_SHARED = "x-runvo-live-shared";

/** A same-origin browser worker can upgrade LIVE_PATH and follow several independent lines. */
export type LiveRequest =
  { id: number; topics: import("./inputs").Topic[]; after?: number } | { id: number; close: true };
/** Null is the heartbeat. The first frame of each line gives its replay starting point. */
export type LiveFrame =
  { id: number; cursor: number } | { id: number; event: import("./views").LiveEvent } | null;
/** The bytes as a download (`attachment`), status 200, or a `Result` with its status. */
export const filePath = (file: string): string => `/api/files/${file}`;
/**
 * An attachment of the main agent's chat, only for the signed-in owner. `PUT` with the bytes
 * answers with a `Result<ChatFile>`. `GET` shows a picture and downloads anything else.
 */
export const chatFilePath = (file: string): string => `/api/chat/files/${file}`;
/**
 * A WebSocket: binary messages with keys from the client, with output from the server. A text
 * message from the client is `{ columns, rows }`.
 */
export const terminalPath = (id: string): string => `/api/terminals/${encodeURIComponent(id)}`;

const status: Record<Problem["code"], number> = {
  invalid: 400,
  signed_out: 401,
  not_allowed: 403,
  not_found: 404,
  changed_meanwhile: 409,
  matching_start: 409,
  paused: 409,
  locked: 423,
  unavailable: 503,
};

export const statusOf = (result: Result<unknown>): number =>
  result.ok ? 200 : status[result.problems[0]?.code ?? "unavailable"];
