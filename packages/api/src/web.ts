// How requests travel. Client (R8) and server (R11) both follow this.
import type { Action, Problem, Result } from "@runvo/core";

/** Goes up when an older client would no longer understand the answers. */
export const API = 1;
/** Reads: `GET <path>?input=<JSON>`. Writes: `POST <path>` with a `Write`. The answer is always a `Result` as JSON. */
export const pathOf = (action: Action): string => `/api/${action}`;
export type Write = { input: unknown; request: string };
/** Actions that change nothing. All others are writes and need a request id and, with a cookie, the CSRF header. */
export const READS: readonly Action[] = [
  "project.list",
  "pipeline.list",
  "pipeline.get",
  "pipeline.check",
  "pipeline.examples",
  "start.held",
  "run.list",
  "run.get",
  "run.log",
  "run.activity",
  "run.files",
  "inbox.list",
  "agent.list",
  "agent.choices",
  "trigger.list",
  "connection.list",
  "knowledge.search",
  "knowledge.get",
  "chat.list",
  "person.me",
  "person.keys",
  "system.status",
  "system.settings",
  "system.audit",
];
export const CSRF_HEADER = "x-runvo-csrf";
/** Server-sent events: `id` is the event's number, `data` a `LiveEvent`. A client that was away sends `after=<number>`. A comment line every 15 seconds shows that the line is alive. */
export const LIVE_PATH = "/api/live";
export const filePath = (file: string): string => `/api/files/${file}`;
const status: Record<Problem["code"], number> = { invalid: 400, signed_out: 401, not_allowed: 403, not_found: 404, changed_meanwhile: 409, paused: 409, locked: 423, unavailable: 503 };
export const statusOf = (result: Result<unknown>): number => (result.ok ? 200 : status[result.problems[0]?.code ?? "unavailable"]);
