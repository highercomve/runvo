import type { MessagePart } from "@runvo/api";
import { type Activity, type ConversationId, type ExecutionId, type LoginId, type ModelChoice, modelChoice, ok, type Result, refuse, type Time } from "@runvo/core";
import type { AgentCatalog, Clock, ReadTx, Row, Tx } from "@runvo/ports";
import { modelOffered } from "../agents/steps";
import { lighten } from "../held";

export const choiceOf = (tx: ReadTx): ModelChoice | undefined => modelChoice.safeParse(tx.table("settings").get("main_agent")?.value).data;

export const mainProvider = (agent: string) => agent === "claude" || agent === "codex";
export const chatTitleOf = (text: string) => text.split(/\s+/u).join(" ").slice(0, 80);
export const CHAT_HISTORY = 90 * 24 * 60 * 60_000;

const TURNS = 2;
type Hide = (text: string) => string;

/** The choice and its login, if a turn could begin with them now. */
export function mainSetup(tx: ReadTx, agents: AgentCatalog | undefined): Result<{ choice: ModelChoice; login: Row<"logins"> & { folder: string } }> {
  const choice = choiceOf(tx);
  const login = choice && mainLogin(tx, choice.agent);
  if (!choice || !login?.folder || login.expired || !agents?.list().includes(choice.agent)) return refuse("unavailable", "Choose a model and sign in to the main agent on the Agents page.");
  const offered = modelOffered(choice, agents.facts(choice.agent).name, login, "on the Agents page");
  return offered.ok ? ok({ choice, login: { ...login, folder: login.folder } }) : offered;
}

/** The containers that a new one has to wait for. A Codex login serves one at a time. */
export function inTheWay(tx: ReadTx, agent: string) {
  const open = tx
    .table("conversations")
    .find()
    .flatMap((row) => (row.box ? [{ ...row, box: row.box }] : []));
  const same = agent === "codex" ? open.filter(({ box }) => box.agent === "codex") : [];
  if (same.length) return same;
  return open.length >= TURNS ? open : [];
}

export function hideIn(hide: Hide, value: unknown): unknown {
  if (typeof value === "string") return hide(value);
  if (Array.isArray(value)) return value.map((item) => hideIn(hide, item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [hide(name), hideIn(hide, item)]));
  return value;
}

export const shownActivity = (activity: Activity, hide: Hide): Activity => ({ ...activity, title: hide(activity.title), input: hideIn(hide, activity.input), result: hideIn(hide, activity.result) });

const isText = ({ kind, parent }: Activity) => kind === "message" && !parent;
/** One part for each activity, in the same order, so that a single one can be sent while the agent works. The end of the turn gives the last text in full. */
export function replyPart({ activities = [], answer, state }: Row<"chat_messages">, index: number, hide: Hide): MessagePart | undefined {
  const last = answer === undefined ? undefined : activities.findLastIndex(isText);
  const activity = activities[index];
  if (!activity) return answer && last === -1 && index === activities.length ? { is: "text", markdown: hide(answer) } : undefined;
  if (!isText(activity)) return { is: "activity", ...lighten(shownActivity(activity, hide)) };
  return {
    is: "text",
    markdown: hide(index === last && answer ? answer : typeof activity.result === "string" ? activity.result : activity.title),
    ...(state === "running" && activity.status === "running" && { writing: true }),
  };
}
export const replyOf = (row: Row<"chat_messages">, hide: Hide): MessagePart[] =>
  Array.from({ length: (row.activities?.length ?? 0) + 1 }, (_, index) => replyPart(row, index, hide)).filter((part) => part !== undefined);

export function wakeChat(tx: Tx, conversation: ConversationId) {
  tx.jobs.add({ key: `chat_work:${conversation}`, job: { do: "chat_work", conversation } });
}

export function chatChanged(tx: Tx, at: Time) {
  tx.events.add({ at, about: {}, is: "changed", data: { what: "chat" } });
}

export function stoppingChat(tx: Tx, clock: Clock, row: Row<"conversations">, problem?: string): ExecutionId | undefined {
  const { id, box } = row;
  const messages = tx.table("chat_messages");
  for (const message of messages.find({ conversation: id, state: "waiting" })) messages.replace(message, { ...message, state: "not_sent" });
  if (box) {
    const active = box.message && messages.get(box.message);
    if (active && active.state === "running") messages.replace(active, { ...active, state: problem ? "failed" : "stopped", problem, ended: clock.now() });
    tx.table("conversations").replace(row, { ...row, box: { ...box, stop: true } });
    wakeChat(tx, id);
  }
  chatChanged(tx, clock.now());
  return box?.id;
}

export function stopMainLogin(tx: Tx, clock: Clock, login: LoginId) {
  for (const row of tx.table("conversations").find()) if (row.box?.login === login) stoppingChat(tx, clock, row, "The main agent signed out.");
}

export function deleteChat(tx: Tx, clock: Clock, row: Row<"conversations">) {
  stoppingChat(tx, clock, row);
  const rows = tx.table("conversations");
  const current = rows.get(row.id);
  if (current) rows.replace(current, { ...current, deleted: true });
  for (const { id } of tx.table("chat_messages").find({ conversation: row.id })) tx.table("chat_messages").remove(id);
  wakeChat(tx, row.id);
}

export function ageChat(tx: Tx, clock: Clock) {
  const cutoff = clock.now() - CHAT_HISTORY;
  const conversations = tx.table("conversations");
  const messages = tx.table("chat_messages");
  for (const row of messages.find()) if (row.at <= cutoff) messages.remove(row.id);
  for (const row of conversations.find()) {
    if (row.deleted) continue;
    if (row.at <= cutoff) deleteChat(tx, clock, row);
    else if (row.titleMessage && !messages.get(row.titleMessage)) {
      const next = messages.find({ conversation: row.id }).findLast(({ removed }) => !removed);
      conversations.replace(row, { ...row, title: next ? chatTitleOf(next.text) : "New conversation", titleMessage: next?.id });
      chatChanged(tx, clock.now());
    }
  }
}

export const mainLogin = (tx: ReadTx, agent: string) => tx.table("logins").find({ agent, main: true })[0];
