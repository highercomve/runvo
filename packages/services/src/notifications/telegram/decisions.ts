import { type Action, type Caller, type RequestId, type Result, refuse } from "@runvo/core";
import type { Clock, Store, Tx } from "@runvo/ports";
import { requeueMessage } from "./poll";
import { botOf, standby } from "./settings";

export function telegramChange<T>(
  store: Store,
  clock: Clock,
  who: Caller,
  request: RequestId,
  action: Action,
  about: string,
  write: (tx: Tx) => Result<T>,
): Result<T> {
  if (who.entry !== "telegram") return store.change(write);
  return store.change((tx) =>
    telegramWrite(tx, clock, who, request, action, about, () => write(tx)),
  );
}

function telegramWrite<T>(
  tx: Tx,
  clock: Clock,
  who: Caller,
  request: RequestId,
  action: Action,
  about: string,
  write: () => Result<T>,
): Result<T> {
  const updates = tx.table("telegram_updates");
  const update = updates.get(request);
  const bot = botOf(tx);
  if (
    !update ||
    !bot?.on ||
    standby(tx) ||
    !bot.account ||
    !("user" in who.actor) ||
    bot.account.user !== who.actor.user ||
    update.generation !== bot.generation
  )
    return refuse("not_allowed", "Telegram is no longer linked.");
  if (update.decision) return refuse("changed_meanwhile", "This was already answered.");
  const confirmation = update.confirmation
    ? tx.table("telegram_messages").get(update.confirmation)
    : undefined;
  if (
    update.confirmation &&
    (!confirmation || confirmation.consumed || confirmation.at + 10 * 60_000 <= clock.now())
  )
    return refuse("changed_meanwhile", "This button is old.");
  const result = write();
  if (result.ok) {
    updates.replace(update, { ...update, decision: true });
    if (confirmation) {
      tx.table("telegram_messages").replace(confirmation, {
        ...confirmation,
        consumed: request,
        text: "Done.",
      });
      requeueMessage(tx, confirmation.id, clock.now());
    }
  }
  tx.table("audit").add({
    id: clock.newId(),
    at: clock.now(),
    by: who.actor,
    entry: "telegram",
    action,
    about,
    allowed: true,
  });
  return result;
}
