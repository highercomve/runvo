import type { ChatCard, ChatRun, Message, OpenConversation, SecretCard } from "@runvo/api";
import { words } from "./words";

type Ask = NonNullable<OpenConversation["asks"]>[number];
type OwnerCard =
  { is: "card"; card: ChatCard; replaced?: true } | { is: "secret"; card: SecretCard };
type Entry = OwnerCard | { is: "run"; run: ChatRun; asks: Ask[] } | { is: "ask"; ask: Ask };
type Turn = {
  message: Message;
  entries: Entry[];
  before: Entry[];
  atCall: Map<string, OwnerCard>;
  hidePrompt: boolean;
  keepText?: boolean;
};

function owningCall(message: Message, entry: OwnerCard, used: Map<string, OwnerCard>) {
  const name =
    entry.is === "secret" ? "request_secret" : entry.card.question ? "ask_owner" : "runvo_change";
  let distance = Infinity;
  let id: string | undefined;
  const pattern = new RegExp(`(?:^|: |__)${name}(?:$|[ :])`);
  for (const part of message.reply ?? []) {
    if (part.is !== "activity") continue;
    const call = part.activity;
    if (
      call.parent ||
      used.has(call.id) ||
      !["mcp_call", "tool_call", "question", "memory"].includes(call.kind)
    )
      continue;
    const question =
      name === "ask_owner" &&
      call.kind === "question" &&
      typeof call.input === "object" &&
      call.input !== null &&
      ("questions" in call.input || ("ToolName" in call.input && call.input.ToolName === name));
    if (!question && !pattern.test(call.title)) continue;
    // Parallel calls can both begin before either card is recorded. Use their order when both fit.
    if (
      entry.card.at !== undefined &&
      call.begin <= entry.card.at &&
      (call.end === undefined || entry.card.at <= call.end)
    )
      return call.id;
    const away = entry.card.at === undefined ? 0 : Math.abs(entry.card.at - call.begin);
    if (away >= distance) continue;
    id = call.id;
    distance = away;
  }
  return id;
}

export function chatTranscript({
  messages,
  cards = [],
  secretCards = [],
  runs = [],
  asks = [],
}: Pick<OpenConversation, "messages" | "cards" | "secretCards" | "runs" | "asks">) {
  const byRun = new Map(runs.map((run) => [run.id, run]));
  const results = new Set(
    cards
      .filter(({ result, run, state }) => result || (run && byRun.has(run) && state === "done"))
      .map(({ id }) => `card/${id}`),
  );
  const turns: Turn[] = messages
    .filter(({ state }) => state !== "waiting")
    .map((message) => ({
      message,
      entries: [],
      before: [],
      atCall: new Map(),
      hidePrompt: message.from === "runvo" && results.has(message.request ?? ""),
    }));
  const byMessage = new Map(turns.map((turn) => [turn.message.id, turn]));
  const startCards = new Map<string, ChatCard>();
  const unplaced: Entry[] = [];

  function add(entry: Entry, message?: string, at?: number) {
    const known = message === undefined ? undefined : byMessage.get(message);
    const turn =
      known ??
      (at === undefined
        ? turns[0]
        : turns.reduce<Turn | undefined>(
            (best, turn) =>
              !best || Math.abs(turn.message.at - at) < Math.abs(best.message.at - at)
                ? turn
                : best,
            undefined,
          ));
    if (!turn) unplaced.push(entry);
    else if (!known && (at === undefined || at < turn.message.at)) {
      turn.before.push(entry);
    } else if (known && (entry.is === "card" || entry.is === "secret")) {
      const call = owningCall(turn.message, entry, turn.atCall);
      if (call) turn.atCall.set(call, entry);
      else {
        turn.keepText = true;
        if (entry.is === "secret" || !entry.replaced) turn.entries.push(entry);
      }
    } else turn.entries.push(entry);
  }

  for (const card of [...cards].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
    if (card.run && byRun.has(card.run) && card.state === "done") {
      if (!startCards.has(card.run)) startCards.set(card.run, card);
      if (card.message && byMessage.has(card.message))
        add({ is: "card", card, replaced: true }, card.message, card.at);
    } else add({ is: "card", card }, card.message, card.at);
  }
  for (const run of runs) {
    const card = startCards.get(run.id);
    add(
      { is: "run", run, asks: asks.filter((ask) => ask.run === run.id) },
      run.message ?? card?.message,
      run.at ?? card?.at,
    );
  }
  for (const card of secretCards) add({ is: "secret", card }, card.message, card.at);
  for (const ask of asks) {
    if (!ask.run || !byRun.has(ask.run)) add({ is: "ask", ask }, ask.message, ask.at);
  }
  const active = runs
    .flatMap((run) => {
      const ask = asks.find((ask) => ask.run === run.id && !ask.closed);
      return ask || run.state === "queued" || run.state === "running" ? [{ run, ask }] : [];
    })
    .sort((a, b) => Number(!!b.ask) - Number(!!a.ask));
  return { turns, unplaced, active };
}

export function chatRunStatus(run: ChatRun, needsAnswer: boolean) {
  const state =
    run.state === "waiting"
      ? needsAnswer
        ? "Waiting for you"
        : run.waitingFor === "usage_reset"
          ? "Waiting for usage to reset"
          : "Waiting"
      : words.state(run.ending === "couldnt_check" ? run.ending : run.state).label;
  const working = run.steps.findIndex(({ state }) =>
    ["starting", "running", "collecting"].includes(state),
  );
  const waiting = run.steps.findIndex(({ state }) => state === "waiting_input");
  const next = run.steps.findIndex(({ state }) => state === "pending" || state === "waiting");
  const step =
    (working >= 0 ? working : waiting >= 0 ? waiting : next >= 0 ? next : run.steps.length - 1) + 1;
  return {
    state,
    progress:
      (run.state === "running" || run.state === "waiting") && step
        ? `step ${step} of ${run.steps.length}`
        : undefined,
  };
}
