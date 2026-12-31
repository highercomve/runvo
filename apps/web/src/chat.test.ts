import { expect, test } from "bun:test";
import { join } from "node:path";
import { expect as browser, chromium, type Page } from "@playwright/test";
import type {
  ChatFile,
  ChatModel,
  ChatPreference,
  MainAgentLogin,
  Message,
  OpenConversation,
} from "@runvo/api";
import { type FileId, id } from "@runvo/core";

const dist = join(import.meta.dir, "../dist");
const first = "01900000-0000-7000-8000-000000000001";
const login = id<"login">().parse("01900000-0000-7000-8000-000000000002");
const title = "A private conversation";
const at = Date.now();
const mime = (path: string) =>
  path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html";

test("chat can be configured and used with a keyboard at 360 and 1400 pixels", async () => {
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const subscribers = new Set<ReadableStreamDefaultController<string>>();
  let event = 0;
  function changed(what = "chat") {
    const number = ++event;
    for (const connection of subscribers)
      connection.enqueue(
        `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what })}\n\n`,
      );
  }
  let ready = false;
  let chosen = false;
  let opened = false;
  let paused = false;
  let messages: Message[] = [];
  let sentToMain = false;
  const thread = { id: first, title, kind: "normal" };
  const older = Array.from({ length: 10 }, (_, index) => ({
    ...thread,
    id: `previous-${index}`,
    title: `Previous chat ${index}`,
    at,
  }));
  const defaultModel = {
    agent: "claude",
    model: "cli-model",
    effort: "deep",
    name: "Offered model",
  };
  const settings = () => ({
    agents: [
      {
        login,
        agent: "claude",
        name: "Claude Code",
        state: ready ? "ready" : "signed_out",
        slots: 2,
        working: 0,
        workingOn: [],
      },
      { agent: "codex", name: "Codex", state: "signed_out", slots: 2, working: 0, workingOn: [] },
    ],
    ...(chosen && { choice: defaultModel, model: defaultModel }),
  });

  const open = () => ({
    ...thread,
    unsent: [],
    ...(chosen && {
      model: { agent: "claude", model: "cli-model", effort: "deep", name: "Offered model" },
    }),
    messages,
    paused,
    restored: false,
    crowded: false,
    working: messages.some(({ state }) => state === "running" || state === "waiting"),
  });
  const raw =
    "<script>window.chatWasExecuted = true</script> [docs](https://example.org/help) [unsafe](javascript:alert) [mail](mailto:owner@example.org) hi\u202e";
  const replaceReply = (text: string) => {
    messages = messages.map((message, index) =>
      index === 0
        ? {
            ...message,
            reply: [
              {
                is: "activity",
                activity: {
                  id: "tool",
                  kind: "command",
                  status: "done",
                  title: "Read folder",
                  begin: at,
                  result: { stdout: "private.txt", exitCode: 0 },
                },
              },
              {
                is: "activity",
                activity: {
                  id: "agent",
                  kind: "subagent",
                  status: "done",
                  title: "Look around",
                  begin: at,
                  end: at,
                  input: { description: "Look around", prompt: "Look" },
                  result: "Looked",
                },
              },
              {
                is: "activity",
                activity: {
                  id: "helper",
                  parent: "agent",
                  kind: "message",
                  status: "done",
                  title: "Helper",
                  begin: at,
                  result:
                    "[nested mail](mailto:owner@example.org) [nested docs](https://example.org/nested)",
                },
              },
              { is: "text", markdown: text },
            ],
          }
        : message,
    );
    changed();
  };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        let controller: ReadableStreamDefaultController<string>;
        const stream = new ReadableStream<string>({
          start(line) {
            controller = line;
            subscribers.add(line);
            line.enqueue(": ready\n\n");
          },
          cancel() {
            subscribers.delete(controller);
          },
        });
        return new Response(stream.pipeThrough(new TextEncoderStream()), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.pathname.startsWith("/api/")) {
        const body: {
          input?: {
            text?: string;
            main?: boolean;
            message?: string;
            action?: string;
            model?: string;
            search?: string;
          };
        } = req.method === "POST" ? await req.json() : {};
        const input: typeof body.input =
          body.input ?? JSON.parse(url.searchParams.get("input") ?? "{}");
        switch (url.pathname.slice(5)) {
          case "system.status":
            return ok({
              version: "1",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
              recoveryConfirmed: true,
            });
          case "person.me":
            return ok({ id: first, name: "Owner", entry: "app", csrf: "fixture" });
          case "inbox.list":
            return ok({ items: [] });
          case "project.list":
          case "agent.list":
          case "agent.model_lists":
            return ok([]);
          case "chat.settings":
            return ok(settings());
          case "agent.sign_in":
            sentToMain = input?.main === true;
            ready = true;
            chosen = true;
            changed("agents");
            return ok({ terminal: login });
          case "agent.choices":
            return ok({
              models: [{ id: "cli-model", name: "Offered model", efforts: ["deep"] }],
              at,
            });
          case "chat.configure":
            chosen = input?.model === "cli-model";
            changed("agents");
            return ok(null);
          case "chat.open":
            opened = true;
            changed();
            return ok(open());
          case "chat.list":
            return ok({
              items: (opened && messages.length ? [...older, thread] : older).filter(
                ({ title }) =>
                  !input?.search || title.toLowerCase().includes(input.search.toLowerCase()),
              ),
            });
          case "chat.get":
            return ok(open());
          case "chat.send": {
            const message: Message = {
              id: `message-${messages.length}`,
              at,
              from: "person",
              via: "app",
              state: messages.length ? "waiting" : "running",
              parts: [{ is: "text", markdown: input?.text ?? "" }],
            };
            messages = [...messages, message];
            changed();
            return ok(message);
          }
          case "chat.stop_turn":
            paused = false;
            messages = messages.map((message) => ({
              ...message,
              state: message.state === "waiting" ? "not_sent" : "stopped",
            }));
            changed();
            return ok(null);
          case "chat.pending":
            messages =
              input?.action === "remove"
                ? messages.filter(({ id }) => id !== input.message)
                : messages.map((message) =>
                    message.id === input?.message ? { ...message, state: "answered" } : message,
                  );
            changed();
            return ok(null);
          case "chat.delete":
            opened = false;
            messages = [];
            changed();
            return ok(null);
          default:
            return Response.json(
              {
                ok: false,
                problems: [{ code: "unavailable", text: "Fixture action unavailable." }],
              },
              { status: 503 },
            );
        }
      }
      const file = join(dist, url.pathname.startsWith("/assets/") ? url.pathname : "index.html");
      return new Response(Bun.file(file), { headers: { "content-type": mime(file) } });
    },
  });
  const chrome = await chromium.launch();
  try {
    for (const width of [360, 1400]) {
      opened = false;
      messages = [];
      ready = false;
      chosen = false;
      sentToMain = false;
      const context = await chrome.newContext({ viewport: { width, height: 820 } });
      try {
        const page = await context.newPage();
        await page.goto(server.url.href);
        if (width < 640) await page.getByRole("button", { name: "Menu", exact: true }).click();
        await page.getByRole("button", { name: "Chat", exact: true }).click();
        await browser(page.getByRole("heading", { name: "Chat", exact: true })).toBeVisible();
        await browser(page.getByRole("heading", { name: "What are we working on?" })).toBeVisible();
        await page.keyboard.press("Control+Shift+O");
        expect(opened).toBe(false);
        const field = page.getByRole("textbox", { name: "Message the main agent" });
        await page.getByRole("button", { name: "Make a pipeline that…" }).press("Enter");
        await browser(field).toHaveValue("Make a pipeline that ");
        expect(opened).toBe(false);
        await browser(page.getByRole("region", { name: "Examples" })).toHaveCount(0);
        await page.getByRole("button", { name: "Connect Claude", exact: true }).press("Enter");
        await browser(
          page.getByRole("dialog", { name: "Connect Claude", exact: true }),
        ).toBeVisible();
        expect(sentToMain).toBe(true);
        expect(new URL(page.url()).pathname).toBe("/chat");
        await page.keyboard.press("Escape");
        await browser(field).toHaveValue("Make a pipeline that ");
        await browser(page.getByText("Connected", { exact: true })).toBeVisible();
        if (width < 640)
          await page.getByRole("button", { name: "Conversations", exact: true }).click();
        const search = page.getByRole("textbox", { name: "Search conversations" });
        await search.click();
        await search.pressSequentially("Previous chat 9");
        await browser(page.getByRole("button", { name: /Previous chat 9/ })).toBeVisible();
        await browser(page.getByRole("button", { name: /Previous chat 8/ })).toHaveCount(0);
        await browser(search).toBeFocused();
        await search.clear();
        await browser(page.getByRole("button", { name: /Previous chat 8/ })).toBeVisible();
        await page.keyboard.press("Control+k");
        await browser(search).toBeFocused();
        await page.keyboard.press("Escape");
        await field.fill("A question");
        await field.press("Enter");
        await page.waitForURL("**/chat?conversation=*");
        await browser(
          page.getByRole("region", { name: "Messages" }).getByText("A question", { exact: true }),
        ).toBeVisible();
        await field.fill("Next question");
        paused = true;
        await page.getByRole("button", { name: "Send", exact: true }).click();
        const log = page.getByRole("region", { name: "Messages" });
        const waiting = page.getByRole("list", { name: "Waiting messages" });
        await browser(waiting.getByText("Waiting for the pause to end")).toBeVisible();
        if (width === 360) await page.setViewportSize({ width, height: 520 });
        const lines = Array.from({ length: 100 }, (_, i) => `Answer line ${i}`).join("\n\n");
        replaceReply(`${raw}\n\n${lines}\n\n\`\`\`\n${"wide ".repeat(300)}\n\`\`\``);
        await browser(log.getByText("Answer line 99", { exact: true })).toBeAttached();
        // The newest message stays in view while the answer above it grows.
        await browser(waiting.getByText("Next question", { exact: true })).toBeInViewport();
        await browser(log.getByText(/^wide wide/)).toBeInViewport();
        expect(await log.evaluate((el) => el.scrollTop)).toBeGreaterThan(1000);
        await browser(log.getByRole("link", { name: "docs" })).toHaveAttribute(
          "href",
          "https://example.org/help",
        );
        await browser(log.getByRole("link", { name: "unsafe" })).toHaveCount(0);
        await browser(log.getByRole("link", { name: "mail" })).toHaveCount(0);
        await browser(log.getByText(/\[U\+202E\]/)).toBeVisible();
        expect(await log.locator("script").count()).toBe(0);
        expect(
          await log.locator(".code-block pre").evaluate((el) => el.scrollWidth > el.clientWidth),
        ).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        const composerBounds = await field.boundingBox();
        expect((composerBounds?.y ?? 1000) + (composerBounds?.height ?? 0)).toBeLessThan(
          width === 360 ? 520 : 820,
        );
        await log.evaluate((el) => {
          el.scrollTop = 0;
        });
        await browser.poll(() => log.evaluate((el) => el.scrollTop)).toBe(0);
        replaceReply(`${raw}\n\n${lines}\n\nMore streamed text`);
        await browser(log.getByText("More streamed text", { exact: true })).toBeAttached();
        expect(await log.evaluate((el) => el.scrollTop)).toBe(0);
        // Calls that follow each other are one group.
        await log.locator('button[aria-expanded="false"]').first().click();
        await log.getByRole("button", { name: "Read folder" }).click();
        await browser(log.getByText("private.txt")).toBeVisible();
        await log.getByRole("button", { name: /Look around/ }).click();
        await browser(log.getByRole("link", { name: "nested docs" })).toHaveAttribute(
          "href",
          "https://example.org/nested",
        );
        await browser(log.getByRole("link", { name: "nested mail" })).toHaveCount(0);
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        await browser(log.getByText("Not sent", { exact: true })).toBeVisible();
        await log.getByRole("button", { name: "Remove", exact: true }).click();
        await browser(log.getByText("Next question", { exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Delete", exact: true }).click();
        await page.getByRole("button", { name: "Delete conversation", exact: true }).click();
        await browser(page.getByRole("heading", { name: "What are we working on?" })).toBeVisible();
      } finally {
        await context.close();
      }
    }
  } finally {
    await chrome.close();
    server.stop(true);
  }
}, 60_000);

/** A server with one conversation that takes attachments. `steer` changes what it does next. */
function chatServer(story = false) {
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const no = (text: string, code = "unavailable") =>
    Response.json({ ok: false, problems: [{ code, text }] });
  const lines = new Set<ReadableStreamDefaultController<string>>();
  let number = 0;
  let files = 0;
  const steer = { failUploads: 0, working: false };
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const stored = new Map<
    string,
    { file: ChatFile; bytes: Uint8Array<ArrayBuffer>; sent?: boolean }
  >();
  const models = [
    { id: "opus", name: "Opus 5.6", efforts: ["medium", "high"] },
    { id: "sonnet", name: "Sonnet 5.6", efforts: ["medium"] },
    { id: "plain", name: "Plain Model" },
  ];
  const state: {
    messages: Message[];
    title: string;
    model: ChatModel;
    extras?: Pick<OpenConversation, "cards" | "runs" | "asks">;
  } = {
    messages: [],
    title: "Plans",
    model: { agent: "claude", model: "opus", effort: "medium", name: "Opus 5.6" },
  };
  const proposal = {
    id: login,
    basis: "start-basis",
    shown: 'Start Guide, version 2.\nInputs: { "edition": "winter" }',
  };
  const question = {
    id: first,
    basis: first,
    question: {
      questions: [
        {
          question: "Which edition?",
          choices: [
            { label: "Winter", explanation: "Print the winter guide.", recommended: true },
            { label: "Summer", explanation: "Print the summer guide." },
          ],
        },
        {
          question: "Which formats?",
          multiple: true,
          choices: [
            { label: "Print", explanation: "Print a copy." },
            { label: "Digital", explanation: "Publish a digital copy." },
          ],
        },
      ],
    },
  };
  let cardState = "";
  let questionState = "";
  let questionMessage: string | undefined;
  let answerText: string | undefined;
  let startMessage: string | undefined;
  const guide = id<"run">().parse(login);
  let runState = "";
  let withoutAsking = false;
  const changed = (what = "chat") => {
    number++;
    for (const line of lines)
      line.enqueue(`id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what })}\n\n`);
  };

  const open = () => ({
    id: first,
    title: state.title,
    withoutAsking,
    openCards: Number(cardState === "open") + Number(questionState === "open"),
    cards: [
      ...(cardState
        ? [
            {
              ...proposal,
              state: cardState,
              message: startMessage,
              run: runState ? guide : undefined,
            },
          ]
        : []),
      ...(questionState
        ? [{ ...question, state: questionState, message: questionMessage, result: answerText }]
        : []),
    ],
    runs: runState
      ? [
          {
            id: guide,
            message: startMessage,
            name: "Guide",
            state: runState,
            steps: [{ name: "print", state: runState }],
          },
        ]
      : [],
    ...state.extras,
    kind: "normal",
    messages: state.messages,
    paused: false,
    restored: false,
    crowded: false,
    working: state.messages.some(({ state }) => state === "running" || state === "waiting"),
    model: state.model,
    unsent: [...stored.values()].flatMap(({ file, sent, bytes }) =>
      sent || (!bytes.length && file.size) ? [] : [file],
    ),
  });
  const preferences: Record<string, ChatPreference> = {};
  const agents: MainAgentLogin[] = [
    {
      login,
      agent: "claude",
      name: "Claude Code",
      state: "ready",
      slots: 2,
      working: 0,
      workingOn: [],
      windows: [{ name: "Weekly", used: 62, resetsAt: at + 3_600_000, counts: "all" }],
    },
    {
      agent: "codex",
      name: "Codex",
      state: "signed_out",
      slots: 2,
      working: 0,
      workingOn: [],
      problem: "Nobody signed in. Open the sign-in again.",
    },
  ];
  const answer = (action: string, input: Record<string, unknown>) => {
    switch (action) {
      case "system.status":
        return ok({
          version: "1",
          api: 1,
          needsSetUp: false,
          signedIn: true,
          problems: [],
          recoveryConfirmed: true,
        });
      case "person.me":
        return ok({ id: first, name: "Owner", entry: "app", csrf: "fixture" });
      case "inbox.list":
        return ok({ items: [] });
      case "chat.list":
        return ok({ items: [open()] });
      case "chat.get":
        return ok(open());
      case "chat.settings":
        return ok({
          agents,
          preferences,
          choice: { agent: "claude", model: "opus", effort: "medium" },
        });
      case "agent.refresh_usage":
        return ok(null);
      case "chat.preference": {
        const choice = input.choice as ChatModel;
        const key = JSON.stringify([choice.agent, choice.model]);
        preferences[key] =
          typeof input.favorite === "boolean"
            ? { ...preferences[key], favorite: input.favorite }
            : { ...preferences[key], effort: choice.effort };
        changed("agents");
        return ok(null);
      }
      case "agent.choices":
        return ok({ models, at });
      case "chat.choose": {
        const choice = input.choice as ChatModel;
        state.model = {
          ...choice,
          name:
            models.find(({ id }) => id === choice.model)?.name ??
            agents.find(({ agent }) => agent === choice.agent)?.defaultModel?.name ??
            "",
        };
        changed();
        return ok(null);
      }
      case "chat.rename":
        state.title = String(input.title);
        changed();
        return ok(null);
      case "chat.upload": {
        const file = {
          id: `01900000-0000-7000-8000-${String(++files + 100).padStart(12, "0")}` as FileId,
          name: String(input.name),
          size: Number(input.size),
        };
        stored.set(file.id, { file, bytes: new Uint8Array() });
        return ok(file);
      }
      case "chat.drop_file":
        stored.delete(String(input.id));
        return ok(null);
      case "chat.without_asking":
        withoutAsking = input.on === true;
        changed();
        return ok(null);
      case "chat.answer_owner":
        questionState = "done";
        answerText = `You chose: ${Array.isArray(input.answers) ? input.answers.map((choices) => choices.join(", ")).join(" / ") : ""}`;
        state.messages = [
          ...state.messages,
          {
            id: "choice",
            at,
            from: "runvo",
            via: "app",
            state: "answered",
            request: `card/${question.id}`,
            parts: [{ is: "text", markdown: answerText }],
            reply: [{ is: "text", markdown: "I will prepare those versions." }],
          },
        ];
        changed();
        return ok(null);
      case "chat.decide_proposal":
        if (input.id !== proposal.id || input.basis !== proposal.basis || cardState !== "open")
          return no("The proposal changed.");
        cardState = "done";
        runState = "running";
        changed();
        return ok(null);
      case "chat.send": {
        const mine = ((input.files ?? []) as string[]).flatMap((id) => stored.get(id) ?? []);
        for (const entry of mine) entry.sent = true;
        const message: Message = {
          id: `message-${state.messages.length}`,
          at,
          from: "person",
          via: "app",
          state: input.now || !steer.working ? "running" : "waiting",
          parts: [{ is: "text", markdown: String(input.text) }],
          files: mine.map(({ file }) => file),
          model: state.model,
        };
        if (!steer.working) message.state = "answered";
        if (story && input.text === "What failed today?")
          message.reply = [{ is: "text", markdown: "Guide failed at print." }];
        if (story && input.text === "start it") {
          cardState = "open";
          startMessage = message.id;
        }
        if (story && input.text === "which edition") {
          questionState = "open";
          questionMessage = message.id;
          message.began = at;
          message.ended = at + 17_000;
          message.reply = [
            { is: "text", markdown: "Both editions are ready to format." },
            {
              is: "activity",
              activity: {
                id: "ask-edition",
                begin: at + 5_000,
                kind: "mcp_call",
                title: "runvo: ask_owner",
                status: "done",
              },
            },
            { is: "text", markdown: "I will wait for your choice." },
          ];
        }
        state.messages = [
          ...state.messages.map((one) =>
            input.now && one.state === "running" ? { ...one, state: "stopped" as const } : one,
          ),
          message,
        ];
        changed();
        return ok(message);
      }
      case "chat.pending": {
        const picked = state.messages.find(({ id }) => id === input.message);
        for (const { id } of picked?.files ?? []) {
          const entry = stored.get(id);
          if (entry) entry.sent = false;
        }
        state.messages = state.messages.filter((one) => one !== picked);
        changed();
        return ok(null);
      }
      case "chat.stop_turn":
        state.messages = state.messages.map((one) => ({
          ...one,
          state: one.state === "waiting" ? "not_sent" : "stopped",
        }));
        steer.working = false;
        changed();
        return ok(null);
      default:
        return no("Fixture action unavailable.");
    }
  };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        let mine: ReadableStreamDefaultController<string>;
        const stream = new ReadableStream<string>({
          start(line) {
            mine = line;
            lines.add(line);
            line.enqueue(": ready\n\n");
          },
          cancel: () => void lines.delete(mine),
        });
        return new Response(stream.pipeThrough(new TextEncoderStream()), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.pathname.startsWith("/api/chat/files/")) {
        const entry = stored.get(url.pathname.slice("/api/chat/files/".length));
        if (!entry) return no("Gone.", "not_found");
        if (req.method === "GET")
          return new Response(entry.bytes, {
            headers: { "content-type": entry.file.picture ?? "application/octet-stream" },
          });
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (steer.failUploads-- > 0) return no("The upload broke off. Try again.");
        entry.bytes = bytes;
        if (bytes[0] === 0x89) entry.file.picture = "image/png";
        return ok(entry.file);
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        const input =
          req.method === "POST"
            ? (await req.json()).input
            : JSON.parse(url.searchParams.get("input") ?? "{}");
        calls.push({ action, input });
        return answer(action, input);
      }
      const file = join(dist, url.pathname.startsWith("/assets/") ? url.pathname : "index.html");
      return new Response(Bun.file(file), { headers: { "content-type": mime(file) } });
    },
  });
  const inputs = (action: string) =>
    calls.filter((call) => call.action === action).map(({ input }) => input);

  const finish = () => {
    runState = "succeeded";
    state.messages = state.messages.map((message, index) =>
      index === state.messages.length - 1
        ? { ...message, reply: [{ is: "text", markdown: "Guide finished successfully." }] }
        : message,
    );
    changed();
  };
  return {
    server,
    steer,
    state,
    agents,
    inputs,
    finish,
    changed,
    url: new URL(`/chat?conversation=${first}`, server.url).href,
  };
}

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** Files that come with a paste or a drop. */
const bring = (
  page: Page,
  kind: "paste" | "drop",
  files: { name: string; base64?: string; size?: number }[],
) =>
  page.getByRole("textbox", { name: "Message the main agent" }).evaluate(
    (el, { kind, files }) => {
      const data = new DataTransfer();
      for (const { name, base64, size } of files)
        data.items.add(
          new File(
            [
              base64
                ? Uint8Array.from(atob(base64), (sign) => sign.charCodeAt(0))
                : new Uint8Array(size ?? 1),
            ],
            name,
          ),
        );
      const target =
        kind === "drop" ? el.closest(".chat-conversation")?.querySelector(".chat-log") : el;
      target?.dispatchEvent(
        kind === "drop"
          ? new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })
          : new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    },
    { kind, files },
  );

async function withChat(
  width: number,
  work: (page: Page, world: ReturnType<typeof chatServer>) => Promise<void>,
  more: object = {},
) {
  const world = chatServer();
  const chrome = await chromium.launch();
  try {
    const page = await (
      await chrome.newContext({ viewport: { width, height: 740 }, ...more })
    ).newPage();
    await page.goto(world.url);
    await work(page, world);
  } finally {
    await chrome.close();
    world.server.stop(true);
  }
}

for (const width of [360, 1200])
  test(
    `files are chosen, pasted and dropped, tried again, kept over a reload, sent and opened, at ${width} pixels`,
    () =>
      withChat(width, async (page, world) => {
        const field = page.getByRole("textbox", { name: "Message the main agent" });
        const cards = page
          .locator(".chat-box")
          .getByRole("list", { name: "Attachments" })
          .getByRole("listitem");
        const send = page.getByRole("button", { name: "Send", exact: true });
        await browser(send).toBeDisabled();
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Attach files" }).click();
        await (await chooser).setFiles([
          { name: "notes\u202E.md", mimeType: "text/markdown", buffer: Buffer.from("some notes") },
        ]);
        await browser(cards).toHaveCount(1);
        await browser(cards.first()).toContainText("notes[U+202E].md");
        await bring(page, "paste", [{ name: "pasted.png", base64: PNG }]);
        await browser(cards).toHaveCount(2);
        await browser(cards.nth(1).locator("img")).toBeVisible();
        await browser(cards.nth(1)).toHaveAttribute("data-state", "ready");
        world.steer.failUploads = 1;
        await bring(page, "drop", [
          { name: "dropped.bin" },
          { name: "huge.bin", size: 50_000_001 },
        ]);
        await browser(
          page.getByText('"huge.bin" is too large. A file can have at most 50 MB.'),
        ).toBeVisible();
        await browser(cards).toHaveCount(3);
        await browser(cards.nth(2)).toContainText("The upload broke off. Try again.");
        expect(world.inputs("chat.upload").map(({ name }) => name)).toEqual([
          "notes\u202E.md",
          "pasted.png",
          "dropped.bin",
        ]);
        await field.fill("a draft");
        await browser(send).toBeDisabled();
        await page.getByRole("button", { name: "Try again: dropped.bin" }).click();
        await browser(send).toBeEnabled();
        await page.getByRole("button", { name: "Remove dropped.bin" }).click();
        await browser(cards).toHaveCount(2);
        await page.reload();
        await browser(field).toHaveValue("a draft");
        await browser(cards).toHaveCount(2);
        await browser(send).toBeEnabled();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await field.press("Enter");
        await browser(cards).toHaveCount(0);
        await browser(field).toHaveValue("");
        expect(world.inputs("chat.send")[0]).toMatchObject({
          text: "a draft",
          files: [expect.any(String), expect.any(String)],
        });
        const log = page.getByRole("region", { name: "Messages" });
        await browser(log.getByRole("link", { name: /notes\[U\+202E\]\.md/ })).toHaveAttribute(
          "download",
          "notes\u202E.md",
        );
        await log.getByRole("button", { name: "Open pasted.png" }).press("Enter");
        const viewer = page.getByRole("dialog", { name: "pasted.png" });
        await browser(viewer.getByRole("img")).toBeVisible();
        await page.keyboard.press("Escape");
        await browser(viewer).toHaveCount(0);
        await page.reload();
        await browser(field).toHaveValue("");
      }),
    60_000,
  );

test(
  "pictures are chosen and dropped, and a held Escape doesn't stop a turn",
  () =>
    withChat(1200, async (page, world) => {
      const cards = page
        .locator(".chat-box")
        .getByRole("list", { name: "Attachments" })
        .getByRole("listitem");
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: "Attach files" }).click();
      await (await chooser).setFiles([
        { name: "chosen.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") },
      ]);
      await browser(cards.nth(0).locator("img")).toBeVisible();
      await bring(page, "drop", [{ name: "dropped\t.png", base64: PNG }]);
      await browser(cards.nth(1).locator("img")).toBeVisible();
      await browser(cards.nth(1)).toContainText("dropped[U+0009].png");
      world.steer.working = true;
      world.state.messages = [
        {
          id: "running",
          at,
          from: "person",
          via: "app",
          state: "running",
          parts: [{ is: "text", markdown: "work" }],
        },
      ];
      await page.reload();
      for (const name of ["chosen.png", "dropped[U+0009].png"])
        await page.getByRole("button", { name: `Remove ${name}` }).click();
      await browser(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      await page.getByRole("textbox", { name: "Message the main agent" }).focus();
      // Playwright repeats a key that is already down.
      for (let i = 0; i < 3; i++) await page.keyboard.down("Escape");
      await browser(page.getByText("Press Escape again to stop.")).toBeVisible();
      expect(world.inputs("chat.stop_turn")).toEqual([]);
      await page.keyboard.up("Escape");
      await page.keyboard.press("Escape");
      await browser.poll(() => world.inputs("chat.stop_turn").length).toBe(1);
    }),
  60_000,
);

test(
  "the model is changed between two messages by keyboard alone, and the page says where",
  () =>
    withChat(360, async (page, world) => {
      const field = page.getByRole("textbox", { name: "Message the main agent" });
      await field.fill("one");
      await field.press("Enter");
      const model = page.getByRole("button", { name: /^Model: / });
      await browser(model).toHaveAccessibleName("Model: Opus 5.6 Medium");
      await browser(page.getByText("62%")).toBeVisible();
      await model.press("Enter");
      const menu = page.getByRole("dialog", { name: "Model" });
      await browser(menu.getByText(/Weekly: 62% used\. Resets/)).toBeVisible();
      await browser(menu.getByRole("button", { name: "Opus 5.6", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await browser(menu.getByRole("textbox", { name: "Search models" })).toBeFocused();
      await menu.getByRole("button", { name: "Codex", exact: true }).press("Enter");
      await browser(menu.getByRole("button", { name: "Connect Codex" })).toBeVisible();
      await browser(menu.getByText("Nobody signed in. Open the sign-in again.")).toBeVisible();
      await menu.getByRole("textbox", { name: "Search models" }).fill("Sonnet");
      const box = await menu.boundingBox();
      expect(box?.x).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(360);
      await page.keyboard.press("Control+1");
      await browser(model).toHaveAccessibleName("Model: Sonnet 5.6");
      await menu.getByRole("textbox", { name: "Search models" }).press("Tab");
      await browser(menu.getByRole("button", { name: "CLI default" })).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await browser(model).toHaveAccessibleName("Model: Sonnet 5.6 Medium");
      const favorite = menu.getByRole("button", { name: "Favourite Sonnet 5.6" });
      await favorite.press("Enter");
      await browser(favorite).toHaveAttribute("aria-pressed", "true");
      await menu.getByRole("button", { name: "Favourites", exact: true }).press("Enter");
      await browser(menu.getByRole("button", { name: "Sonnet 5.6", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await browser(menu).toHaveCount(0);
      await browser(model).toBeFocused();
      const log = page.getByRole("region", { name: "Messages" });
      await browser(log.getByText("Now Sonnet 5.6 Medium")).toHaveCount(0);
      await field.fill("two");
      await field.press("Enter");
      await browser(log.locator(".chat-transcript > *")).toHaveText([
        "one",
        "Now Sonnet 5.6 Medium",
        "two",
      ]);
      expect(world.inputs("chat.choose")).toEqual([
        { id: first, choice: { agent: "claude", model: "sonnet" } },
        { id: first, choice: { agent: "claude", model: "sonnet", effort: "medium" } },
      ]);
    }),
  60_000,
);

test(
  "while a turn runs: Stop, Escape twice, waiting messages with Edit and Send now, and Ctrl+Enter",
  () =>
    withChat(1200, async (page, world) => {
      world.steer.working = true;
      world.state.messages = [
        {
          id: "running",
          at,
          from: "person",
          via: "app",
          state: "running",
          parts: [{ is: "text", markdown: "work" }],
        },
      ];
      await page.reload();
      const field = page.getByRole("textbox", { name: "Message the main agent" });
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      await browser(stop).toBeVisible();
      await field.fill("line");
      await browser(stop).toHaveCount(0);
      await field.press("Shift+Enter");
      await field.pressSequentially("two");
      await bring(page, "paste", [{ name: "a.png", base64: PNG }]);
      await browser(page.getByRole("button", { name: "Remove a.png" })).toBeVisible();
      await browser(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
      await field.press("Enter");
      const waiting = page.getByRole("list", { name: "Waiting messages" });
      await browser(waiting.locator("img")).toBeVisible();
      await waiting.getByRole("button", { name: "Edit" }).click();
      await browser(field).toHaveValue("line\ntwo");
      await browser(field).toBeFocused();
      await browser(waiting).toHaveCount(0);
      await browser(page.getByRole("button", { name: "Remove a.png" })).toBeVisible();
      await field.press("Enter");
      await waiting.getByRole("button", { name: "Send now" }).click();
      await browser
        .poll(() => world.inputs("chat.pending").map(({ action }) => action))
        .toEqual(["edit", "now"]);
      await field.fill("at once");
      await field.press("Control+Enter");
      await browser
        .poll(() => world.inputs("chat.send").at(-1))
        .toMatchObject({ text: "at once", now: true });
      // Files alone can be sent, and the turn can be stopped as well.
      await bring(page, "paste", [{ name: "alone.png", base64: PNG }]);
      await browser(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
      await browser(stop).toBeVisible();
      await page.getByRole("button", { name: "Remove alone.png" }).click();
      // With nothing in the box, Ctrl+Enter is for the message that waits.
      await field.fill("later");
      await field.press("Enter");
      await browser(waiting.getByText("later")).toBeVisible();
      const before = world.inputs("chat.pending").length;
      await field.press("Control+Enter");
      await browser
        .poll(() =>
          world
            .inputs("chat.pending")
            .slice(before)
            .map(({ action }) => action),
        )
        .toEqual(["now"]);
      await browser(field).toHaveValue("");
      await field.press("Escape");
      await browser(page.getByText("Press Escape again to stop.")).toBeVisible();
      expect(world.inputs("chat.stop_turn")).toEqual([]);
      await field.press("Escape");
      await browser.poll(() => world.inputs("chat.stop_turn").length).toBe(1);
    }),
  60_000,
);

test(
  "the field grows to 40 % of the height, a long pasted text can become a file, and the title can be changed",
  () =>
    withChat(1200, async (page, world) => {
      await browser(page.getByRole("button", { name: "Conversations" })).toBeVisible();
      const field = page.getByRole("textbox", { name: "Message the main agent" });
      const height = async () => (await field.boundingBox())?.height ?? 0;
      const small = await height();
      await field.fill("one\ntwo\nthree\nfour");
      expect(await height()).toBeGreaterThan(small + 40);
      const long = "a long line\n".repeat(600);
      await field.fill("");
      await field.evaluate((el, text) => {
        const data = new DataTransfer();
        data.setData("text/plain", text);
        el.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
        );
      }, long);
      await field.fill(long);
      expect(await height()).toBeLessThanOrEqual(740 * 0.4 + 1);
      await page.getByRole("button", { name: "Attach the pasted text as a file" }).click();
      await browser(field).toHaveValue("");
      await browser(page.getByRole("button", { name: "Remove pasted text.txt" })).toBeVisible();
      await browser(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
      await page.getByRole("button", { name: "Rename" }).click();
      await page.getByRole("textbox", { name: "Title" }).fill("Better plans");
      await page.keyboard.press("Enter");
      await browser(page.getByRole("heading", { name: "Better plans" })).toBeVisible();
      expect(world.inputs("chat.rename")).toEqual([{ id: first, title: "Better plans" }]);
    }),
  60_000,
);

test(
  "on a phone a picture can be taken, Enter is a new line, and the box stays above the keyboard",
  () =>
    withChat(
      360,
      async (page, world) => {
        await browser(page.getByRole("button", { name: "Take a picture" })).toBeVisible();
        await browser(page.getByRole("button", { name: "Conversations" })).toBeVisible();
        const field = page.getByRole("textbox", { name: "Message the main agent" });
        await field.fill("one");
        await field.press("Enter");
        await browser(field).toHaveValue("one\n");
        await page.setViewportSize({ width: 360, height: 380 });
        await field.fill("line\n".repeat(30));
        const button = page.getByRole("button", { name: "Send", exact: true });
        await browser
          .poll(async () => ((await button.boundingBox())?.y ?? 999) + 44)
          .toBeLessThanOrEqual(380);
        const send = await button.boundingBox();
        expect(send?.y).toBeGreaterThan(300);
        expect(send?.height).toBeGreaterThanOrEqual(44);
        // From the camera, and then a tap while the keyboard is open: the first one counts.
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Take a picture" }).tap();
        await (await chooser).setFiles([
          { name: "photo.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") },
        ]);
        await browser(page.getByRole("button", { name: "Remove photo.png" })).toBeVisible();
        await browser(button).toBeEnabled();
        for (const [height, lines] of [
          [320, 4],
          [380, 30],
          [420, 6],
        ] as const) {
          await page.setViewportSize({ width: 360, height });
          await field.tap();
          await field.fill("some more words on a line\n".repeat(lines));
          await browser
            .poll(async () => ((await button.boundingBox())?.y ?? 999) + 44)
            .toBeLessThanOrEqual(height);
          const at = await button.boundingBox();
          await page.touchscreen.tap((at?.x ?? 0) + 22, (at?.y ?? 0) + 22);
          await browser(field).toHaveValue("");
          await browser(field).toBeFocused();
        }
        expect(
          world
            .inputs("chat.send")
            .map(({ files }) => (files as string[] | undefined)?.length ?? 0),
        ).toEqual([1, 0, 0]);
        await page.setViewportSize({ width: 360, height: 740 });
        await page.getByRole("button", { name: "Conversations", exact: true }).tap();
        await page.getByRole("button", { name: "Hide conversations" }).tap();
        await browser(
          page.getByRole("button", { name: "Conversations", exact: true }),
        ).toBeVisible();
      },
      { hasTouch: true, isMobile: true },
    ),
  60_000,
);

test.each([360, 1400])(
  "chat can review a start, follow the run and answer a question at %i pixels",
  async (width) => {
    const fixture = chatServer(true);
    const chrome = await chromium.launch();
    try {
      const page = await chrome.newPage({ viewport: { width, height: 820 } });
      await page.goto(fixture.url);
      const box = page.getByRole("textbox", { name: "Message the main agent" });
      const send = async (text: string) => {
        await box.fill(text);
        await box.press("Enter");
      };
      await send("What failed today?");
      await browser(
        page.getByRole("region", { name: "Messages" }).getByText("Guide failed at print."),
      ).toBeVisible();
      await send("start it");
      const card = page.getByRole("region", { name: "Proposed change" });
      await browser(card).toContainText("Start Guide, version 2.");
      await card.getByRole("button", { name: "Do it" }).press("Enter");
      const live = page.getByRole("region", { name: "Live run" });
      await browser(live).toContainText("Running");
      fixture.finish();
      await browser(live).toContainText("Done");
      await browser(
        page.getByRole("region", { name: "Messages" }).getByText("Guide finished successfully."),
      ).toBeVisible();
      await page.getByRole("checkbox", { name: "Do it without asking" }).check();
      await browser(
        page.getByText("A web page or a log the agent reads could trick it into making a change."),
      ).toBeVisible();
      await send("which edition");
      const question = page.getByRole("region", { name: "Question from the main agent" });
      await browser(
        page
          .getByRole("region", { name: "Messages" })
          .getByText("Both editions are ready to format.", { exact: true }),
      ).toBeVisible();
      const choice = question.getByRole("button", { name: /Winter/ });
      await choice.press("1");
      await browser(choice).toHaveAttribute("aria-pressed", "true");
      const summer = question.getByRole("button", { name: /Summer/ });
      await summer.press("Enter");
      await browser(summer).toHaveAttribute("aria-pressed", "true");
      await question.getByRole("button", { name: "Next question" }).press("Enter");
      await page.keyboard.press("1");
      const print = question.getByRole("button", { name: /1\. Print/ });
      await browser(print).toHaveAttribute("aria-pressed", "true");
      const digital = question.getByRole("button", { name: /Digital/ });
      await digital.press("Enter");
      await browser(digital).toHaveAttribute("aria-pressed", "true");
      await question.getByRole("button", { name: "Send answers" }).press("Enter");
      await browser(question).toContainText("You chose: Summer / Print, Digital");
      await browser(
        page.getByText("You chose: Summer / Print, Digital", { exact: true }),
      ).toHaveCount(1);
      await browser(
        page
          .getByRole("region", { name: "Messages" })
          .getByText("I will prepare those versions.", { exact: true }),
      ).toBeVisible();
      expect(fixture.inputs("chat.answer_owner")).toEqual([
        { id: first, answers: [["Summer"], ["Print", "Digital"]] },
      ]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    } finally {
      await chrome.close();
      fixture.server.stop(true);
    }
  },
  30_000,
);

test("Gemini is offered after a usage limit, and choosing it keeps the next message in the box", () =>
  withChat(360, async (page, world) => {
    const until = Date.now() + 10_000_000;
    world.agents.push({
      agent: "agy",
      name: "Antigravity",
      state: "ready",
      account: "owner@example.com",
      slots: 1,
      working: 0,
      defaultModel: { agent: "agy", model: "gemini-one", name: "Gemini One" },
    });
    const claude = world.agents[0];
    if (claude) claude.windows = [{ name: "Week", counts: "all", used: 100, resetsAt: until }];
    world.state.messages = [
      {
        id: "quota",
        at,
        from: "person",
        via: "app",
        state: "failed",
        parts: [{ is: "text", markdown: "A question" }],
        quota: { until },
        model: world.state.model,
      },
    ];
    await page.reload();
    const model = page.getByRole("button", { name: /^Model:/ });
    await browser(model).toHaveAccessibleName("Model: Opus 5.6 Medium");
    await browser(page.getByText("100%")).toBeVisible();
    expect(world.inputs("chat.choose")).toEqual([]);
    const field = page.getByRole("textbox", { name: "Message the main agent" });
    await field.fill("Next thought");
    await page
      .getByRole("button", { name: "Use Gemini (Antigravity)", exact: true })
      .press("Enter");
    await browser(model).toHaveAccessibleName("Model: Gemini One");
    await browser(field).toHaveValue("Next thought");
    expect(world.inputs("chat.send")).toEqual([]);
  }));

test(
  "empty model search keeps the selected model and Tab skips empty reasoning",
  () =>
    withChat(1400, async (page, world) => {
      world.state.model = { agent: "claude", model: "plain", name: "Plain Model" };
      await page.reload();
      const model = page.getByRole("button", { name: "Model: Plain Model" });
      await model.press("Enter");
      const menu = page.getByRole("dialog", { name: "Model" });
      await browser(menu.getByRole("button", { name: "Plain Model", exact: true })).toBeVisible();
      const search = menu.getByRole("textbox", { name: "Search models" });
      await search.press("Enter");
      expect(world.inputs("chat.choose")).toEqual([]);
      await search.press("Tab");
      await browser(menu.getByRole("button", { name: "Favourites" })).toBeFocused();
      await page.keyboard.press("Tab");
      await browser(search).toBeFocused();
      await page.keyboard.press("Escape");
      await browser(model).toBeFocused();
    }),
  60_000,
);

test("the whole model menu can be reached on the empty page, where the message box stands in the middle", () =>
  withChat(1400, async (page) => {
    await page.setViewportSize({ width: 1300, height: 760 });
    await page.getByRole("button", { name: "New conversation" }).click();
    await browser(page.getByRole("heading", { name: "What are we working on?" })).toBeVisible();
    await page.locator(".chat-model-button").click();
    const menu = page.getByRole("dialog", { name: "Model" });
    await menu.getByRole("button", { name: "Claude", exact: true }).click({ timeout: 2000 });
    await browser(menu.locator(".chat-picker-model").first()).toBeVisible();
    // A long list, as the real agents offer.
    await menu.locator(".chat-picker-models").evaluate((element) => {
      const row = element.querySelector(".chat-picker-model");
      for (let i = 0; row && i < 12; i++) element.append(row.cloneNode(true));
    });
    await menu.getByRole("button", { name: "Favourites" }).click({ timeout: 2000 });
    const top = await page
      .locator(".chat-layout")
      .evaluate((element) => element.getBoundingClientRect().top);
    expect((await menu.boundingBox())?.y).toBeGreaterThanOrEqual(top);
  }));

test("a notice above the page doesn't push the message box off a phone's screen", () =>
  withChat(360, async (page) => {
    const send = page.getByRole("button", { name: "Send", exact: true });
    const bottom = async () => {
      const box = await page.locator(".chat-box").boundingBox();
      return box ? box.y + box.height : Number.NaN;
    };
    await browser(send).toBeVisible();
    await page.evaluate(() => {
      const notice = document.createElement("div");
      notice.id = "notice";
      notice.style.height = "90px";
      document.querySelector("#root")?.prepend(notice);
    });
    await browser.poll(bottom).toBeLessThanOrEqual(740);
    await page.setViewportSize({ width: 360, height: 420 });
    await browser.poll(bottom).toBeLessThanOrEqual(420);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.evaluate(() => document.querySelector("#notice")?.remove());
    await browser.poll(bottom).toBeGreaterThan(700);
    expect(await bottom()).toBeLessThanOrEqual(740);
  }));

test.each([390, 1400])(
  "chat runs stay with their turns and the active bar jumps to a question at %i px",
  (width) =>
    withChat(
      width,
      async (page, world) => {
        const run = id<"run">().parse("01900000-0000-7000-8000-000000000021");
        const other = id<"run">().parse("01900000-0000-7000-8000-000000000022");
        const ask = id<"ask">().parse("01900000-0000-7000-8000-000000000023");
        world.state.messages = Array.from({ length: 12 }, (_, i) => ({
          id: `message-${i}`,
          at: at + i * 1000,
          from: "person",
          via: "app",
          state: "answered",
          parts: [{ is: "text", markdown: `Message ${i}` }],
          reply: [
            {
              is: "text",
              markdown:
                i === 11
                  ? `See [the run](/runs/${run}?step=print), [unknown](/unknown), [unknown chat](/chat/nope) and [unknown run](/runs/${run}/unknown).`
                  : "The guide is ready to review.",
            },
          ],
        }));
        const runs: NonNullable<OpenConversation["runs"]> = [
          {
            id: run,
            name: "Field guide",
            message: "message-0",
            state: "running",
            steps: [
              { name: "print", state: "running" },
              { name: "pack", state: "pending" },
            ],
          },
          {
            id: other,
            name: "Route map",
            message: "message-1",
            state: "waiting",
            steps: [{ name: "review", state: "waiting_input" }],
          },
        ];
        const question = {
          id: ask,
          kind: "question",
          run: other,
          title: "Use the winter route?",
          text: "",
          basis: "1",
        } as const;
        world.state.extras = { runs, asks: [question] };
        await page.reload();
        const log = page.getByRole("region", { name: "Messages" });
        const bar = page.getByRole("region", { name: "Active runs" });
        const lines = log.getByRole("region", { name: "Live run" });
        await browser(lines).toHaveCount(2);
        expect(
          await log
            .locator(".chat-transcript > :is(.chat-turn, .chat-run)")
            .evaluateAll((items) =>
              items
                .slice(0, 5)
                .map((item) => item.querySelector(".chat-run-name, .chat-owner p")?.textContent),
            ),
        ).toEqual(["Message 0", "Field guide", "Message 1", "Route map", "Message 2"]);
        await browser(log.locator(".chat-transcript > :last-child")).toContainText("Message 11");
        await browser(bar.getByRole("button", { name: /2 runs.*Waiting for you/ })).toBeVisible();
        await bar.getByRole("button", { name: /2 runs/ }).press("Enter");
        expect(await bar.getByRole("list").getByRole("button").first().textContent()).toContain(
          "Route map",
        );
        await bar.getByRole("button", { name: /Route map/ }).press("Enter");
        await browser(log.getByRole("region", { name: /Use the winter route/ })).toBeFocused();
        const toggle = lines.first().getByRole("button", { name: /Field guide.*step 1 of 2/ });
        await toggle.press("Enter");
        await browser(toggle).toHaveAttribute("aria-expanded", "true");
        await browser(lines.first().getByText("pack · Waiting")).toBeVisible();
        expect((await toggle.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        await toggle.press("Enter");
        await browser(lines.first().getByText("pack · Waiting")).toBeHidden();
        const openQuestion = log.getByRole("region", { name: /Use the winter route/ });
        await openQuestion.evaluate(async (node) => {
          const log = node.closest(".chat-log");
          if (log)
            log.scrollTop +=
              node.getBoundingClientRect().top - log.getBoundingClientRect().top + 20;
          await new Promise((done) => requestAnimationFrame(done));
        });
        const afterQuestion = log.getByText("Message 2", { exact: true });
        const afterQuestionTop = (await afterQuestion.boundingBox())?.y ?? 0;
        world.state.extras = { runs, asks: [{ ...question, closed: true }] };
        world.changed();
        await browser(log.getByText("Use the winter route? · Closed")).toBeVisible();
        expect((await afterQuestion.boundingBox())?.y).toBeCloseTo(afterQuestionTop, 0);
        const reading = log.getByText("Message 5", { exact: true });
        await reading.evaluate(async (node) => {
          node.scrollIntoView({ block: "center" });
          await new Promise((done) => requestAnimationFrame(done));
        });
        const jump = page.getByRole("button", { name: /Jump to the newest/ });
        await browser(jump).toBeVisible();
        const top = (await reading.boundingBox())?.y;
        world.state.extras = {
          runs: runs.map((item) => ({ ...item, state: "succeeded" })),
          asks: [{ ...question, closed: true }],
        };
        world.changed();
        await browser(bar).toHaveCount(0);
        await browser(log.getByText("Use the winter route? · Closed")).toHaveCount(1);
        expect((await reading.boundingBox())?.y).toBeCloseTo(top ?? 0, 0);

        const parallel: NonNullable<OpenConversation["runs"]> = runs.map((item) =>
          item.id === other
            ? {
                ...item,
                state: "running",
                steps: [...item.steps, { name: "print", state: "running" }],
              }
            : item,
        );
        world.state.extras = { runs: parallel, asks: [question] };
        world.changed();
        await browser(
          lines
            .nth(1)
            .getByRole("button", { name: /Route map.*Running.*step 2 of 2.*Waiting for you/ }),
        ).toBeAttached();
        await bar.getByRole("button", { name: /2 runs/ }).press("Enter");
        await browser(
          bar.getByRole("button", { name: /Route map.*Running.*step 2 of 2.*Waiting for you/ }),
        ).toBeVisible();
        await log.evaluate(async (node) => {
          node.scrollTop = node.scrollHeight - node.clientHeight - 70;
          await new Promise((done) => requestAnimationFrame(done));
        });
        const last = log.getByText("Message 11", { exact: true });
        const lastTop = (await last.boundingBox())?.y ?? 0;
        world.state.extras = {
          runs: runs.map((item) => ({ ...item, state: "succeeded" })),
          asks: [{ ...question, closed: true }],
        };
        world.changed();
        await browser(bar).toHaveCount(0);
        expect((await last.boundingBox())?.y).toBeCloseTo(lastTop, 0);
        await browser(jump).toBeVisible();

        if (width === 390) {
          world.state.extras = { runs: runs.slice(0, 1) };
          world.changed();
          const box = page.getByRole("textbox", { name: "Message the main agent" });
          await box.focus();
          await page.setViewportSize({ width, height: 390 });
          await browser(bar).toBeHidden();
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
          await page.setViewportSize({ width, height: 740 });
          await box.blur();
          await browser(
            bar.getByRole("button", { name: /Field guide.*step 1 of 2/ }),
          ).toBeVisible();
          // The higher window can already show the end. Further up there is always a way back.
          await log.evaluate((node) => {
            node.scrollTop = 0;
          });
          await browser(jump).toBeVisible();
          // Measured in one go, once the page has its new height.
          await browser
            .poll(() =>
              page.evaluate(() => {
                const [newest, runs, draft] = [".chat-newest", ".chat-run-bar", ".chat-draft"].map(
                  (part) => document.querySelector(part)?.getBoundingClientRect(),
                );
                return (
                  !!newest && !!runs && !!draft && newest.top < runs.top && runs.bottom <= draft.top
                );
              }),
            )
            .toBe(true);
        }
        await jump.click();
        await browser(log.getByRole("link", { name: /^unknown/ })).toHaveCount(0);
        // A document reload would reset this value.
        await page.evaluate(() => {
          document.documentElement.dataset.chatNavigation = "same document";
        });
        await log.getByRole("link", { name: "the run" }).click();
        await browser(page).toHaveURL(new RegExp(`/runs/${run}\\?step=print$`));
        expect(await page.evaluate(() => document.documentElement.dataset.chatNavigation)).toBe(
          "same document",
        );
      },
      { colorScheme: width === 390 ? "dark" : "light" },
    ),
);

test.each([
  [320, false],
  [380, false],
  [461, false],
  [480, false],
  [500, false],
  [511, false],
  [520, false],
  [525, false],
  [530, false],
  [561, false],
  [600, false],
  [640, false],
  [701, false],
  [821, false],
  [320, true],
  [380, true],
  [461, true],
  [500, true],
  [511, true],
  [520, true],
  [525, true],
  [530, true],
  [561, true],
  [701, true],
  [780, true],
  [821, true],
  [640, true],
] as const)(
  "the phone's run bar, messages and draft fit with %i px left and queued messages %s",
  (height, queued) =>
    withChat(
      390,
      async (page, world) => {
        world.state.messages = Array.from({ length: 18 }, (_, i) => ({
          id: `message-${i}`,
          at: at + i * 1000,
          from: "person",
          via: "app",
          state: "answered",
          parts: [{ is: "text", markdown: `Message ${i}` }],
          reply: [
            {
              is: "text",
              markdown: i === 17 ? "The newest reply." : "The guide is ready to review.",
            },
          ],
        }));
        if (queued) {
          for (const i of [18, 19]) {
            world.state.messages.push({
              id: `message-${i}`,
              at: at + i * 1000,
              from: "person",
              via: "app",
              state: "waiting",
              parts: [{ is: "text", markdown: `Queued ${i}` }],
            });
          }
        }
        world.state.extras = {
          runs: [1, 2, 3].map((i) => ({
            id: id<"run">().parse(`01900000-0000-7000-8000-00000000002${i}`),
            name: `Guide ${i}`,
            message: `message-${i}`,
            state: "running",
            steps: [{ name: "print", state: "running" }],
          })),
        };
        await page.reload();
        const log = page.getByRole("region", { name: "Messages" });
        const bar = page.getByRole("region", { name: "Active runs" });
        const toggle = bar.getByRole("button", { name: "3 runs" });
        const draft = page.getByRole("textbox", { name: "Message the main agent" });
        const send = page.getByRole("button", { name: "Send", exact: true });
        const jump = page.getByRole("button", { name: /Jump to the newest/ });
        await page.setViewportSize({ width: 390, height });
        if (queued) await browser(page.getByText("Queued 18", { exact: true })).toBeVisible();
        await browser(bar).toBeVisible();
        await draft.fill(Array.from({ length: 9 }, (_, i) => `Line ${i}`).join("\n"));
        await browser(draft).toBeFocused();
        // The bar steps aside while somebody types.
        await browser(bar).toBeHidden();
        await log.evaluate((node) => {
          node.scrollTop = 0;
        });
        await browser(jump).toBeVisible();
        const messages = await log.boundingBox();
        const box = await page.locator(".chat-box").boundingBox();
        const button = await send.boundingBox();
        if (!messages || !box || !button) throw new Error("The chat controls are missing.");
        expect({
          messagesFit:
            messages.height >= (queued ? 0 : 44) && messages.y + messages.height <= box.y,
          composerFits: box.y + box.height <= height && button.y + button.height <= height,
        }).toEqual({ messagesFit: true, composerFits: true });
        await jump.tap();
        await browser(jump).toHaveCount(0);
        await browser
          .poll(() =>
            log.evaluate((node) =>
              Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop),
            ),
          )
          .toBeLessThanOrEqual(1);
        await browser(draft).toBeFocused();

        await draft.fill("");
        await draft.blur();
        // The keyboard closes with it.
        await page.setViewportSize({ width: 390, height: 740 });
        await browser(bar).toBeVisible();
        await toggle.tap();
        await browser(toggle).toHaveAttribute("aria-expanded", "true");
        const active = await bar.boundingBox();
        const below = await page.locator(".chat-box").boundingBox();
        expect((active?.y ?? 0) + (active?.height ?? 0)).toBeLessThanOrEqual(below?.y ?? 0);
        expect((below?.y ?? 0) + (below?.height ?? 0)).toBeLessThanOrEqual(740);
        const heading = await page.locator(".chat-heading").boundingBox();
        await bar.getByRole("button", { name: /Guide 1/ }).tap();
        await browser(log.getByRole("button", { name: /Guide 1/ })).toBeFocused();
        await browser(log.getByRole("button", { name: /Guide 1/ })).toBeInViewport();
        expect(await page.locator(".chat-heading").boundingBox()).toEqual(heading);
      },
      { hasTouch: true, isMobile: true },
    ),
);

const heights = [320, 380, 420, 461, 500, 511, 520, 530, 560, 600, 640, 700, 740];
test.each([
  ...heights.map((height) => [height, "middle"] as const),
  ...heights.map((height) => [height, "beginning"] as const),
])(
  "the message being read stays in place on a phone with %i px left at the %s when the last run ends",
  (height, place) =>
    withChat(
      390,
      async (page, world) => {
        world.state.messages = Array.from({ length: 18 }, (_, i) => ({
          id: `message-${i}`,
          at: at + i * 1000,
          from: "person",
          via: "app",
          state: "answered",
          parts: [{ is: "text", markdown: `Message ${i}` }],
          reply: [{ is: "text", markdown: "The guide is ready to review." }],
        }));
        const run = (state: "running" | "succeeded") => ({
          runs: [
            {
              id: id<"run">().parse("01900000-0000-7000-8000-000000000021"),
              name: "Guide",
              message: "message-1",
              state,
              steps: [{ name: "print", state }],
            },
          ],
        });
        world.state.extras = run("running");
        await page.reload();
        await page.setViewportSize({ width: 390, height });
        const log = page.getByRole("region", { name: "Messages" });
        const bar = page.getByRole("region", { name: "Active runs" });
        await browser(bar).toBeVisible();
        await page
          .getByRole("textbox", { name: "Message the main agent" })
          .fill("First line\nSecond line\nThird line\nFourth line");
        // The page follows the newest message until the layout with the keyboard has settled.
        const settled = () =>
          page.evaluate(
            () =>
              new Promise((done) =>
                setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(done)), 100),
              ),
          );
        await settled();
        await log.evaluate((node, at) => {
          node.scrollTop = at === "middle" ? node.scrollHeight / 2 : 0;
        }, place);
        await settled();
        await browser(page.getByRole("button", { name: /Jump to the newest/ })).toBeVisible();
        const seen = await log.evaluate((node) => {
          const top = node.getBoundingClientRect().top;
          const texts = [...node.querySelectorAll("*")].filter(
            (part) => /^Message \d+$/.test(part.textContent ?? "") && !part.children.length,
          );
          const first = texts.find((part) => part.getBoundingClientRect().top >= top);
          return { text: first?.textContent ?? "", y: first?.getBoundingClientRect().top ?? 0 };
        });
        expect(seen.text).not.toBe("");
        world.state.extras = run("succeeded");
        world.changed();
        await browser(bar).toHaveCount(0);
        const y = await page
          .getByText(seen.text, { exact: true })
          .evaluate((part) => part.getBoundingClientRect().top);
        expect(Math.abs(y - seen.y)).toBeLessThanOrEqual(2);
        expect(y).toBeGreaterThanOrEqual((await log.boundingBox())?.y ?? Number.POSITIVE_INFINITY);
      },
      { hasTouch: true, isMobile: true },
    ),
);

test("a run chosen in the bar moves only the messages in a low window, and a long name stays beside its arrow", () =>
  withChat(1440, async (page, world) => {
    const long = "Pocket edition without the route photographs and with a long name";
    world.state.messages = Array.from({ length: 18 }, (_, i) => ({
      id: `message-${i}`,
      at: at + i * 1000,
      from: "person",
      via: "app",
      state: "answered",
      parts: [{ is: "text", markdown: `Message ${i}` }],
      reply: [{ is: "text", markdown: "The guide is ready to review." }],
    }));
    world.state.extras = {
      runs: [
        {
          id: id<"run">().parse("01900000-0000-7000-8000-000000000021"),
          name: long,
          message: "message-1",
          state: "running",
          steps: [{ name: "print", state: "running" }],
        },
      ],
    };
    await page.setViewportSize({ width: 1440, height: 480 });
    await page.reload();
    const line = page
      .getByRole("region", { name: "Messages" })
      .getByRole("button", { name: new RegExp(long) });
    const heading = await page.locator(".chat-heading").boundingBox();
    await page
      .getByRole("region", { name: "Active runs" })
      .getByRole("button", { name: new RegExp(long) })
      .press("Enter");
    await browser(line).toBeFocused();
    await browser(line).toBeInViewport();
    expect(await page.locator(".chat-heading").boundingBox()).toEqual(heading);
    await page.setViewportSize({ width: 390, height: 740 });
    const arrow = await line.locator(".chat-run-chevron").boundingBox();
    const name = await line.locator(".chat-run-name").boundingBox();
    if (!arrow || !name) throw new Error("The run line is missing.");
    expect(name.x).toBeGreaterThan(arrow.x + arrow.width);
    expect(name.y).toBeLessThan(arrow.y + arrow.height);
    expect(name.y + name.height).toBeGreaterThan(arrow.y);
  }));

test.each([340, 432, 544, 844])(
  "a question chosen in the bar can be answered with %i px left and a long draft in the box",
  (height) =>
    withChat(
      390,
      async (page, world) => {
        const run = id<"run">().parse("01900000-0000-7000-8000-000000000021");
        world.state.messages = Array.from({ length: 18 }, (_, i) => ({
          id: `message-${i}`,
          at: at + i * 1000,
          from: "person",
          via: "app",
          state: "answered",
          parts: [{ is: "text", markdown: `Message ${i}` }],
          reply: [{ is: "text", markdown: "The guide is ready to review." }],
        }));
        world.state.extras = {
          runs: [
            {
              id: run,
              name: "Guide",
              message: "message-1",
              state: "waiting",
              steps: [{ name: "print", state: "waiting_input" }],
            },
            {
              id: id<"run">().parse("01900000-0000-7000-8000-000000000022"),
              name: "Map",
              message: "message-2",
              state: "running",
              steps: [{ name: "print", state: "running" }],
            },
          ],
          asks: [
            {
              id: id<"ask">().parse("01900000-0000-7000-8000-000000000031"),
              kind: "approval",
              run,
              title: "Print it?",
              text: "Print the winter guide?",
              basis: "1",
            },
          ],
        };
        await page.reload();
        await page.setViewportSize({ width: 390, height });
        const draft = page.getByRole("textbox", { name: "Message the main agent" });
        await draft.fill(Array.from({ length: 9 }, (_, i) => `Line ${i}`).join("\n"));
        await draft.blur();
        expect(await draft.evaluate((node) => node.scrollTop)).toBe(0);
        const log = page.getByRole("region", { name: "Messages" });
        const bar = page.getByRole("region", { name: "Active runs" });
        const toggle = bar.getByRole("button", { name: /2 runs/ });
        // The opened list floats like a menu: it moves nothing.
        const places = async () => [
          await log.boundingBox(),
          await page.locator(".chat-box").boundingBox(),
          await toggle.boundingBox(),
        ];
        // The first tap counts, also if the rows above step aside for it.
        await toggle.tap();
        await browser(toggle).toHaveAttribute("aria-expanded", "true");
        await toggle.tap();
        const before = await places();
        await toggle.tap();
        await browser(bar.getByRole("button", { name: /Map/ })).toBeInViewport({ ratio: 1 });
        expect(await places()).toEqual(before);
        await page.keyboard.press("Escape");
        await browser(toggle).toHaveAttribute("aria-expanded", "false");
        await browser(toggle).toBeFocused();
        await toggle.tap();
        await page.touchscreen.tap(12, (await log.boundingBox())?.y ?? 0);
        await browser(toggle).toHaveAttribute("aria-expanded", "false");
        await toggle.tap();
        await bar.getByRole("button", { name: /Guide/ }).tap();
        await browser(page.getByRole("button", { name: /Jump to the newest/ })).toBeHidden();
        expect((await log.boundingBox())?.height).toBeGreaterThanOrEqual(height === 340 ? 60 : 120);
        const send = await page.getByRole("button", { name: "Send", exact: true }).boundingBox();
        expect((send?.y ?? height) + (send?.height ?? 0)).toBeLessThanOrEqual(height);
        const reject = log.getByRole("button", { name: "Reject" });
        await page.keyboard.press("Tab");
        await reject.focus();
        await browser(reject).toBeInViewport({ ratio: 1 });
        // Nothing lies over it: a tap reaches the button itself.
        await reject.tap({ trial: true });
      },
      { hasTouch: true, isMobile: true },
    ),
);

test.each([
  [932, 430],
  [1440, 440],
  [390, 420],
] as const)("the first press on Approve counts in a low view of %i by %i px", (width, height) =>
  withChat(width, async (page, world) => {
    const run = id<"run">().parse("01900000-0000-7000-8000-000000000021");
    world.state.messages = [
      {
        id: "message-0",
        at,
        from: "person",
        via: "app",
        state: "answered",
        parts: [{ is: "text", markdown: "Print it." }],
        reply: [{ is: "text", markdown: "It waits for you." }],
      },
    ];
    world.state.extras = {
      runs: [
        {
          id: run,
          name: "Guide",
          message: "message-0",
          state: "waiting",
          steps: [{ name: "print", state: "waiting_input" }],
        },
        {
          id: id<"run">().parse("01900000-0000-7000-8000-000000000022"),
          name: "Map",
          message: "message-0",
          state: "running",
          steps: [{ name: "print", state: "running" }],
        },
      ],
      asks: [
        {
          id: id<"ask">().parse("01900000-0000-7000-8000-000000000031"),
          kind: "approval",
          run,
          title: "Print it?",
          text: "Print the winter guide?",
          basis: "1",
        },
      ],
    };
    await page.reload();
    await page.setViewportSize({ width, height });
    const approve = page
      .getByRole("region", { name: "Messages" })
      .getByRole("button", { name: "Approve" });
    await approve.scrollIntoViewIfNeeded();
    await approve.evaluate((node) =>
      node.addEventListener("click", () => document.body.setAttribute("data-pressed", "")),
    );
    const place = await approve.boundingBox();
    if (!place) throw new Error("Approve is missing.");
    await page.mouse.move(place.x + place.width / 2, place.y + place.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(50);
    await page.mouse.up();
    expect(await page.evaluate(() => document.body.hasAttribute("data-pressed"))).toBe(true);
  }),
);

test("the menu of runs closes with Escape and with the focus, wherever that goes", () =>
  withChat(1440, async (page, world) => {
    world.state.messages = [
      {
        id: "message-0",
        at,
        from: "person",
        via: "app",
        state: "answered",
        parts: [{ is: "text", markdown: "Print it." }],
        reply: [{ is: "text", markdown: "It runs." }],
      },
    ];
    world.state.extras = {
      runs: [1, 2].map((i) => ({
        id: id<"run">().parse(`01900000-0000-7000-8000-00000000002${i}`),
        name: `Guide ${i}`,
        message: "message-0",
        state: "running",
        steps: [{ name: "print", state: "running" }],
      })),
    };
    await page.reload();
    const toggle = page
      .getByRole("region", { name: "Active runs" })
      .getByRole("button", { name: /2 runs/ });
    await toggle.press("Enter");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
    await browser(page.getByRole("textbox", { name: "Message the main agent" })).toBeFocused();
    await browser(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await browser(toggle).toHaveAttribute("aria-expanded", "false");
    await browser(toggle).toBeFocused();
  }));
