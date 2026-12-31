import type { AskId, RunTriggerEnding } from "@runvo/core";
import {
  failureText,
  id as makeId,
  reached,
  SECRET_CHAT_NOTICE,
  SECRET_INBOX_NOTICE,
} from "@runvo/core";
import type {
  Clock,
  Ports,
  ReadTx,
  Row,
  TelegramAction,
  TelegramButton,
  TelegramItem,
  TelegramResult,
  Tx,
} from "@runvo/ports";
import { explainerMask, maskRunText } from "../../connections";
import { causeOf, runStopText } from "../../runs/ending";
import { titleOf } from "../../runs/view";
import type { PushTask } from "../index";
import { projectNotices, wantsEnding } from "../project";
import { activeBot, requeueMessage, saveMessage, telegramPause } from "./poll";
import { botOf, DAY, MINUTE, openBot, standby, wake } from "./settings";

const COLLECT = 3_000;
const BATCH = 8;
const TEXT_LIMIT = 4096;
type Message = Row<"telegram_messages">;
type Run = Row<"runs">;
type Ask = Row<"asks">;
type Section = {
  text: string;
  actions?: { label: string; action: TelegramAction }[];
  reply?: { ask: AskId; basis: string };
};

function legacyUnclearAsk(
  tx: ReadTx,
  run: NonNullable<Ask["run"]>,
  step: NonNullable<Ask["step"]>,
) {
  // Old notices name only the step. Its newest entry is the one that still counts.
  return tx.table("asks").find({ run, step, kind: "unclear" }, { limit: 1 })[0];
}

export function telegramItemAsk(tx: ReadTx, item: TelegramItem) {
  if ("ask" in item) return tx.table("asks").get(item.ask);
  if ("run" in item && item.state === "unclear" && item.step)
    return legacyUnclearAsk(tx, item.run, item.step);
}

/** The step that a message is about, as one word. */
function stepOf(tx: ReadTx, item: TelegramItem) {
  if ("secretRequest" in item) return;
  const { run, step } = "ask" in item ? (tx.table("asks").get(item.ask) ?? {}) : item;
  return run && step && `${run}/${step}`;
}

/** Until when nothing new may be sent about these steps: a step gets at most one message a minute. */
function quietUntil(tx: ReadTx, generation: string, items: TelegramItem[], except?: string) {
  const about = new Set(items.map((item) => stepOf(tx, item)).filter(Boolean));
  const sent = tx.table("telegram_messages").find({ generation }, { limit: 100 });
  return Math.max(
    0,
    ...sent.flatMap(({ id, sentAt, items }) =>
      id !== except && sentAt && items?.some((item) => about.has(stepOf(tx, item)))
        ? [sentAt + MINUTE]
        : [],
    ),
  );
}

/** What comes within a few seconds is one message, and what comes while its step must be quiet joins the next. */
function queue(tx: Tx, clock: Clock, bot: Row<"telegram_bot">, item: TelegramItem) {
  const table = tx.table("telegram_messages");
  const now = clock.now();
  const recent = table.find({ generation: bot.generation }, { limit: 100 });
  if (
    recent.some(
      ({ pending, items }) => pending && items?.some((other) => Bun.deepEquals(other, item)),
    )
  )
    return;
  const quiet = quietUntil(tx, bot.generation, [item]);
  const open =
    "secretRequest" in item
      ? undefined
      : recent.find(
          ({ pending, items, sendAt }) =>
            pending &&
            items &&
            !items.some((one) => "secretRequest" in one) &&
            items.length < BATCH &&
            sendAt &&
            now < sendAt &&
            sendAt >= quiet,
        );
  if (open?.items) {
    table.replace(open, {
      ...open,
      items: [...open.items, item],
      ...("ask" in item && { question: true }),
    });
    indexQuestion(tx, item, open.id);
    return;
  }
  const id = clock.newId();
  const sendAt = Math.max(now + COLLECT, quiet);
  saveMessage(
    tx,
    {
      id,
      at: now,
      sendAt,
      generation: bot.generation,
      deliveryGeneration: bot.deliveryGeneration,
      pending: true,
      items: [item],
      ...("ask" in item && { question: true }),
    },
    sendAt,
  );
  indexQuestion(tx, item, id);
}

function indexQuestion(tx: Tx, item: TelegramItem, message: string) {
  if (!("ask" in item)) return;
  const id = `${item.ask}/${message}`;
  const table = tx.table("telegram_questions");
  if (!table.get(id)) table.add({ id, ask: item.ask, message });
}

function removeMessage(tx: Tx, row: Message) {
  tx.table("telegram_messages").remove(row.id);
  for (const item of row.items ?? [])
    if ("ask" in item) tx.table("telegram_questions").remove(`${item.ask}/${row.id}`);
}

function sameDelivery(bot: Row<"telegram_bot">, row: Message) {
  return (bot.deliveryGeneration ?? bot.generation) === (row.deliveryGeneration ?? row.generation);
}

function target(tx: ReadTx, run: Run) {
  const bot = botOf(tx);
  const chosen = projectNotices(tx, run.project, "telegram");
  return bot?.on &&
    bot.account &&
    !standby(tx) &&
    (chosen ? chosen.length > 0 : bot.projects === "all" || bot.projects.includes(run.project))
    ? bot
    : undefined;
}

export function telegramEnding(
  tx: Tx,
  clock: Clock,
  run: Run,
  state: RunTriggerEnding,
  before?: Run,
) {
  const bot = target(tx, run);
  const chosen = projectNotices(tx, run.project, "telegram");
  if (
    !bot ||
    !(chosen ? wantsEnding(chosen, state) : state !== "stopped" && wantsEnding(bot.notices, state))
  )
    return;
  const attempt = causeOf(run, state, before);
  const details = {
    reason: state === "stopped" ? (runStopText(tx, run) ?? attempt?.reason) : attempt?.reason,
    ...(attempt?.words && { words: attempt.words }),
    ...(attempt?.agent && { agent: true as const }),
  };
  if (state === "unclear" && attempt && !run.facts.restartsExpired) {
    // The Inbox uses the attempt ID for this entry and saves it in the same transaction.
    queue(tx, clock, bot, { ask: makeId<"ask">().parse(attempt.id), unclear: details });
  } else queue(tx, clock, bot, { run: run.id, state, step: attempt?.step, ...details });
}

export function telegramAsk(tx: Tx, clock: Clock, ask: Ask, run: Run) {
  if (ask.kind === "unclear") return;
  const bot = target(tx, run);
  const step = run.facts.compiled.steps.find(({ step }) => step.id === ask.step)?.step;
  const explicit =
    step?.type === "agent" || step?.type === "approval" ? step.interaction?.notify : undefined;
  if (
    bot?.account &&
    ask.mayAnswer.includes(bot.account.user) &&
    (explicit
      ? explicit.includes("telegram")
      : (projectNotices(tx, run.project, "telegram") ?? bot.notices).includes("waiting"))
  )
    queue(tx, clock, bot, { ask: ask.id, basis: ask.basis });
}

export function telegramSecret(tx: Tx, clock: Clock, card: Row<"chat_secrets">) {
  const bot = botOf(tx);
  const project =
    card.request.destination.mode === "save" ? card.request.destination.project : undefined;
  if (
    bot?.on &&
    bot.account &&
    bot.notices.includes("waiting") &&
    (bot.projects === "all" || (project && bot.projects.includes(project)))
  )
    queue(tx, clock, bot, { secretRequest: card.id });
}

export function telegramClosed(tx: Tx, clock: Clock, ask: AskId) {
  if (standby(tx)) return;
  for (const { message } of tx.table("telegram_questions").find({ ask })) {
    const row = tx.table("telegram_messages").get(message);
    if (row && !row.pending) requeueMessage(tx, row.id, clock.now());
  }
  const entry = tx.table("asks").get(ask);
  if (
    entry?.kind !== "unclear" ||
    !entry.run ||
    !entry.step ||
    legacyUnclearAsk(tx, entry.run, entry.step)?.id !== ask
  )
    return;
  for (const row of tx.table("telegram_messages").find()) {
    if (row.pending || !(row.question || row.remote !== undefined || row.copies?.length)) continue;
    if (
      row.items?.some(
        (item) =>
          "run" in item &&
          item.state === "unclear" &&
          item.run === entry.run &&
          item.step === entry.step,
      )
    ) {
      requeueMessage(tx, row.id, clock.now());
    }
  }
}

export function visibleTelegramText(text: string, multiline = false) {
  return text.replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, (char) => {
    if (char === " " || (char === "\n" && multiline)) return char;
    return `[U+${char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}]`;
  });
}

const shorten = (text: string, size: number) =>
  text.length <= size
    ? text
    : `${Array.from(text.slice(0, size - 2))
        .join("")
        .replace(/[\uD800-\uDBFF]$/u, "")}…`;

export function telegramLink(ports: Ports, path: string) {
  try {
    const base = ports.telegram?.address;
    if (!base) return "";
    const url = new URL(base);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hostname === "localhost" ||
      url.hostname.startsWith("127.") ||
      url.hostname === "[::1]"
    )
      return "";
    return new URL(path, url.origin).href;
  } catch {
    return "";
  }
}

/** Its texts may come from somebody else, so they stay in the app. */
export function privateRun(tx: ReadTx, run: Run) {
  const start = tx.table("start_requests").get(run.startKey);
  return (
    run.trust !== "trusted" ||
    start?.origin.starter === "stranger" ||
    start?.origin.text.some(({ by }) => by !== "trusted")
  );
}

function section(
  tx: ReadTx,
  ports: Ports,
  item: TelegramItem,
  tokenMask: (text: string) => string,
  room: number,
  editing: boolean,
): Section | undefined {
  if ("secretRequest" in item) {
    const card = tx.table("chat_secrets").get(item.secretRequest);
    if (card?.state !== "open" || card.at + DAY <= ports.clock.now()) return;
    const link = telegramLink(
      ports,
      card.conversation ? "/chat?conversation=" + card.conversation : "/inbox",
    );
    return {
      text: [
        `${card.conversation ? SECRET_CHAT_NOTICE : SECRET_INBOX_NOTICE} Open Runvo to give it. Telegram, Slack and email cannot receive secret answers.`,
        link,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }
  const ask = telegramItemAsk(tx, item);
  if (ask?.ignored && !editing) return;
  const runId = "run" in item ? item.run : ask?.run;
  const run = runId && tx.table("runs").get(runId);
  if (!run) return;
  const state = "state" in item ? item.state : "unclear" in item ? "unclear" : "waiting";
  const closed =
    ask &&
    (ask.ignored ||
      ask.state !== "open" ||
      (ask.until !== undefined && ask.until <= ports.clock.now()) ||
      ("basis" in item && ask.basis !== item.basis));
  const label = closed
    ? ask.state === "answered"
      ? "This was already answered."
      : "This request is closed."
    : {
        waiting: "Waiting for you",
        failed: "Run failed",
        couldnt_check: "Run couldn’t check",
        unclear: "Run stopped as unclear",
        succeeded: "Run succeeded",
        stopped: "Run stopped",
      }[state];
  const link = telegramLink(
    ports,
    "ask" in item && ask && !closed ? `/inbox?ask=${ask.id}` : `/runs/${run.id}`,
  );
  const opened = link ? `\n${link}` : "";
  if (privateRun(tx, run)) return { text: label + opened };
  const maskRun = maskRunText(tx, ports.vault, run.id);
  const maskKnown = explainerMask(tx, ports.vault);
  const safe = (text: string) => tokenMask(maskKnown(maskRun(tokenMask(text))));
  const brief = (text: string, size: number) => shorten(visibleTelegramText(safe(text)), size);
  const project = tx.table("projects").get(run.project)?.name ?? "Project";
  const title = titleOf(run.facts, safe);
  const step =
    "run" in item
      ? item.step
      : (ask?.step ?? run.facts.attempts.find(({ id }) => id === ask?.attempt)?.step);
  const where = [
    brief(project, 70),
    brief(run.facts.compiled.pipeline.name, 70),
    title && brief(title, 90),
    step && brief(step, 70),
  ]
    .filter(Boolean)
    .join(" · ");
  const header = `${where}\n${label}`;
  if (closed || !ask || state === "unclear") {
    const details = closed
      ? undefined
      : "run" in item
        ? item
        : "unclear" in item
          ? item.unclear
          : undefined;
    const why = details && failureText(details);
    const reason =
      why && details
        ? `\n${details.agent ? "Agent: " : ""}${brief(why, state === "stopped" ? 400 : details.words ? 220 : 200)}`
        : "";
    return { text: header + reason + opened };
  }

  const make = (label: string, yes?: boolean, choice?: number) => ({
    label,
    action: { kind: "ask" as const, ask: ask.id, basis: ask.basis, yes, choice },
  });
  if (["approval", "permission", "work_limit", "finish"].includes(ask.kind)) {
    if (!ask.parts) return { text: `Open in the app${opened}` };
    const facts = ask.parts.facts.map(({ name, value }) => `${name}: ${value}`);
    if (ask.kind === "approval") {
      if (!ask.parts.facts.some(({ name }) => name === "Commit")) facts.push("Commit: None");
      if (!ask.parts.facts.some(({ name }) => name === "Next")) facts.push("Next: None");
      facts.push(
        `Expires: ${ask.until === undefined ? "No expiry" : new Date(ask.until).toISOString()}`,
      );
    }
    const full = [
      ask.parts.message,
      ...ask.parts.results.map(({ name, value }) => `${name}\n${value}`),
      ...facts,
    ].join("\n");
    const detail = visibleTelegramText(safe(full), true);
    const asked = run.facts.compiled.steps.find(({ step }) => step.id === ask.step)?.step;
    // The owner must be able to tell the pipeline's own words from those of an agent.
    const quotes = asked?.type === "approval" && /\$\{\{\s*steps\./.test(asked.message);
    const source =
      ask.kind !== "approval"
        ? "Agent"
        : quotes
          ? "Approval, with text that earlier steps wrote"
          : "Approval";
    const text = `${header}\n${source}: ${detail}${opened}`;
    if (text.length > room || detail !== visibleTelegramText(full, true))
      return { text: `Open in the app${opened}` };
    const actions =
      ask.kind === "approval"
        ? [make("Approve", true), make("Reject", false)]
        : ask.kind === "permission"
          ? [make("Allow", true), make("Deny", false)]
          : ask.kind === "finish"
            ? [make("Finish", true)]
            : ask.choices
              ? []
              : [make("Allow more work", true), make("Stop", false)];
    return { text, actions };
  }
  let text = `${header}\n${ask.kind === "question" ? "Agent: " : ""}${brief(ask.text, Math.min(260, Math.max(40, room - header.length - opened.length - 50)))}${opened}`;
  if (ask.kind !== "question") return { text };
  if (!ask.choices?.length) return { text, reply: { ask: ask.id, basis: ask.basis } };
  const { choices } = ask;
  if (choices.length > 10 || choices.some((choice) => visibleTelegramText(safe(choice)) !== choice))
    return { text: `Open in the app${opened}` };
  if (choices.every((choice) => choice.length <= 60))
    return { text, actions: choices.map((choice, index) => make(choice, undefined, index)) };
  // A button cuts long words, so the message has them whole.
  const list = choices.map((choice, index) => `${index + 1}) ${choice}`);
  text = [text, ...list].join("\n");
  return text.length > room
    ? { text: `Open in the app${opened}` }
    : {
        text,
        actions: choices.map((choice, index) => make(`${index + 1}) ${choice}`, undefined, index)),
      };
}

function compose(
  tx: ReadTx,
  ports: Ports,
  row: Message,
  token: string,
  replyRef: string,
  editing: boolean,
) {
  const tokenMask = ports.vault?.mask([token]);
  const hideToken = (text: string) => {
    const hidden = text.replaceAll(token, "***");
    return tokenMask?.text(hidden) ?? hidden;
  };
  const mask = explainerMask(tx, ports.vault);
  const sections = row.items
    ? sectionsOf(row.items)
    : [{ text: row.text ?? "", actions: row.consumed ? [] : row.buttons }];
  function sectionsOf(items: TelegramItem[]) {
    const full = items.map((item) => section(tx, ports, item, hideToken, TEXT_LIMIT, editing));
    if (
      full.reduce((size, part) => size + (part?.text.length ?? 0) + (part?.reply ? 64 : 2), 0) <=
      TEXT_LIMIT
    )
      return full;
    const room = Math.floor((TEXT_LIMIT - 64) / items.length);
    return items.map((item) => section(tx, ports, item, hideToken, room, editing));
  }
  const actions: Record<string, TelegramAction> = {};
  const buttons: TelegramButton[] = [];
  const replies: NonNullable<Message["replies"]> = [];
  for (const [index, part] of sections.entries()) {
    if (part?.reply)
      replies.push({ ...part.reply, number: sections.length > 1 ? index + 1 : undefined });
    for (const [choice, button] of (part?.actions ?? []).entries()) {
      const key = String(index * 16 + choice);
      actions[key] = button.action;
      const label = shorten(visibleTelegramText(mask(hideToken(button.label))), 60);
      buttons.push({
        id: `${row.id}:${key}`,
        label: sections.length > 1 ? `${index + 1}. ${label}` : label,
      });
    }
  }
  // Buttoned sections must fit whole. If the combined message doesn't, use only app links.
  const lines = sections.flatMap((part, index) => {
    if (!part) return [];
    const heading = sections.length > 1 ? `${index + 1}. ${part.text}` : part.text;
    if (!part.reply) return [heading];
    const instruction =
      sections.length > 1
        ? `Reply with ${index + 1}: followed by your answer.`
        : "Reply to this message to answer.";
    return [`${heading}\n${instruction}`];
  });
  if (replies.length) lines.push(`Reply reference: ${row.id}/${replyRef}`);
  const text = hideToken(mask(lines.join("\n\n")));
  if (text.length > TEXT_LIMIT) {
    const links = [
      ...new Set(
        text
          .split("\n")
          .filter(
            (line) =>
              line.startsWith(`${telegramLink(ports, "/")}runs/`) ||
              line.startsWith(`${telegramLink(ports, "/")}inbox?`),
          ),
      ),
    ];
    return {
      text: shorten(["Open in the app", ...links].join("\n"), TEXT_LIMIT),
      actions: {},
      buttons: [],
      replies: [],
    };
  }
  return { text, actions, buttons, replies };
}

function retire(tx: Tx, row: Message, now: number) {
  const open = row.items?.some((item) => {
    const ask = telegramItemAsk(tx, item);
    return (
      ask?.state === "open" &&
      !ask.ignored &&
      (!("basis" in item) || ask.basis === item.basis) &&
      (ask.until === undefined || ask.until > now)
    );
  });
  if (!open)
    tx.jobs.add({
      key: `telegram:expire:${row.id}`,
      notBefore: now + DAY,
      job: { do: "telegram_message", message: row.id, expire: true },
    });
}

export async function sendTelegram(
  ports: Ports,
  id: string,
  task: PushTask,
  locked: () => boolean,
  expire?: true,
) {
  const { store, clock } = ports;
  const found = store.read((tx) => tx.table("telegram_messages").get(id));
  if (!found) return task.done();
  let row = found;
  const remove = () => task.done((tx) => removeMessage(tx, row));
  const saved = store.read(botOf);
  const edits = row.remote !== undefined || Boolean(row.copies?.length);
  if (
    !saved?.account ||
    (saved.generation !== row.generation && (!row.question || !sameDelivery(saved, row)))
  )
    return remove();
  if (expire && row.retryFrom === undefined) return remove();
  if (expire) return task.again(MINUTE);
  const current = activeBot(ports);
  const defer = () =>
    task.done((tx) => {
      const table = tx.table("telegram_messages");
      const latest = table.get(id);
      if (latest)
        table.replace(latest, {
          ...latest,
          deferred: true,
          deliveryGeneration: saved.deliveryGeneration ?? saved.generation,
        });
    });
  const mayHaveSentQuestion =
    row.question &&
    !row.pending &&
    (edits || row.replyRef || Object.keys(row.actions ?? {}).length);
  if (!saved.on) return mayHaveSentQuestion ? defer() : remove();
  if (!current || locked()) return task.again(MINUTE);
  // A switch invalidates actions and unsent notifications. A known copy can still be closed.
  if (current.generation !== row.generation && !edits) {
    return task.done((tx) => {
      const table = tx.table("telegram_messages");
      const latest = table.get(id);
      if (latest) table.replace(latest, { ...latest, deferred: undefined, retryFrom: undefined });
      retire(tx, row, clock.now());
    });
  }
  const now = clock.now();
  const unsent = !edits && row.shown === undefined && row.items?.length ? row.items : undefined;
  if (unsent) {
    // Settled or ignored before it was sent, also while Telegram couldn't be reached.
    const linked = store.read((tx) =>
      unsent.map((item) => ({ item, ask: telegramItemAsk(tx, item) })),
    );
    const over = ({ item, ask }: (typeof linked)[number]) =>
      ask ? ask.state !== "open" || !!ask.ignored : "ask" in item;
    if (linked.every(over)) return remove();
    // Once sending was tried, preserve the button numbers that may already be in chat.
    const kept = row.pending ? linked.filter((item) => !over(item)) : linked;
    const items = kept.map(({ item, ask }): TelegramItem => {
      if (!ask || !("run" in item) || item.state !== "unclear") return item;
      const { reason, words, agent } = item;
      return { ask: ask.id, unclear: { reason, words, agent } };
    });
    if (items.length !== unsent.length || items.some((item, index) => item !== unsent[index])) {
      const fresh = { ...row, items, question: items.some((item) => "ask" in item) || undefined };
      store.change((tx) => {
        tx.table("telegram_messages").replace(row, fresh);
        for (const item of unsent)
          if ("ask" in item && !items.includes(item))
            tx.table("telegram_questions").remove(`${item.ask}/${row.id}`);
        for (const item of items) if (!unsent.includes(item)) indexQuestion(tx, item, row.id);
      });
      row = fresh;
    }
  }
  const retryFrom = row.retryFrom ?? (edits ? now : row.at);
  const failed = () =>
    task.done((tx) => {
      const bot = botOf(tx);
      if (!bot || bot.generation !== current.generation) return;
      tx.table("telegram_bot").replace(bot, {
        ...bot,
        delivery:
          "A Telegram message couldn't be delivered. Check Telegram and the server's internet connection.",
      });
      if (row.question && (edits || row.replyRef || row.actions)) {
        const table = tx.table("telegram_messages");
        const latest = table.get(id);
        if (latest) table.replace(latest, { ...latest, retryFrom: undefined, failures: undefined });
        retire(tx, row, clock.now());
      } else removeMessage(tx, row);
      wake(tx, clock.now());
    });
  if (now >= retryFrom + DAY) return failed();
  const controller = new AbortController();
  const stop = store.saved(() => {
    if (activeBot(ports)?.generation !== current.generation || locked()) controller.abort();
  });
  try {
    const bot = openBot(ports, current, controller.signal);
    if (!bot) return task.again(telegramPause(row.failures ?? 0));
    const replyRef = row.replyRef ?? clock.secret().slice(0, 16);
    const { text, actions, buttons, replies } = store.read((tx) =>
      compose(tx, ports, row, bot.token, replyRef, edits),
    );
    const shownButtons = Object.keys(actions).map(Number);
    if (!text) return remove();
    if (row.shown === text && Bun.deepEquals(row.shownButtons, shownButtons))
      return task.done((tx) => retire(tx, row, clock.now()));
    const pending = {
      ...row,
      pending: undefined,
      deferred: undefined,
      actions: { ...row.actions, ...actions },
      replyRef: row.replyRef ?? (replies.length ? replyRef : undefined),
      replies: row.replies?.length
        ? [
            ...row.replies,
            ...replies.filter((target) => !row.replies?.some((other) => other.ask === target.ask)),
          ]
        : replies,
    };
    // Claimed in the same transaction: another message about this step may be on its way at this moment.
    const quiet = store.change((tx) => {
      const until = unsent ? quietUntil(tx, row.generation, unsent, id) : 0;
      if (until <= clock.now())
        tx.table("telegram_messages").replace(row, {
          ...pending,
          retryFrom,
          ...(unsent && { sentAt: clock.now() }),
        });
      return until;
    });
    if (quiet > clock.now()) return task.again(quiet - clock.now());
    reached("server.telegram_before_send");
    if (
      controller.signal.aborted ||
      locked() ||
      activeBot(ports)?.generation !== current.generation
    )
      return task.again(MINUTE);
    // sendMessage has no idempotency key. A lost response can leave a copy in chat.
    const remotes = new Set([
      ...(row.copies ?? []),
      ...(row.remote === undefined ? [] : [row.remote]),
    ]);
    let reply: TelegramResult<number | true> | undefined;
    if (row.callback) reply = await bot.channel.acknowledge(row.callback, shorten(text, 180));
    else if (!remotes.size)
      reply = await bot.channel.send(saved.account.id, text, buttons, saved.protect !== false);
    else {
      for (const remote of remotes) {
        reply = await bot.channel.update(saved.account.id, remote, text, buttons);
        if (!reply.ok && !reply.unchanged) break;
      }
    }
    if (reply?.ok) reached("server.telegram_sent");
    if (reply?.ok || reply?.unchanged) {
      task.done((tx) => {
        const table = tx.table("telegram_messages");
        const latest = table.get(id);
        if (!latest) return;
        const sentAt = edits ? latest.sentAt : clock.now();
        if (!row.question && !row.buttons && !row.items?.some((item) => "secretRequest" in item)) {
          if (!row.items) return removeMessage(tx, latest);
          // Kept for a minute, so that its step stays quiet.
          table.replace(latest, {
            ...latest,
            retryFrom: undefined,
            failures: undefined,
            shown: text,
            sentAt,
          });
          tx.jobs.add({
            key: `telegram:expire:${id}`,
            notBefore: clock.now() + MINUTE,
            job: { do: "telegram_message", message: id, expire: true },
          });
          return;
        }
        const copiesChanged = !Bun.deepEquals(row.copies, latest.copies);
        table.replace(latest, {
          ...latest,
          retryFrom: undefined,
          failures: undefined,
          shown: copiesChanged ? undefined : text,
          shownButtons,
          sentAt,
          ...(reply.ok && typeof reply.value === "number" && { remote: reply.value }),
        });
        // A close during the HTTP call may have queued an edit already.
        if (copiesChanged) requeueMessage(tx, id, clock.now());
        retire(tx, latest, clock.now());
      });
      return;
    }
    if (controller.signal.aborted) return task.again(MINUTE);
    if (row.callback && reply?.status === 400) {
      return task.again(0, (tx) => {
        const table = tx.table("telegram_messages");
        const latest = table.get(id);
        if (latest) table.replace(latest, { ...latest, callback: undefined });
      });
    }
    const failures = (row.failures ?? 0) + 1;
    return task.again(
      Math.min(
        telegramPause(failures - 1, reply?.retryAfter),
        Math.max(0, retryFrom + DAY - clock.now()),
      ),
      (tx) => {
        const table = tx.table("telegram_messages");
        const latest = table.get(id);
        if (latest) table.replace(latest, { ...latest, failures });
      },
    );
  } finally {
    stop();
  }
}
