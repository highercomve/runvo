import type { ChatModel, MessagePart } from "@runvo/api";
import {
  type Activity,
  type ConversationId,
  type ExecutionId,
  type LoginId,
  type ModelChoice,
  modelChoice,
  ok,
  type Result,
  refuse,
  type Time,
  UNSENT_FILE_LIFE,
  visibleName,
} from "@runvo/core";
import type { AgentCatalog, Clock, ReadTx, Row, Tx } from "@runvo/ports";
import { modelOffered } from "../agents/steps";
import { lighten } from "../held";
import { dropContext, dropFiles, filesOf } from "./files";

/** What the Agents page says, for new conversations. */
export const choiceOf = (tx: ReadTx): ModelChoice | undefined =>
  modelChoice.safeParse(tx.table("settings").get("main_agent")?.value).data;

export const usesNativeDefault = (login: Row<"logins">, { model, effort }: ModelChoice) =>
  model === "default" && !effort && !login.models?.some(({ id }) => id === model);

export function cliDefault(login: Row<"logins">): ModelChoice {
  const model =
    login.models?.find((one) => one.default) ?? login.models?.find(({ id }) => id === "default");
  return {
    agent: login.agent,
    model: model?.id ?? "default",
    ...(model?.defaultEffort && { effort: model.defaultEffort }),
  };
}

export function offeredInChat(
  login: Row<"logins">,
  choice: ModelChoice,
  name: string,
  where: string,
) {
  return usesNativeDefault(login, choice) ? ok(null) : modelOffered(choice, name, login, where);
}

export function choiceForNew(tx: ReadTx, agents: AgentCatalog | undefined) {
  const saved = choiceOf(tx);
  if (saved && mainSetup(tx, agents, saved).ok) return saved;
  return tx
    .table("logins")
    .find({ main: true })
    .filter(
      ({ agent, folder, expired }) =>
        mainProvider(agent) && agents?.list().includes(agent) && folder && !expired,
    )
    .sort((a, b) => (a.connectedAt ?? 0) - (b.connectedAt ?? 0) || a.id.localeCompare(b.id))
    .map(cliDefault)[0];
}

export const choiceFor = (
  tx: ReadTx,
  { choice }: Row<"conversations">,
  agents: AgentCatalog | undefined,
) => choice ?? choiceForNew(tx, agents);

export const preferenceKey = ({ agent, model }: ModelChoice) => JSON.stringify([agent, model]);

export const mainProvider = (agent: string) =>
  agent === "claude" || agent === "codex" || agent === "agy";

export const chatTitleOf = (text: string) => text.split(/\s+/u).join(" ").slice(0, 80);
export const CHAT_HISTORY = 90 * 24 * 60 * 60_000;

const TURNS = 2;
type Hide = (text: string) => string;

export function signedInFor(
  tx: ReadTx,
  agents: AgentCatalog | undefined,
  agent: string | undefined,
) {
  const login =
    agent !== undefined && agents?.list().includes(agent) ? mainLogin(tx, agent) : undefined;
  return login?.folder && !login.expired ? { ...login, folder: login.folder } : undefined;
}

/** The choice and its login, if a turn could begin with them now. */
export function mainSetup(
  tx: ReadTx,
  agents: AgentCatalog | undefined,
  choice: ModelChoice | undefined,
  where = "at the message box",
): Result<{ choice: ModelChoice; login: Row<"logins"> & { folder: string } }> {
  const login = signedInFor(tx, agents, choice?.agent);
  if (!choice || !mainProvider(choice.agent) || !login || !agents)
    return refuse("unavailable", `Choose a model and sign in to the main agent ${where}.`);
  const offered = offeredInChat(login, choice, agents.facts(choice.agent).name, where);
  return offered.ok ? ok({ choice, login }) : offered;
}

/** With the name that the CLI gives the model. */
export function namedChoice(tx: ReadTx, choice: ModelChoice): ChatModel {
  return {
    ...choice,
    name:
      mainLogin(tx, choice.agent)?.models?.find(({ id }) => id === choice.model)?.name ??
      (choice.model === "default" ? "CLI default" : choice.model),
  };
}

/** The containers that a new one has to wait for. A Codex login serves one at a time. */
export function inTheWay(tx: ReadTx, agent: string) {
  const open = tx
    .table("conversations")
    .find()
    .flatMap((row) => (row.box ? [{ ...row, box: row.box }] : []));
  const same =
    agent === "codex" || agent === "agy" ? open.filter(({ box }) => box.agent === agent) : [];
  if (same.length) return same;
  return open.length >= TURNS ? open : [];
}

export function hideIn(hide: Hide, value: unknown): unknown {
  if (typeof value === "string") return hide(value);
  if (Array.isArray(value)) return value.map((item) => hideIn(hide, item));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [hide(name), hideIn(hide, item)]),
    );
  return value;
}

export const shownActivity = (activity: Activity, hide: Hide): Activity => ({
  ...activity,
  title: hide(activity.title),
  input: hideIn(hide, activity.input),
  result: hideIn(hide, activity.result),
});

const isText = ({ kind, parent }: Activity) => kind === "message" && !parent;

/**
 * One part for each activity, in the same order, so that a single one can be sent while the agent
 * works. The end of the turn gives the last text in full.
 */
export function replyPart(
  { activities = [], answer, state }: Row<"chat_messages">,
  index: number,
  hide: Hide,
): MessagePart | undefined {
  const last = answer === undefined ? undefined : activities.findLastIndex(isText);
  const activity = activities[index];
  if (!activity)
    return answer && last === -1 && index === activities.length
      ? { is: "text", markdown: hide(answer) }
      : undefined;
  if (!isText(activity)) return { is: "activity", ...lighten(shownActivity(activity, hide)) };
  return {
    is: "text",
    markdown: hide(
      index === last && answer
        ? answer
        : typeof activity.result === "string"
          ? activity.result
          : activity.title,
    ),
    ...(state === "running" && activity.status === "running" && { writing: true }),
  };
}

export const replyOf = (row: Row<"chat_messages">, hide: Hide): MessagePart[] =>
  Array.from({ length: (row.activities?.length ?? 0) + 1 }, (_, index) =>
    replyPart(row, index, hide),
  ).filter((part) => part !== undefined);

export function wakeChat(tx: Tx, conversation: ConversationId) {
  tx.jobs.add({ key: `chat_work:${conversation}`, job: { do: "chat_work", conversation } });
}

export function chatChanged(tx: Tx, at: Time) {
  tx.events.add({ at, about: {}, is: "changed", data: { what: "chat" } });
}

export function stoppingChat(
  tx: Tx,
  clock: Clock,
  row: Row<"conversations">,
  problem?: string,
): ExecutionId | undefined {
  const { id, box } = row;
  const messages = tx.table("chat_messages");
  for (const message of messages.find({ conversation: id, state: "waiting" }))
    messages.replace(message, { ...message, state: "not_sent" });
  const cards = tx.table("chat_cards");
  for (const card of cards.find({ conversation: id, state: "open" }))
    cards.replace(card, { ...card, state: "expired" });
  const secrets = tx.table("chat_secrets");
  for (const card of secrets.find({ conversation: id })) {
    if (card.state === "open" || card.state === "pending")
      secrets.replace(card, { ...card, state: card.state === "open" ? "expired" : "again" });
  }
  tx.table("conversations").replace(row, {
    ...row,
    stopMark: clock.newId(),
    ...(box && { box: { ...box, stop: true } }),
  });
  if (box) {
    const active = box.message && messages.get(box.message);
    if (active && active.state === "running")
      messages.replace(active, {
        ...active,
        state: problem ? "failed" : "stopped",
        problem,
        ended: clock.now(),
      });
    wakeChat(tx, id);
  }
  chatChanged(tx, clock.now());
  return box?.id;
}

export function stopMainLogin(tx: Tx, clock: Clock, login: LoginId) {
  for (const row of tx.table("conversations").find())
    if (row.box?.login === login) stoppingChat(tx, clock, row, "The main agent signed out.");
}

export const titleFor = (tx: ReadTx, message: Row<"chat_messages">) =>
  chatTitleOf(
    message.text.trim() || visibleName(filesOf(tx, message)[0]?.name ?? "New conversation"),
  );

/** Ends only the running turn; what waits goes on waiting. */
export function endTurn(tx: Tx, clock: Clock, id: ConversationId) {
  const row = tx.table("conversations").get(id);
  const active = row?.box?.message && tx.table("chat_messages").get(row.box.message);
  if (!row?.box || !active) return;
  if (active.state === "running")
    tx.table("chat_messages").replace(active, { ...active, state: "stopped" });
  tx.table("conversations").replace(row, { ...row, box: { ...row.box, stop: true } });
  chatChanged(tx, clock.now());
}

export const waiting = (tx: ReadTx, conversation: ConversationId) =>
  tx
    .table("chat_messages")
    .find({ conversation, state: "waiting" })
    .sort((a, b) => a.order.localeCompare(b.order));

/** Before the others that wait, which keep their order. */
export function putFirst(tx: Tx, clock: Clock, message: Row<"chat_messages">) {
  const others = waiting(tx, message.conversation).filter(({ id }) => id !== message.id);
  for (const row of [message, ...others])
    tx.table("chat_messages").replace(row, { ...row, order: clock.newId() });
}

export function deleteChat(tx: Tx, clock: Clock, row: Row<"conversations">) {
  stoppingChat(tx, clock, row);
  const rows = tx.table("conversations");
  const current = rows.get(row.id);
  if (current) rows.replace(current, { ...current, deleted: true });
  for (const { id } of tx.table("chat_secrets").find({ conversation: row.id }))
    tx.table("chat_secrets").remove(id);
  for (const { id } of tx.table("chat_cards").find({ conversation: row.id }))
    tx.table("chat_cards").remove(id);
  for (const message of tx.table("chat_messages").find({ conversation: row.id })) {
    dropContext(tx, clock, message);
    tx.table("chat_messages").remove(message.id);
  }
  dropFiles(
    tx,
    tx
      .table("chat_files")
      .find({ conversation: row.id })
      .filter(({ gone }) => !gone),
  );
  wakeChat(tx, row.id);
}

export function ageChat(tx: Tx, clock: Clock) {
  const cutoff = clock.now() - CHAT_HISTORY;
  const conversations = tx.table("conversations");
  const messages = tx.table("chat_messages");
  const secrets = tx.table("chat_secrets");
  for (const row of secrets.find()) if (row.at <= cutoff) secrets.remove(row.id);
  for (const row of messages.find()) {
    if (row.at > cutoff) continue;
    dropFiles(tx, filesOf(tx, row));
    dropContext(tx, clock, row);
    messages.remove(row.id);
  }
  for (const row of conversations.find()) {
    if (row.deleted) continue;
    if (row.at <= cutoff || (row.draft && row.at <= clock.now() - UNSENT_FILE_LIFE))
      deleteChat(tx, clock, row);
    else if (row.titleMessage && !messages.get(row.titleMessage)) {
      const next = messages.find({ conversation: row.id }).findLast(({ removed }) => !removed);
      conversations.replace(row, {
        ...row,
        ...(!row.named && { title: next ? titleFor(tx, next) : "New conversation" }),
        titleMessage: next?.id,
      });
      chatChanged(tx, clock.now());
    }
  }
}

export const mainLogin = (tx: ReadTx, agent: string) =>
  tx.table("logins").find({ agent, main: true })[0];
