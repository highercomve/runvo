import {
  failureText,
  ok,
  type PushItem,
  type PushNotice,
  type RunTriggerEnding,
  refuse,
  notificationRules as rules,
  type UserId,
} from "@runvo/core";
import type { Clock, Ports, ReadTx, Row, Tx, Vault } from "@runvo/ports";
import { explainerMask, maskRunText } from "../connections";
import type { Handles } from "../interfaces";
import { desktopRevocation, ownerOf, revokeKey } from "../people";
import { unfinished } from "../projects";
import { causeOf, runEnding, runStopText } from "../runs/ending";
import { projectNotices, wantsEnding } from "./project";
import { privateRun, telegramAsk, telegramSecret, visibleTelegramText } from "./telegram/messages";
import { telegramSettings } from "./telegram/settings";
import { runWebhook, secretWebhook, webhookHandlers } from "./webhooks";

const KEY = "push_vapid";
const DEVICES = 8;
const standby = (tx: ReadTx) => tx.table("settings").get("standby") !== undefined;
const restored = () =>
  refuse("paused", "Go live before turning on notifications or sending a test.");
const unavailable = () => refuse("unavailable", "Notifications are unavailable.");
type Batch = Row<"push_batches">;
type Address = Pick<Batch, "user" | "step" | "pipeline">;
const FIRST = "0000000000000000";
const DESKTOP_SEQUENCE = "desktop_notification_sequence";
const DESKTOP_HISTORY = 256;
const latest = (tx: ReadTx) => {
  const value = tx.table("settings").get(DESKTOP_SEQUENCE)?.value;
  return typeof value === "string"
    ? value
    : (tx.table("desktop_notifications").find(undefined, { limit: 1 })[0]?.id ?? FIRST);
};

type Key = { publicKey: string; sealed: string };
export type PushTask = {
  done(work?: (tx: Tx) => void): void;
  again(milliseconds: number, work?: (tx: Tx) => void): void;
};

function savedKey(tx: ReadTx): Key | undefined {
  const value = tx.table("settings").get(KEY)?.value;
  if (
    value &&
    typeof value === "object" &&
    "publicKey" in value &&
    typeof value.publicKey === "string" &&
    "sealed" in value &&
    typeof value.sealed === "string"
  ) {
    return { publicKey: value.publicKey, sealed: value.sealed };
  }
}

const onDevice = (tx: ReadTx, user: UserId, device: string) =>
  tx.table("push_subscriptions").find({ user, device }, { limit: 1 })[0];

const itemId = (item: PushItem) =>
  "ask" in item
    ? item.ask
    : "failed" in item
      ? item.failed
      : "ended" in item
        ? item.ended
        : "backup" in item
          ? item.backup
          : "chat" in item
            ? item.chat
            : "secretRequest" in item
              ? item.secretRequest
              : item.test;

function enqueue(tx: Tx, clock: Clock, id: string, address: Address, item: PushItem) {
  const batches = tx.table("push_batches");
  const batch = batches.get(id);
  if (batch) {
    if (!batch.pending.some((pending) => itemId(pending) === itemId(item))) {
      batches.replace(batch, { ...batch, pending: [...batch.pending, item] });
    }
  } else {
    batches.add({ id, ...address, pending: [item], nextAt: clock.now() });
    tx.jobs.add({ key: `push:${id}`, job: { do: "push", batch: id } });
  }
}

function automatic(
  tx: Tx,
  clock: Clock,
  id: string,
  address: Address,
  item: PushItem,
  send = { browser: true, desktop: true },
) {
  const { user } = address;
  const desktop =
    send.desktop &&
    tx.table("api_keys").find({ user, may: "desktop_notifications" }, { limit: 1 }).length > 0;
  if (desktop) {
    // Use a monotonic cursor even when the server clock moves back.
    const next = String(BigInt(latest(tx)) + 1n).padStart(FIRST.length, "0");
    const settings = tx.table("settings");
    const previous = settings.get(DESKTOP_SEQUENCE);
    const sequence = { id: DESKTOP_SEQUENCE, value: next };
    if (previous) settings.replace(previous, sequence);
    else settings.add(sequence);
    tx.table("desktop_notifications").add({
      ...address,
      id: next,
      item,
      ...(address.step && { group: id }),
    });
  }
  const browser =
    send.browser && tx.table("push_subscriptions").find({ user }, { limit: 1 }).length > 0;
  if (browser) enqueue(tx, clock, id, address, item);
  return { desktop, browser };
}

export function askNotification(tx: Tx, clock: Clock, ask: Row<"asks">, run?: Row<"runs">) {
  if (standby(tx)) return;
  if (run) telegramAsk(tx, clock, ask, run);
  if (
    run &&
    unfinished(run.state) &&
    ask.attempt &&
    rules.waits(ask.state, ask.until, clock.now())
  ) {
    const others = tx.table("asks").find({ run: run.id, state: "open" });
    if (
      !others.some(
        (row) => row.id !== ask.id && row.attempt && rules.waits(row.state, row.until, clock.now()),
      )
    )
      runWebhook(tx, clock, run, "waiting");
  }
  const step = ask.step ?? run?.facts.attempts.find((attempt) => attempt.id === ask.attempt)?.step;
  const pipeline = run?.facts.compiled.pipeline.name;
  const preference = run && projectNotices(tx, run.project, "browser");
  if (preference && !preference.includes("waiting")) return;
  for (const user of ask.mayAnswer) {
    automatic(
      tx,
      clock,
      rules.askGroup(user, ask.id, run?.id, step),
      { user, step, pipeline },
      { ask: ask.id },
    );
  }
}

export function chatNotification(
  tx: Tx,
  clock: Clock,
  user: UserId,
  card: Row<"chat_cards">["id"],
  conversation: Row<"conversations">["id"],
) {
  if (standby(tx)) return;
  automatic(tx, clock, user + "/chat/" + conversation, { user }, { chat: card });
}

export function secretNotification(tx: Tx, clock: Clock, user: UserId, card: Row<"chat_secrets">) {
  if (standby(tx)) return;
  automatic(
    tx,
    clock,
    user + "/chat-secret/" + (card.conversation ?? "inbox"),
    { user },
    { secretRequest: card.id },
  );
  telegramSecret(tx, clock, card);
  secretWebhook(tx, clock, card);
}

export function failureNotification(tx: Tx, clock: Clock, before: Row<"runs">, run: Row<"runs">) {
  if (projectNotices(tx, run.project, "browser") || runEnding(run) === "couldnt_check") return;
  const user = rules.failed(before.state, run.state, run.by);
  if (!user || standby(tx)) return;
  automatic(
    tx,
    clock,
    rules.failureGroup(user, run.id),
    { user, pipeline: run.facts.compiled.pipeline.name },
    { failed: run.id },
  );
}

export function projectBrowserEnding(
  tx: Tx,
  clock: Clock,
  run: Row<"runs">,
  ending: RunTriggerEnding,
) {
  const chosen = projectNotices(tx, run.project, "browser");
  if (!(chosen ? wantsEnding(chosen, ending) : ending === "couldnt_check") || standby(tx)) return;
  const user = ownerOf(tx)?.id;
  if (!user) return;
  automatic(
    tx,
    clock,
    `${user}/ending/${ending}/${run.id}`,
    { user, pipeline: run.facts.compiled.pipeline.name },
    { ended: run.id, ending },
  );
}

export function backupNotification(
  tx: Tx,
  clock: Clock,
  user: UserId,
  text: string,
  send: { browser: boolean; desktop: boolean },
) {
  if (standby(tx)) return { browser: false, desktop: false };
  return automatic(tx, clock, `${user}/backup`, { user }, { backup: text }, send);
}

export function notificationHandlers(
  ports: Ports,
  session?: string,
  keyUser?: UserId,
): Handles<"notification"> {
  const { store, clock, push, vault } = ports;
  const user = (tx: ReadTx) => {
    if (!session) return keyUser;
    const row = tx.table("sessions").get(session);
    return row && row.until > clock.now() ? row.user : undefined;
  };
  const signedOut = () => refuse("signed_out", "Please sign in.");
  return {
    ...telegramSettings(ports),
    ...webhookHandlers(ports, session, keyUser),
    async "notification.desktop_status"(_who, { id }) {
      return store.read((tx) => {
        const owner = session && user(tx);
        if (!owner) return signedOut();
        const key = tx.table("api_keys").get(id);
        return ok({
          enabled: key?.user === owner && key.may === "desktop_notifications",
          standby: standby(tx),
        });
      });
    },
    async "notification.desktop_switch"(_who, input) {
      return store.change((tx) => {
        const owner = session && user(tx);
        if (!owner) return signedOut();
        const keys = tx.table("api_keys");
        const key = keys.get(input.id);
        if (key && (key.user !== owner || key.may !== "desktop_notifications"))
          return refuse("not_allowed", "This key belongs to something else.");
        if (!input.on) {
          if (key) revokeKey(tx, key);
          return ok(null);
        }
        if (standby(tx)) return restored();
        if (tx.table("settings").get(desktopRevocation(input.fingerprint)))
          return refuse(
            "changed_meanwhile",
            "This desktop key was revoked. Try again in a moment.",
          );
        if (key?.hash === input.fingerprint) return ok(null);
        if (key || keys.find({ hash: input.fingerprint }, { limit: 1 }).length)
          return refuse("not_allowed", "This desktop already has a key.");
        keys.add({
          id: input.id,
          user: owner,
          name: "Runvo desktop notifications",
          may: "desktop_notifications",
          hash: input.fingerprint,
          projects: "all",
          createdAt: clock.now(),
          notificationStart: latest(tx),
        });
        return ok(null);
      });
    },
    async "notification.desktop_read"(who, { after, seen, quiet }) {
      return store.read((tx) => {
        const key = who.key && tx.table("api_keys").get(who.key.id);
        if (
          key?.may !== "desktop_notifications" ||
          !("user" in who.actor) ||
          key.user !== who.actor.user
        )
          return signedOut();
        const start = key.notificationStart ?? FIRST;
        const since = after && after > start ? after : start;
        return ok(
          standby(tx)
            ? { through: since, messages: [] }
            : desktopMessages(tx, vault, key.user, since, clock.now(), seen ?? [], quiet ?? []),
        );
      });
    },
    async "notification.status"(_who, { device }) {
      return store.read((tx) => {
        const id = user(tx);
        return id
          ? ok({ enabled: Boolean(onDevice(tx, id, device)), standby: standby(tx) })
          : signedOut();
      });
    },
    async "notification.prepare"() {
      if (!push || !vault) return unavailable();
      const checked = store.read((tx) => {
        if (!user(tx)) return signedOut();
        if (standby(tx)) return restored();
        return ok(savedKey(tx));
      });
      if (!checked.ok) return checked;
      if (checked.value) return ok({ publicKey: checked.value.publicKey });
      let key: Key;
      try {
        const pair = push.makeKey();
        key = { publicKey: pair.publicKey, sealed: vault.seal(pair.privateKey, KEY, 1) };
      } catch {
        return unavailable();
      }
      return store.change((tx) => {
        if (!user(tx)) return signedOut();
        if (standby(tx)) return restored();
        const stored = savedKey(tx);
        if (stored) return ok({ publicKey: stored.publicKey });
        tx.table("settings").add({ id: KEY, value: key });
        return ok({ publicKey: key.publicKey });
      });
    },
    async "notification.enable"(_who, { device, ...subscription }) {
      if (!session) return signedOut();
      if (!push || !vault) return unavailable();
      if (!push.valid(subscription))
        return refuse("invalid", "This browser's push subscription isn't valid.");
      return store.change((tx) => {
        const id = user(tx);
        if (!id) return signedOut();
        if (standby(tx)) return restored();
        if (!savedKey(tx)) return unavailable();
        const table = tx.table("push_subscriptions");
        const devices = table.find({ user: id });
        const replace = devices.filter(
          (row) => row.device === device || row.endpoint === subscription.endpoint,
        );
        if (!replace.length && devices.length >= DEVICES)
          return refuse(
            "not_allowed",
            "Turn off notifications on another device first. You can use up to eight devices.",
          );
        for (const row of replace) table.remove(row.id);
        table.add({ ...subscription, device, user: id, session, id: clock.newId() });
        return ok(null);
      });
    },
    async "notification.disable"(_who, { device }) {
      return store.change((tx) => {
        const id = user(tx);
        if (!id) return signedOut();
        const found = onDevice(tx, id, device);
        if (found) tx.table("push_subscriptions").remove(found.id);
        return ok(null);
      });
    },
    async "notification.test"(_who, { device }) {
      return store.change((tx) => {
        const id = user(tx);
        if (!id) return signedOut();
        if (standby(tx)) return restored();
        const found = onDevice(tx, id, device);
        if (!found) return refuse("not_found", "Turn on notifications on this device first.");
        enqueue(tx, clock, `${id}/test/${device}`, { user: id }, { test: found.id });
        return ok(null);
      });
    },
  };
}

function whyFailed(
  tx: ReadTx,
  vault: Vault | undefined,
  run: Row<"runs">,
  ending: RunTriggerEnding = "failed",
): { why?: string } {
  if (privateRun(tx, run)) return {};
  const attempt = causeOf(run, ending);
  if (ending === "failed" && !attempt?.words) return {};
  const reason = attempt && failureText(attempt);
  const text =
    ending === "stopped"
      ? (runStopText(tx, run) ?? reason)
      : attempt && reason && `${attempt.step}: ${reason}`;
  if (!text) return {};
  return {
    why: visibleTelegramText(explainerMask(tx, vault)(maskRunText(tx, vault, run.id)(text))),
  };
}

function message(
  tx: ReadTx,
  vault: Vault | undefined,
  batch: Address,
  active: Pick<NonNullable<Batch["active"]>, "items" | "tag">,
  now: number,
) {
  const items = active.items.flatMap<PushNotice>((item) => {
    if ("secretRequest" in item) {
      const card = tx.table("chat_secrets").get(item.secretRequest);
      return card?.state === "open" && card.at + 86_400_000 > now
        ? [
            card.conversation
              ? { kind: "chat", conversation: card.conversation, secret: true }
              : { kind: "secret_inbox" },
          ]
        : [];
    }
    if ("chat" in item) {
      const card = tx.table("chat_cards").get(item.chat);
      return card?.state === "open" && card.at + 24 * 60 * 60_000 > now
        ? [{ kind: "chat", conversation: card.conversation }]
        : [];
    }
    if ("backup" in item) return [{ kind: "backup", text: item.backup }];
    if ("test" in item)
      return tx.table("push_subscriptions").get(item.test) ? [{ kind: "test" }] : [];
    if ("failed" in item) {
      const run = tx.table("runs").get(item.failed);
      return run?.state === "failed" && runEnding(run) !== "couldnt_check"
        ? [{ kind: "failed", run: item.failed, ...whyFailed(tx, vault, run) }]
        : [];
    }
    if ("ended" in item) {
      const run = tx.table("runs").get(item.ended);
      return run && runEnding(run) === item.ending
        ? [
            {
              kind: "ending",
              ending: item.ending,
              run: item.ended,
              ...(item.ending !== "succeeded" && whyFailed(tx, vault, run, item.ending)),
            },
          ]
        : [];
    }
    const row = tx.table("asks").get(item.ask);
    if (
      !row ||
      row.ignored ||
      !rules.waits(row.state, row.until, now) ||
      !row.mayAnswer.includes(batch.user)
    )
      return [];
    const run = row.run && tx.table("runs").get(row.run);
    const tracked =
      run &&
      rules.shownInChat(row.kind) &&
      [
        ...tx.table("chat_cards").find({ run: run.id }),
        ...tx.table("chat_cards").find({ checking: run.startKey }),
      ].find((card) => {
        const chat = tx.table("conversations").get(card.conversation);
        return chat && !chat.deleted;
      });
    if (tracked) return [{ kind: "chat", conversation: tracked.conversation }];
    return [{ kind: row.kind === "work_limit" && row.choices ? "quota" : row.kind, ask: row.id }];
  });
  return rules.message(items, active.tag, batch.pipeline, batch.step);
}

function desktopMessages(
  tx: ReadTx,
  vault: Vault | undefined,
  user: UserId,
  since: string,
  now: number,
  seen: string[],
  quiet: string[],
) {
  const rows = tx.table("desktop_notifications").find({ user }, { limit: DESKTOP_HISTORY });
  const through = rows[0]?.id;
  if (!through || through <= since) return { through: since, messages: [] };
  const groups = new Map(
    rows.map((row) => {
      if (row.group) return [row.id, row.group] as const;
      const ask = row.step && "ask" in row.item ? tx.table("asks").get(row.item.ask) : undefined;
      return [row.id, ask?.run ? rules.askGroup(user, ask.id, ask.run, row.step) : row.id] as const;
    }),
  );
  const cooling = new Set(quiet.map((tag) => groups.get(tag)));
  // A burst can trim a recent receipt's group from the feed before its minute is up.
  const trimmedReceipt = cooling.has(undefined);
  // A receipt covers its group through the newest event included in that notice.
  const delivered = new Map<string, string>();
  for (const tag of seen) {
    const group = groups.get(tag);
    if (group && tag > (delivered.get(group) ?? since)) delivered.set(group, tag);
  }
  const messages: NonNullable<ReturnType<typeof message>>[] = [];
  let deferred: string | undefined;
  const batches = new Map<string, { address: Address; items: PushItem[]; tag: string }>();
  for (const row of rows) {
    if (row.id <= since) break;
    const group = groups.get(row.id) ?? row.id;
    if (row.id <= (delivered.get(group) ?? since)) continue;
    if (cooling.has(group) || (trimmedReceipt && group !== row.id)) {
      deferred = row.id;
      continue;
    }
    const batch = batches.get(group);
    if (!batch) batches.set(group, { address: row, items: [row.item], tag: row.id });
    else if (!batch.items.some((item) => itemId(item) === itemId(row.item)))
      batch.items.push(row.item);
  }
  for (const { address, items, tag } of batches.values()) {
    const content = message(tx, vault, address, { items: items.reverse(), tag }, now);
    if (content) messages.push(content);
    if (messages.length > 3) break;
  }
  // A catch-up summary covers the whole feed. Otherwise, keep the cursor before the first deferred event.
  const checkpoint =
    deferred && messages.length <= 3
      ? String(BigInt(deferred) - 1n).padStart(FIRST.length, "0")
      : undefined;
  return { through, checkpoint, messages: messages.reverse() };
}

export async function sendPush({ store, clock, push, vault }: Ports, id: string, task: PushTask) {
  const now = clock.now();
  const prepared = store.change((tx) => {
    const table = tx.table("push_batches");
    const batch = table.get(id);
    if (standby(tx)) return { wait: rules.minute };
    if (!batch || !tx.table("users").get(batch.user)) return undefined;
    const cooldown = rules.cooldown(batch, now);
    if (cooldown) return { wait: cooldown };
    if (!batch.active && !batch.pending.length) return undefined;
    const key = savedKey(tx);
    if (!key || !push || !vault) return { wait: rules.minute };
    const targets = batch.pending.flatMap((item) => ("test" in item ? [item.test] : []));
    const active = batch.active ?? {
      tag: clock.newId(),
      items: batch.pending,
      devices: tx
        .table("push_subscriptions")
        .find({ user: batch.user })
        .filter((row) => !targets.length || targets.includes(row.id))
        .map((row) => row.id),
      failures: 0,
    };
    const content = message(tx, vault, batch, active, now);
    const devices = active.devices.flatMap((device) => {
      const row = tx.table("push_subscriptions").get(device);
      return row?.user === batch.user ? [row] : [];
    });
    const queue = rules.sending(batch, active, Boolean(content && devices.length), now);
    table.replace(batch, { ...batch, ...queue });
    return { active, content, devices, key, nextAt: queue.nextAt };
  });

  if (!prepared) return task.done((tx) => tx.table("push_batches").remove(id));
  if (prepared.wait !== undefined) return task.again(prepared.wait);
  const { active, content, devices, key, nextAt } = prepared;
  const deliver = async () => {
    if (!content || !devices.length || !push || !vault) return [];
    let privateKey: string;
    try {
      privateKey = vault.open(key.sealed, KEY, 1);
    } catch {
      return undefined;
    }
    return Promise.all(
      devices.map(async (device) => {
        try {
          return {
            device,
            result: await push.send(device, content, { publicKey: key.publicKey, privateKey }, now),
          };
        } catch {
          return { device, result: "retry" };
        }
      }),
    );
  };
  const results = await deliver();
  if (!results) return task.again(rules.minute);
  const retry = results.filter(({ result }) => result === "retry").map(({ device }) => device.id);
  const after = rules.sent(active, retry, nextAt, clock.now());
  task.again(after.delay, (tx) => {
    for (const { device, result } of results)
      if (result === "gone") tx.table("push_subscriptions").remove(device.id);
    const table = tx.table("push_batches");
    const batch = table.get(id);
    if (!batch || batch.active?.tag !== active.tag) return;
    const { active: _, ...rest } = batch;
    table.replace(batch, { ...rest, ...(after.active && { active: after.active }) });
  });
}
