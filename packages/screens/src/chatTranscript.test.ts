import { expect, test } from "bun:test";
import type { ChatCard, ChatRun, Message, MessagePart, OpenConversation } from "@runvo/api";
import { id, ownerQuestions } from "@runvo/core";
import { chatRunStatus, chatTranscript } from "./chatTranscript";
import { readMarkdown } from "./markdown";
import { foldRows, timelineRows } from "./timeline";

const key = <Kind extends string>(suffix: number) =>
  id<Kind>().parse(`01900000-0000-7000-8000-${String(suffix).padStart(12, "0")}`);

const turn = (id: string, at: number): Message => ({
  id,
  at,
  from: "person",
  via: "app",
  state: "answered",
  parts: [],
});
const text = (markdown: string): MessagePart => ({ is: "text", markdown });
const call = (id: string, title = id): MessagePart => ({
  is: "activity",
  activity: { id, title, begin: 1, kind: "mcp_call", status: "done" },
});

test("messages, displayed cards, runs and asks stay in transcript order", () => {
  const running: ChatRun = {
    id: key<"run">(1),
    name: "Guide",
    at: 12,
    state: "running",
    steps: [
      { name: "Draft", state: "running" },
      { name: "Publish", state: "pending" },
    ],
  };
  const waiting: ChatRun = {
    ...running,
    name: "Map",
    id: key<"run">(2),
    message: "next",
    state: "waiting",
  };
  const old: ChatCard = {
    id: key<"proposal">(3),
    basis: "start",
    state: "done",
    run: running.id,
    shown: "Start Guide",
  };
  const displayed: ChatCard = {
    id: key<"proposal">(7),
    basis: "change",
    message: "next",
    state: "open",
    shown: "Change the route",
  };
  type Ask = NonNullable<OpenConversation["asks"]>[number];
  const asks: [Ask, Ask, Ask] = [
    {
      id: key<"ask">(4),
      run: waiting.id,
      kind: "approval",
      title: "Publish?",
      text: "",
      basis: "1",
    },
    {
      id: key<"ask">(5),
      run: running.id,
      kind: "question",
      title: "Which?",
      text: "",
      basis: "2",
      closed: true,
    },
    {
      id: key<"ask">(6),
      run: key<"run">(9),
      kind: "permission",
      title: "Allow?",
      text: "",
      basis: "3",
      at: 21,
    },
  ];
  const transcript = chatTranscript({
    messages: [turn("start", 10), turn("next", 20), { ...turn("latest", 50), state: "running" }],
    cards: [old, displayed],
    runs: [running, waiting],
    asks,
  });
  expect(transcript.turns.map(({ message, entries }) => [message.id, ...entries])).toEqual([
    ["start", { is: "run", run: running, asks: [asks[1]] }],
    [
      "next",
      { is: "card", card: displayed },
      { is: "run", run: waiting, asks: [asks[0]] },
      { is: "ask", ask: asks[2] },
    ],
    ["latest"],
  ]);
  expect(transcript.active.map(({ run }) => run.name)).toEqual(["Map", "Guide"]);
  expect(chatRunStatus(running, false)).toEqual({ state: "Running", progress: "step 1 of 2" });
});

test("the explanation stays immediately above its owner card and the saved choice appears once", () => {
  const question = ownerQuestions.parse({
    questions: [
      {
        question: "Which version?",
        choices: [
          { label: "Stable", explanation: "Use stable." },
          { label: "Preview", explanation: "Use preview." },
        ],
      },
    ],
  });
  const result = "You chose: Stable";
  const card: ChatCard = {
    id: key<"proposal">(1),
    basis: "ask",
    message: "first",
    question,
    state: "done",
    result,
  };
  const messages: Message[] = [
    {
      ...turn("first", 1),
      reply: [
        text("A short remark"),
        call("read"),
        text("Here are the versions."),
        call("ask", "runvo: ask_owner"),
        text("I will wait."),
      ],
    },
    {
      ...turn("answer", 2),
      from: "runvo",
      request: `card/${card.id}`,
      parts: [text(result)],
      reply: [text("Using stable.")],
    },
    { ...turn("ordinary", 3), parts: [text(result)] },
  ];
  const [first, answer, ordinary] = chatTranscript({ messages, cards: [card] }).turns;
  expect(first?.entries).toEqual([]);
  const rows = timelineRows(
    first?.message.reply ?? [],
    false,
    (id) => first?.atCall.get(id)?.card.id,
  );
  expect(foldRows(rows, true).rest).toMatchObject([
    { is: "text", markdown: "Here are the versions." },
    { is: "card", id: card.id },
    { is: "text", markdown: "I will wait." },
  ]);
  expect(first?.atCall.get("ask")).toMatchObject({ card: { result } });
  expect(answer).toMatchObject({ hidePrompt: true, message: { reply: [text("Using stable.")] } });
  expect(ordinary?.hidePrompt).toBe(false);
});

test("chat Markdown links only to known app routes and keeps ordinary web links", () => {
  const source =
    "[run](/runs/one?step=print#logs) [other](/unknown) [relative](runs/one) [outside](//example.org) [encoded](/runs/%2fexample.org) [up](/runs/%2e%2e) [js](javascript:alert) [data](data:text/html,test) [web](https://example.org)";
  const { pieces } = readMarkdown(source, {
    webLinksOnly: true,
    appLink: (path) => path.startsWith("/runs/"),
  });
  const block = pieces[0]?.block;
  expect(
    block?.kind === "paragraph" ? block.parts.filter(({ kind }) => kind === "link") : [],
  ).toMatchObject([
    { kind: "link", app: true, href: "/runs/one?step=print#logs" },
    { kind: "link", href: "https://example.org" },
  ]);
});

test("a started run keeps its proposal explanation and hides the agent's duplicate result prompt", () => {
  const run: ChatRun = { id: key<"run">(1), name: "Guide", state: "queued", steps: [] };
  const card: ChatCard = {
    id: key<"proposal">(2),
    basis: "start",
    message: "first",
    state: "done",
    run: run.id,
    result: "Started the run.",
  };
  const declined: ChatCard = {
    id: key<"proposal">(3),
    basis: "cancel",
    message: "answer",
    state: "declined",
    result: "The owner chose No.",
  };
  const messages: Message[] = [
    {
      ...turn("first", 1),
      reply: [
        text("A short remark"),
        call("look"),
        text("Why start the guide."),
        call("start", "runvo_change"),
        text("I will wait."),
      ],
    },
    {
      ...turn("answer", 2),
      from: "runvo",
      request: `card/${card.id}`,
      reply: [text("The guide is starting.")],
    },
    { ...turn("declined", 3), from: "runvo", request: `card/${declined.id}` },
  ];
  const [first, answer, no] = chatTranscript({
    messages,
    cards: [card, declined],
    runs: [run],
  }).turns;
  expect(first?.entries).toEqual([{ is: "run", run, asks: [] }]);
  expect(first?.atCall.get("start")).toMatchObject({ replaced: true });
  const rows = timelineRows(
    first?.message.reply ?? [],
    false,
    (id) => first?.atCall.get(id)?.card.id,
  );
  expect(foldRows(rows, true).rest.filter(({ is }) => is === "text")).toMatchObject([
    text("Why start the guide."),
    text("I will wait."),
  ]);
  expect(answer).toMatchObject({
    hidePrompt: true,
    message: { reply: [text("The guide is starting.")] },
  });
  expect(no?.hidePrompt).toBe(true);
});

test("a remark before unrelated work stays folded and overlapping proposals keep their order", () => {
  const first: ChatCard = {
    id: key<"proposal">(1),
    message: "first",
    state: "open",
    basis: "a",
    at: 160,
  };
  const second: ChatCard = { ...first, id: key<"proposal">(2), basis: "b", at: 170 };
  const proposal = (id: string, begin: number): MessagePart => ({
    is: "activity",
    activity: { id, begin, end: 180, title: "runvo_change", kind: "mcp_call", status: "done" },
  });
  const reply = [
    text("A short remark"),
    call("look"),
    proposal("a", 100),
    proposal("b", 150),
    text("I will wait."),
  ];
  const [one] = chatTranscript({
    messages: [{ ...turn("first", 1), reply }],
    cards: [second, first],
  }).turns;
  expect([...(one?.atCall ?? [])].map(([call, { card }]) => [call, card.id])).toEqual([
    ["a", first.id],
    ["b", second.id],
  ]);
  const rows = timelineRows(reply, false, (id) => one?.atCall.get(id)?.card.id);
  expect(foldRows(rows, true).rest.filter(({ is }) => is === "text")).toMatchObject([
    text("I will wait."),
  ]);
});

test("the active bar includes owner waits and excludes automatic waits", () => {
  const waiting: ChatRun = {
    id: key<"run">(1),
    name: "Guide",
    state: "waiting",
    waitingFor: "usage_reset",
    steps: [],
  };
  const finishing: ChatRun = { id: key<"run">(2), name: "Map", state: "waiting", steps: [] };
  const retry: ChatRun = { id: key<"run">(4), name: "Retry", state: "waiting", steps: [] };
  const queued: ChatRun = { id: key<"run">(5), name: "Proof", state: "queued", steps: [] };
  const finish = {
    id: key<"ask">(3),
    run: finishing.id,
    kind: "finish",
    title: "Finish?",
    text: "",
    basis: "1",
  } as const;
  const { active } = chatTranscript({
    messages: [],
    runs: [queued, waiting, retry, finishing],
    asks: [finish],
  });
  expect(active.map(({ run, ask }) => [run.id, ask?.id])).toEqual([
    [finishing.id, finish.id],
    [queued.id, undefined],
  ]);
  expect(chatRunStatus(waiting, false).state).toBe("Waiting for usage to reset");
  expect(chatRunStatus(finishing, true).state).toBe("Waiting for you");
});

test("an open approval leaves the state and progress visible while a sibling step runs", () => {
  const run: ChatRun = {
    id: key<"run">(1),
    name: "Guide",
    state: "running",
    steps: [
      { name: "Approve", state: "waiting_input" },
      { name: "Print", state: "running" },
    ],
  };
  expect(chatRunStatus(run, true)).toEqual({ state: "Running", progress: "step 2 of 2" });
});
