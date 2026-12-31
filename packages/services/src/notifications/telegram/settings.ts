import { type Caller, ok, refuse, type TelegramPreferences } from "@runvo/core";
import type { Ports, ReadTx, Row, TelegramResult, Tx } from "@runvo/ports";
import type { Handles } from "../../interfaces";

export const BOT = "telegram";
export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

export const defaults: TelegramPreferences = {
  projects: "all",
  notices: ["failed", "unclear", "waiting"],
};

export const botOf = (tx: ReadTx) => tx.table("telegram_bot").get(BOT);
export const standby = (tx: ReadTx) => tx.table("settings").get("standby") !== undefined;
export const codeHash = (code: string) => new Bun.CryptoHasher("sha256").update(code).digest("hex");
export const unavailable = () => refuse("unavailable", "Telegram is unavailable.");
const liveFirst = () => refuse("paused", "Go live before turning on Telegram.");
export const CONFLICT = "Another program is polling Telegram with this token.";

export const wake = (tx: Tx, at: number) =>
  tx.events.add({ at, about: {}, is: "changed", data: { what: "system" } });

/** On, but with nobody to write to: after a restore the account must be linked again. */
export const nobodyLinked = (tx: ReadTx, telegram: Ports["telegram"]) => {
  const row = botOf(tx);
  return (
    !!row?.on && !!row.sealed && !row.account && !!telegram && !telegram.development && !standby(tx)
  );
};

export const NOBODY_LINKED =
  "Telegram is on, but your account isn't linked, so nothing is sent. Get a pairing code on the Notifications page.";

export function telegramProblem(result: Exclude<TelegramResult<unknown>, { ok: true }>) {
  if (result.status === 409) return CONFLICT;
  if (result.status === 401 || result.status === 404)
    return "Telegram rejected the bot token. Check it with BotFather.";
  if (result.status === 429) return "Telegram asked us to wait. Try again in a moment.";
  return "Runvo couldn't reach Telegram. Check the server's internet connection.";
}

export function openBot(
  { vault, telegram }: Ports,
  row: Row<"telegram_bot">,
  signal?: AbortSignal,
) {
  if (!vault || !telegram || !row.sealed) return undefined;
  try {
    const token = vault.open(row.sealed, BOT, 1);
    return { token, channel: telegram.connect(token, signal) };
  } catch {
    return undefined;
  }
}

export function pairTelegram({ store, clock, telegram }: Ports, who: Caller) {
  if (who.entry !== "app" || !("user" in who.actor))
    return refuse("not_allowed", "Pair from the private app.");
  if (!telegram || telegram.development) return unavailable();
  const user = who.actor.user;
  const code = clock.secret().slice(0, 12);
  const until = clock.now() + 10 * MINUTE;
  const hash = codeHash(code);
  return store.change((tx) => {
    const row = botOf(tx);
    if (standby(tx)) return liveFirst();
    if (!row?.on || !row.sealed)
      return refuse("invalid", "Save a bot token and turn on Telegram first.");
    if (row.account) return refuse("invalid", "Unlink the current Telegram account first.");
    tx.table("telegram_bot").replace(row, { ...row, pairing: { hash, until, tries: 0, user } });
    return ok({ code, until });
  });
}

type TelegramSettingsActions = Pick<
  Handles<"notification">,
  `notification.telegram_${string}` & keyof Handles<"notification">
>;

function availableProjects(tx: ReadTx, projects: TelegramPreferences["projects"]) {
  return projects === "all"
    ? projects
    : [...new Set(projects)].filter((id) => {
        const project = tx.table("projects").get(id);
        return project && project.removedAt === undefined;
      });
}

export function telegramSettings(ports: Ports): TelegramSettingsActions {
  const { store, clock, vault, telegram } = ports;
  function change(work: (row: Row<"telegram_bot">, tx: Tx) => Row<"telegram_bot">) {
    return store.change((tx) => {
      const old = botOf(tx);
      if (!old) return ok(null);
      const row = work(old, tx);
      if (row !== old) {
        tx.table("telegram_bot").replace(old, row);
        wake(tx, clock.now());
      }
      return ok(null);
    });
  }
  return {
    async "notification.telegram_status"() {
      return store.read((tx) => {
        const row = botOf(tx);
        const account = row?.account;
        return ok({
          projects: availableProjects(tx, row?.projects ?? defaults.projects),
          notices: row?.notices ?? defaults.notices,
          protect: row?.protect !== false,
          saved: Boolean(row?.sealed),
          on: row?.on ?? false,
          standby: standby(tx),
          development: telegram?.development ?? false,
          ...(account && { account: { id: account.id, name: account.name } }),
          ...(row?.problem && { problem: row.problem }),
          ...(row?.delivery && { delivery: row.delivery }),
        });
      });
    },
    async "notification.telegram_save"(_who, { token, ...chosen }) {
      let sealed: string | undefined;
      if (token) {
        if (!vault || !telegram) return unavailable();
        try {
          sealed = vault.seal(token, BOT, 1);
        } catch {
          return unavailable();
        }
      }
      return store.change((tx) => {
        const old = botOf(tx);
        const preferences = {
          projects: availableProjects(tx, chosen.projects),
          notices: [...new Set(chosen.notices)],
          protect: chosen.protect ?? old?.protect,
        };
        const fresh = { id: BOT, generation: clock.newId(), on: false };
        const row = sealed
          ? {
              ...fresh,
              ...preferences,
              sealed,
              on: !standby(tx) && !telegram?.development && (!old?.sealed || old.on),
            }
          : { ...(old ?? fresh), ...preferences };
        if (old) tx.table("telegram_bot").replace(old, row);
        else tx.table("telegram_bot").add(row);
        wake(tx, clock.now());
        return ok(null);
      });
    },
    async "notification.telegram_switch"(_who, { on }) {
      if (on && (!telegram || telegram.development || !vault)) return unavailable();
      if (on && store.read(standby)) return liveFirst();
      if (on && !store.read(botOf)?.sealed) return refuse("invalid", "Save a bot token first.");
      return change((row, tx) => {
        if (row.on === on) return row;
        const deliveryGeneration = row.deliveryGeneration ?? row.generation;
        if (on) {
          for (const { id } of tx
            .table("telegram_messages")
            .find({ deliveryGeneration, deferred: true })) {
            tx.jobs.add({
              key: `telegram:message:${id}`,
              job: { do: "telegram_message", message: id },
            });
          }
        }
        return {
          ...row,
          on,
          generation: clock.newId(),
          deliveryGeneration,
          pairing: undefined,
          problem: undefined,
        };
      });
    },
    async "notification.telegram_remove"() {
      return change((row) => ({
        id: BOT,
        generation: clock.newId(),
        on: false,
        projects: row.projects,
        notices: row.notices,
        protect: row.protect,
      }));
    },
    async "notification.telegram_unlink"() {
      return change((row) => ({
        ...row,
        generation: clock.newId(),
        deliveryGeneration: undefined,
        account: undefined,
        pairing: undefined,
      }));
    },
    async "notification.telegram_test"() {
      if (store.read(standby)) return liveFirst();
      const row = store.read(botOf);
      if (!row?.sealed) return refuse("invalid", "Save a bot token first.");
      const bot = openBot(ports, row);
      if (!bot) return refuse("unavailable", "Runvo couldn't read the bot token. Save it again.");
      const test = await bot.channel.getMe();
      if (store.read(botOf)?.sealed !== row.sealed)
        return refuse("changed_meanwhile", "The bot token changed. Test it again.");
      if (!test.ok) return refuse("unavailable", telegramProblem(test));
      const name = test.value
        .replaceAll(bot.token, "***")
        .replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "�")
        .slice(0, 100);
      if (!row.account) return ok({ name, sent: false });
      const sent = await bot.channel.send(
        row.account.id,
        "Runvo: a test. Messages arrive here.",
        [],
        row.protect !== false,
      );
      return sent.ok ? ok({ name, sent: true }) : refuse("unavailable", telegramProblem(sent));
    },
  };
}
