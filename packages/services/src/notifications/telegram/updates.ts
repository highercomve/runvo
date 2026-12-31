import type { RunLine } from "@runvo/api";
import {
  type Caller,
  failureText,
  type PipelineId,
  type RequestId,
  type RunState,
} from "@runvo/core";
import type { Ports, Row, TelegramAction } from "@runvo/ports";
import type { Services, Visitor } from "../../interfaces";
import type { PushTask } from "../index";
import { privateRun, telegramItemAsk, telegramLink, visibleTelegramText } from "./messages";
import { activeBot, requeueMessage, saveMessage } from "./poll";
import { botOf, MINUTE } from "./settings";

type Update = Row<"telegram_updates">;
type Reply = Pick<Row<"telegram_messages">, "text" | "buttons">;
const HELP = "Use /runs, /run <name>, /stop, /help, or reply to a Runvo question.";
const OLD = "This button is old. Open Runvo to see what's current.";
const ANSWERED = "This was already answered.";
const DONE = "Done.";
const activeStates: RunState[] = ["running", "waiting", "queued"];
const PAGE = 8;
const ENDED = 3;
const clean = (text: string) => visibleTelegramText(text).slice(0, 120);

function visitor(ports: Ports, update: Update): Visitor | undefined {
  const bot = activeBot(ports);
  if (bot?.generation !== update.generation || !bot.account) return;
  const caller: Caller = { actor: { user: bot.account.user }, entry: "telegram" };
  return { caller, listener: "local", address: "telegram" };
}

async function listRuns(services: Services, who: Visitor, states: RunState[], count: number) {
  const result = await Promise.all(
    states.map(async (state) => {
      const items: RunLine[] = [];
      let next: string | undefined;
      do {
        const page = await services.door.handle(who, "run.list", { state, next });
        if (!page.ok) break;
        items.push(...page.value.items);
        next = page.value.next;
      } while (next && items.length < count);
      return items;
    }),
  );
  return result
    .flat()
    .sort((a, b) => (b.end ?? b.begin) - (a.end ?? a.begin) || b.id.localeCompare(a.id));
}

/** What a run is called, and the last words of the step that failed. */
function describeRun(ports: Ports, row: RunLine) {
  const hidden = ports.store.read((tx) => {
    const run = tx.table("runs").get(row.id);
    return !run || privateRun(tx, run);
  });
  if (hidden) return "Run";
  const issue =
    row.ending === "couldnt_check"
      ? row.progress.find((step) => step.couldntCheck && !step.continuedAnyway)
      : undefined;
  const label = [row.name, row.title].flatMap((text) => (text ? [clean(text)] : [])).join(" · ");
  const step =
    row.state === "failed"
      ? row.progress.find(
          ({ state, words, continuedAnyway }) => state === "failed" && words && !continuedAnyway,
        )
      : undefined;
  if (issue?.reason) return `${label}\n${visibleTelegramText(`${issue.name}: ${issue.reason}`)}`;
  return step ? `${label}\n${visibleTelegramText(`${step.name}: ${failureText(step)}`)}` : label;
}

async function command(
  ports: Ports,
  services: Services,
  who: Visitor,
  text: string,
): Promise<Reply> {
  const [first = "", ...args] = text.trim().split(/\s+/);
  const name = first.split("@")[0]?.toLowerCase();
  if (name === "/runs" || name === "/stop") {
    const page = Number(args[0] ?? "1");
    if (
      args.length > 1 ||
      (args[0] && !/^[1-9]\d*$/.test(args[0])) ||
      !Number.isSafeInteger(page * PAGE)
    )
      return { text: HELP };
    const end = page * PAGE;
    const live = await listRuns(services, who, activeStates, end + 1);
    const running = live.slice(end - PAGE, end);
    const more = live.length > end ? [`More runs: ${name} ${page + 1}`] : [];
    if (name === "/runs") {
      const last =
        page === 1
          ? (
              await listRuns(
                services,
                who,
                ["succeeded", "failed", "stopped", "interrupted"],
                ENDED,
              )
            ).slice(0, ENDED)
          : [];
      const line = (row: RunLine) => {
        const link = telegramLink(ports, `/runs/${row.id}`);
        const state =
          row.state === "interrupted" || row.progress.some((step) => step.state === "lost")
            ? "unclear"
            : row.ending === "couldnt_check"
              ? "couldn’t check"
              : row.state;
        return `${state} · ${describeRun(ports, row)}${link ? `\n${link}` : ""}`;
      };
      return {
        text: [
          ...(running.length ? running.map(line) : ["No running or waiting runs on this page."]),
          ...more,
          ...(last.length ? ["Last ended", ...last.map(line)] : []),
        ].join("\n"),
      };
    }
    const options = (
      await Promise.all(
        running.map(async ({ id }, index) => {
          const run = await services.door.handle(who, "run.get", { id });
          if (!run.ok || !activeStates.includes(run.value.state)) return [];
          const link = telegramLink(ports, `/runs/${id}`);
          return [
            {
              text: `${index + 1}. ${describeRun(ports, run.value)}${link ? `\n${link}` : ""}`,
              button: {
                label: running.length === 1 ? "Stop run" : `Stop run ${index + 1}`,
                action: { kind: "stop" as const, run: id, basis: run.value.basis },
              },
            },
          ];
        }),
      )
    ).flat();
    return {
      text: [
        options.length ? "Confirm which run to stop." : "No runs to stop.",
        ...options.map((item) => item.text),
        ...more,
      ].join("\n"),
      buttons: options.length ? options.map((item) => item.button) : undefined,
    };
  }
  if (name === "/run" && args.length) {
    const wanted = args.join(" ").toLowerCase();
    const found: { id: PipelineId; version: number; name: string }[] = [];
    let next: string | undefined;
    do {
      const page = await services.door.handle(who, "pipeline.list", { next });
      if (!page.ok) break;
      found.push(...page.value.items.filter((pipeline) => pipeline.name.toLowerCase() === wanted));
      next = page.value.next;
    } while (next && found.length < 2);
    const pipeline = found[0];
    if (!pipeline || found.length !== 1)
      return {
        text: pipeline
          ? "Several pipelines have that name. Start the one you want in the app."
          : "There is no pipeline with that name.",
      };
    const compiled = services.pipelines.compiled(pipeline.id, pipeline.version);
    if (
      !compiled.ok ||
      Object.values(compiled.value.compiled.pipeline.inputs ?? {}).some(
        (rule) => rule.required && rule.default === undefined,
      )
    )
      return { text: "This pipeline needs inputs. Start it in the app." };
    return {
      text: `Start ${clean(pipeline.name)}?`,
      buttons: [
        {
          label: "Start run",
          action: { kind: "start", pipeline: pipeline.id, version: pipeline.version },
        },
      ],
    };
  }
  return { text: HELP };
}

function recoverCopy(ports: Ports, source: Row<"telegram_messages">, remote: number) {
  if (!source.question || source.remote === remote || source.copies?.includes(remote)) return;
  const { store, clock } = ports;
  store.change((tx) => {
    const table = tx.table("telegram_messages");
    const row = table.get(source.id);
    const bot = botOf(tx);
    if (
      !row ||
      !bot?.account ||
      (bot.deliveryGeneration ?? bot.generation) !== (row.deliveryGeneration ?? row.generation) ||
      row.remote === remote ||
      row.copies?.includes(remote)
    )
      return;
    table.replace(row, { ...row, copies: [...(row.copies ?? []), remote], shown: undefined });
    const closed = row.items?.some((item) => {
      const ask = telegramItemAsk(tx, item);
      return ask
        ? ask.state !== "open" ||
            !!ask.ignored ||
            ("basis" in item && ask.basis !== item.basis) ||
            (ask.until !== undefined && ask.until <= clock.now())
        : "ask" in item;
    });
    if (closed) requeueMessage(tx, row.id, clock.now());
  });
}

async function answer(
  ports: Ports,
  services: Services,
  who: Visitor,
  update: Update,
  action: TelegramAction,
): Promise<string> {
  const { door } = services;
  if (action.kind === "start") {
    const result = await door.handle(
      who,
      "start.now",
      { pipeline: action.pipeline, version: action.version, inputs: {} },
      update.id,
    );
    if (result.ok) return DONE;
    return result.problems[0]?.code === "changed_meanwhile"
      ? OLD
      : "Couldn't start that pipeline. Open Runvo to see why.";
  }
  if (action.kind === "stop") {
    const result = await door.handle(
      who,
      "run.press",
      { id: action.run, button: "stop_run", basis: action.basis },
      update.id,
    );
    return result.ok ? DONE : OLD;
  }
  const ask = ports.store.read((tx) => tx.table("asks").get(action.ask));
  if (!ask || ask.basis !== action.basis) return OLD;
  if (ask.state === "answered") return ANSWERED;
  if (
    ask.ignored ||
    ask.state !== "open" ||
    (ask.until !== undefined && ask.until <= ports.clock.now())
  )
    return OLD;
  const args = { id: ask.id, basis: action.basis };
  const request = update.id;
  const result = await (() => {
    if (ask.kind === "question") {
      const text = update.callback
        ? ask.choices?.[action.choice ?? -1]
        : !ask.choices?.length && update.text?.trim();
      if (text) return door.handle(who, "inbox.answer", { id: ask.id, text }, request);
    }
    if (update.callback && action.yes !== undefined) {
      if (ask.kind === "approval")
        return door.handle(who, "inbox.approve", { ...args, approve: action.yes }, request);
      if (ask.kind === "permission")
        return door.handle(who, "inbox.permit", { ...args, allow: action.yes }, request);
      if (ask.kind === "work_limit")
        return door.handle(who, "inbox.allow_more_work", { id: ask.id, goOn: action.yes }, request);
      if (ask.kind === "finish") return door.handle(who, "inbox.finish", { id: ask.id }, request);
    }
  })();
  if (result?.ok) return DONE;
  return result?.problems.some((problem) => problem.text === ANSWERED)
    ? ANSWERED
    : update.callback
      ? OLD
      : HELP;
}

export async function handleTelegramUpdate(
  ports: Ports,
  services: Services,
  id: RequestId,
  task: PushTask,
) {
  const { store, clock } = ports;
  const update = store.read((tx) => tx.table("telegram_updates").get(id));
  if (!update) return task.done();
  const who = visitor(ports, update);
  if (!who) return task.done((tx) => tx.table("telegram_updates").remove(id));
  if (services.system.locked()) return task.again(MINUTE);
  const callback = update.callback;
  let reply: Reply = { text: HELP };
  if (update.decision) {
    reply = { text: DONE };
  } else if (callback) {
    const [message = "", key = ""] = callback.data.split(":");
    const source = store.read((tx) => tx.table("telegram_messages").get(message));
    const action = /^\d{1,3}$/.test(key) && source?.actions?.[key];
    if (source && action) recoverCopy(ports, source, callback.message);
    if (!source || source.generation !== update.generation || source.consumed) {
      reply = { text: OLD };
    } else {
      if (action && action.kind !== "ask") {
        store.change((tx) => {
          const current = tx.table("telegram_updates").get(id);
          if (current)
            tx.table("telegram_updates").replace(current, { ...current, confirmation: source.id });
        });
      }
      const current = action && (action.kind === "ask" || source.at + 10 * MINUTE > clock.now());
      reply = {
        text: action && current ? await answer(ports, services, who, update, action) : OLD,
      };
    }
  } else if (update.replyTo !== undefined && update.text) {
    const [message = "", ref] = update.replyRef?.split("/") ?? [];
    const match = store.read((tx) => {
      const table = tx.table("telegram_messages");
      const source = ref ? table.get(message) : undefined;
      if (source && source.replyRef === ref) return source;
      return table.find({ generation: update.generation, remote: update.replyTo }, { limit: 1 })[0];
    });
    if (match) recoverCopy(ports, match, update.replyTo);
    const numbered = /^(\d+):\s*([\s\S]+)$/.exec(update.text);
    const target = match?.replies?.find(
      ({ number }) => number === undefined || String(number) === numbered?.[1],
    );
    if (match && match.generation !== update.generation) {
      reply = { text: "This question is old. Open Runvo to see what's current." };
    } else if (target) {
      const text = target.number === undefined ? update.text : numbered?.[2];
      reply = {
        text: await answer(ports, services, who, { ...update, text }, { kind: "ask", ...target }),
      };
    } else if (match?.replies?.length) {
      reply = { text: "Put the question number and a colon before your reply." };
    }
  } else if (update.text?.startsWith("/")) {
    reply = await command(ports, services, who, update.text);
  }

  task.done((tx) => {
    const table = tx.table("telegram_updates");
    const current = table.get(id);
    if (current)
      table.replace(current, {
        ...current,
        text: undefined,
        replyTo: undefined,
        replyRef: undefined,
        callback: undefined,
      });
    const bot = botOf(tx);
    if (bot?.on && bot.generation === update.generation && !tx.table("telegram_messages").get(id)) {
      saveMessage(tx, {
        id,
        at: clock.now(),
        generation: update.generation,
        ...reply,
        ...(callback && { callback: callback.id }),
      });
    }
  });
}
