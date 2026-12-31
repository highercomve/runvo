import { describe, expect, test } from "bun:test";
import type * as api from "@runvo/api";
import type { Client, Loaded, Watched } from "@runvo/client";
import type * as c from "@runvo/core";
import { ok, refuse } from "@runvo/core";
import {
  extractLinksFromBufferLines,
  extractTerminalLinks,
  mergeTerminalLinks,
  openActivity,
  openAgents,
  openEditor,
  openInbox,
  openRunView,
  parseSafeMarkdown,
  safeActivityKind,
  safeHref,
  simpleDiff,
} from "./index";
import type { Device } from "./interfaces";

function memoryDevice(): Device {
  const store = new Map<string, string>();
  return {
    openLink() {},
    async saveFile() {},
    async copy() {},
    remember: {
      get: (k) => store.get(k),
      set: (k, v) => {
        store.set(k, v);
      },
    },
  };
}

function makeWatch<T>(initial: Loaded<T>) {
  let value = initial;
  const listeners = new Set<() => void>();
  const watched: Watched<Loaded<T>> & { close(): void; set(next: Loaded<T>): void } = {
    now: () => value,
    changed: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() {
      listeners.clear();
    },
    set(next) {
      value = next;
      for (const fn of listeners) fn();
    },
  };
  return watched;
}

function makeFakeClient(handlers: {
  call?: (action: string, input: unknown) => Promise<c.Result<unknown>>;
  watches?: Record<string, ReturnType<typeof makeWatch<unknown>>>;
}) {
  const liveListeners = new Set<(event: api.LiveEvent) => void>();
  const calls: { action: string; input: unknown }[] = [];
  const client = {
    async call(action: string, input: unknown) {
      calls.push({ action, input });
      if (handlers.call) return handlers.call(action, input);
      return ok(null);
    },
    watch(action: string) {
      const w = handlers.watches?.[action] ?? makeWatch({ is: "loading" });
      return w;
    },
    live: {
      state: makeWatch<"connected">({
        is: "ready",
        value: "connected",
        old: false,
      }) as unknown as Watched<"connected" | "connecting" | "offline">,
      follow(_topics: api.Topic[], cb: (event: api.LiveEvent) => void) {
        liveListeners.add(cb);
        return () => liveListeners.delete(cb);
      },
    },
    transfers: {
      async download() {
        return (async function* () {})();
      },
      async downloadKnowledge() {
        return (async function* () {})();
      },
      async terminal() {
        return { type() {}, resize() {}, shown: (async function* () {})(), close() {} };
      },
    },
    session: {
      state: makeWatch<"signed_in">({
        is: "ready",
        value: "signed_in",
        old: false,
      }) as unknown as Watched<"unknown" | "signed_out" | "signed_in" | "update_needed">,
      signIn: async () => ok(null),
      signOut: async () => ok(null),
    },
  } as unknown as Client;
  return {
    client,
    calls,
    emit(event: api.LiveEvent) {
      for (const fn of liveListeners) fn(event);
    },
  };
}

describe("safe markdown, diff, and terminal links", () => {
  test("safeHref allows only http, https, and mailto", () => {
    expect(safeHref("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHref("http://localhost:3000")).toBe("http://localhost:3000");
    expect(safeHref("mailto:test@example.com")).toBe("mailto:test@example.com");
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("data:text/html,<script>alert(1)</script>")).toBeUndefined();
  });

  test("parseSafeMarkdown strips remote images, blocks javascript links, keeps raw HTML as text", () => {
    const blocks = parseSafeMarkdown(
      "Hello <script>x()</script>\n\n![cat](https://evil.example/c.png) [click](javascript:alert(1)) [docs](https://runvo.dev/docs)",
    );
    expect(blocks.length).toBe(2);
    const first = blocks[0];
    expect(first?.kind).toBe("paragraph");
    if (first?.kind === "paragraph") {
      expect(first.parts[0]).toEqual({ kind: "text", text: "Hello <script>x()</script>" });
    }
    const second = blocks[1];
    expect(second?.kind).toBe("paragraph");
    if (second?.kind === "paragraph") {
      expect(
        second.parts.some((p) => p.kind === "link" && p.href === "https://runvo.dev/docs"),
      ).toBe(true);
      expect(second.parts.some((p) => p.kind === "link" && p.href.includes("javascript"))).toBe(
        false,
      );
      expect(second.parts.some((p) => p.kind === "text" && p.text.includes("[image: cat]"))).toBe(
        true,
      );
    }
  });

  test("simpleDiff marks added, removed, and unchanged lines", () => {
    expect(simpleDiff("", "name: New", 400, true)).toEqual([{ kind: "add", text: "name: New" }]);
    expect(simpleDiff("a\n\nb", "a\nx\nb", 400, true)).toContainEqual({ kind: "remove", text: "" });
    const diff = simpleDiff("a\nb\nc", "a\nB\nc\nd");
    expect(diff).toEqual([
      { kind: "same", text: "a" },
      { kind: "remove", text: "b" },
      { kind: "add", text: "B" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
  });

  test("extractTerminalLinks strips ANSI codes and deduplicates URLs", () => {
    const urls = extractTerminalLinks(
      "Open \x1b[34mhttps://auth.example.com/login?x=1\x1b[0m and again https://auth.example.com/login?x=1.",
    );
    expect(urls).toEqual(["https://auth.example.com/login?x=1"]);
  });

  test("parseInlineMarkdown reveals hidden chars in href and refuses to open a mismatched link", () => {
    const hidden = "https://good.example/\u202Eevil";
    const blocks = parseSafeMarkdown(`[safe](${hidden})`);
    const first = blocks[0];
    expect(first?.kind).toBe("paragraph");
    if (first?.kind === "paragraph") {
      // Must NOT produce an openable link whose href differs from the shown text.
      expect(first.parts.some((p) => p.kind === "link")).toBe(false);
      const text = first.parts.map((p) => (p.kind === "text" ? p.text : "")).join("");
      expect(text).toContain("[U+202E]");
    }
  });

  test("parseInlineMarkdown keeps real href for a link whose label looks like another address", () => {
    const blocks = parseSafeMarkdown("[https://bank.example](https://evil.example/login)");
    const first = blocks[0];
    expect(first?.kind).toBe("paragraph");
    if (first?.kind === "paragraph") {
      expect(first.parts).toEqual([
        { kind: "link", label: "https://bank.example", href: "https://evil.example/login" },
      ]);
    }
  });

  test("mergeTerminalLinks replaces shorter prefixes and keeps only the newest two", () => {
    let links: string[] = [];
    links = mergeTerminalLinks(links, ["https://auth.example.com/lo"]);
    links = mergeTerminalLinks(links, ["https://auth.example.com/login?state=abc"]);
    expect(links).toEqual(["https://auth.example.com/login?state=abc"]);
    links = mergeTerminalLinks(links, [
      "https://second.example.com/a",
      "https://third.example.com/b",
    ]);
    expect(links).toEqual(["https://second.example.com/a", "https://third.example.com/b"]);
  });

  test("extractLinksFromBufferLines joins wrapped and full-width hard-broken 450-char links", () => {
    const longUrl = `https://claude.ai/oauth/authorize?${"x".repeat(416)}`;
    expect(longUrl.length).toBe(450);
    // Wrapped by terminal
    const wrapped = [
      { text: longUrl.slice(0, 80), isWrapped: false, full: true },
      { text: longUrl.slice(80, 160), isWrapped: true, full: true },
      { text: longUrl.slice(160), isWrapped: true, full: false },
    ];
    expect(extractLinksFromBufferLines(wrapped)).toEqual([longUrl]);
    // Hard-broken by CLI with \r\n at width
    const hardBroken = [
      { text: longUrl.slice(0, 80), isWrapped: false, full: true },
      { text: longUrl.slice(80, 160), isWrapped: false, full: true },
      { text: longUrl.slice(160, 240), isWrapped: false, full: true },
      { text: longUrl.slice(240, 320), isWrapped: false, full: true },
      { text: longUrl.slice(320, 400), isWrapped: false, full: true },
      { text: longUrl.slice(400), isWrapped: false, full: false },
    ];
    expect(extractLinksFromBufferLines(hardBroken)).toEqual([longUrl]);
  });

  test("safeActivityKind maps unknown strings to unknown", () => {
    expect(safeActivityKind("command")).toBe("command");
    expect(safeActivityKind("brand_new_future_kind")).toBe("unknown");
    expect(safeActivityKind(123)).toBe("unknown");
  });
});

describe("openActivity", () => {
  const attempt = "01900000-0000-7000-8000-000000000300" as c.AttemptId;

  test("nests by parent, handles live updates, filters, search, and unknown kinds", async () => {
    const pages: Record<string, api.Page<c.Activity>> = {
      start: {
        items: [
          { id: "p1", kind: "subagent", status: "running", title: "Review PR", begin: 1000 },
          {
            id: "c1",
            parent: "p1",
            kind: "command",
            status: "done",
            title: "Run tests",
            begin: 1010,
            end: 1050,
            input: { command: "bun test" },
          },
          {
            id: "e1",
            kind: "error",
            status: "failed",
            title: "Boom",
            begin: 1060,
            result: "failed",
          },
        ],
        next: "p2",
      },
      p2: {
        items: [
          {
            id: "u1",
            kind: "future_kind" as c.ActivityKind,
            status: "done",
            title: "Weird",
            begin: 1070,
          },
        ],
      },
    };
    const fake = makeFakeClient({
      call: async (action, input) => {
        if (action === "run.activity") {
          const cursor = (input as { next?: string }).next ?? "start";
          return ok(pages[cursor] ?? { items: [] });
        }
        return ok(null);
      },
    });
    const screen = openActivity(fake.client, memoryDevice(), attempt);
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.now().items.map((i) => [i.activity.id, i.depth])).toEqual([
      ["p1", 0],
      ["c1", 1],
      ["e1", 0],
      ["u1", 0],
    ]);
    expect(screen.now().items.find((i) => i.activity.id === "u1")?.activity.kind).toBe("unknown");

    // Live update modifies existing item instead of duplicating.
    fake.emit({
      number: 1,
      is: "activity",
      attempt,
      activity: {
        id: "p1",
        kind: "subagent",
        status: "done",
        title: "Review PR",
        begin: 1000,
        end: 2000,
      },
    });
    expect(screen.now().total).toBe(4);
    expect(screen.now().items.find((i) => i.activity.id === "p1")?.activity.status).toBe("done");

    screen.errorsOnly(true);
    expect(screen.now().items.map((i) => i.activity.id)).toEqual(["e1"]);

    screen.errorsOnly(false);
    screen.show(["command"]);
    expect(screen.now().items.map((i) => i.activity.id)).toEqual(["c1"]);

    screen.show(undefined);
    screen.search("bun test");
    expect(screen.now().items.map((i) => i.activity.id)).toEqual(["c1"]);

    screen.toggle("c1");
    expect(screen.now().items[0]?.open).toBe(true);
    screen.close();
  });

  test("what is too large to be here is found by the server and loaded when it is opened", async () => {
    const large = {
      id: "big",
      kind: "command",
      status: "done",
      title: "cat big",
      begin: 1000,
    } as const;
    const fake = makeFakeClient({
      call: async (action, input) => {
        if (action !== "run.activity") return ok(null);
        const { words, one, next } = input as { words?: string; one?: string; next?: string };
        if (one) return ok({ items: one === "big" ? [{ ...large, result: "the needle" }] : [] });
        // A page can be empty and still have one after it.
        if (words)
          return ok(
            next
              ? { items: words === "needle" ? [{ ...large, held: 30_000 }] : [] }
              : { items: [], next: "p2" },
          );
        return ok({
          items: [
            { ...large, held: 30_000 },
            { id: "small", kind: "command", status: "done", title: "ls", begin: 1001 },
          ],
        });
      },
    });
    const screen = openActivity(fake.client, memoryDevice(), attempt);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.now()).toMatchObject({
      filtering: false,
      items: [{ held: 30_000 }, { activity: { id: "small" } }],
    });
    screen.search("needle");
    await new Promise((r) => setTimeout(r, 400));
    expect(screen.now()).toMatchObject({
      filtering: true,
      items: [{ activity: { id: "big" }, held: 30_000 }],
    });
    screen.search("nothing");
    await new Promise((r) => setTimeout(r, 400));
    expect(screen.now().items).toEqual([]);
    expect(await screen.whole("big")).toMatchObject({ ok: true, value: { result: "the needle" } });
    expect(await screen.whole("gone")).toMatchObject({ ok: false });
    // Once it is small again, all of it is here.
    fake.emit({ number: 1, is: "activity", attempt, activity: { ...large, result: "short" } });
    screen.search("");
    expect(screen.now().items[0]).not.toHaveProperty("held");
    screen.close();
  });

  test("handles 5000 items quickly", async () => {
    const items: c.Activity[] = Array.from({ length: 5000 }, (_, i) => ({
      id: `a${i}`,
      kind: i % 5 === 0 ? "command" : "tool_call",
      status: i % 100 === 0 ? "failed" : "done",
      title: `Item ${i}`,
      begin: 1000 + i,
    }));
    const fake = makeFakeClient({
      call: async () => ok({ items }),
    });
    const screen = openActivity(fake.client, memoryDevice(), attempt);
    const t0 = performance.now();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.now().total).toBe(5000);
    screen.search("Item 4999");
    expect(screen.now().items.length).toBe(1);
    expect(performance.now() - t0).toBeLessThan(1000);
    screen.close();
  });
});

describe("openInbox", () => {
  const askId = "01900000-0000-7000-8000-000000000400" as c.AskId;
  const ask: api.Ask = {
    id: askId,
    kind: "question",
    title: "Pick a target",
    text: "Which environment?",
    choices: ["staging", "prod"],
    basis: "b1",
  };

  test("persists draft across reload and handles stale answer error", async () => {
    const device = memoryDevice();
    const watch = makeWatch<api.Page<api.Ask>>({
      is: "ready",
      value: { items: [ask] },
      old: false,
    });
    const fake = makeFakeClient({
      watches: { "inbox.list": watch as ReturnType<typeof makeWatch<unknown>> },
      call: async (action) => {
        if (action === "inbox.answer") return refuse("changed_meanwhile", "Already answered.");
        return ok({ items: [] });
      },
    });
    const s1 = openInbox(fake.client, device);
    s1.type("deploy to staging");
    s1.close();

    // Reopen simulates page reload with same Device storage.
    const s2 = openInbox(fake.client, device);
    expect(s2.now().draft).toBe("deploy to staging");

    const res = await s2.answer();
    expect(res.ok).toBe(false);
    expect(s2.now().notice).toContain("already answered");
    expect(fake.calls.some((c) => c.action === "inbox.list")).toBe(true);
    s2.close();
  });
});

describe("openAgents", () => {
  const login = "01900000-0000-7000-8000-000000000500" as c.LoginId;

  test("loads models for ready agent, supports askAgain, accept, and signOut", async () => {
    const watch = makeWatch<api.AgentView[]>({
      is: "ready",
      value: [
        {
          login,
          agent: "claude",
          name: "Claude",
          account: "a@b.test",
          state: "ready",
          slots: 4,
          working: 1,
        },
      ],
      old: false,
    });
    const accepted: unknown[] = [];
    const fake = makeFakeClient({
      watches: { "agent.list": watch as ReturnType<typeof makeWatch<unknown>> },
      call: async (action, input) => {
        if (action === "agent.choices")
          return ok({
            models: [{ id: "m1", name: "Model One", efforts: ["low", "high"] }],
            at: 1000,
          });
        if (action === "agent.sign_in") return ok({ terminal: "t1" });
        if (action === "agent.accept") accepted.push(input);
        return ok(null);
      },
    });
    const screen = openAgents(fake.client);
    watch.set({
      is: "ready",
      value: [
        {
          login,
          agent: "claude",
          name: "Claude",
          account: "a@b.test",
          state: "ready",
          slots: 4,
          working: 1,
        },
      ],
      old: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.now().models[login]?.is).toBe("ready");

    await screen.askUsage(login);
    expect(
      fake.calls.filter(({ action }) => action === "agent.refresh_usage").map(({ input }) => input),
    ).toEqual([
      { login, refresh: "stale" },
      { login, refresh: "now" },
    ]);

    await screen.loadModels(login, true);
    expect(
      fake.calls.some(
        (c) =>
          c.action === "agent.choices" && (c.input as { askAgain?: boolean }).askAgain === true,
      ),
    ).toBe(true);

    const signInRes = await screen.signIn("claude", login);
    expect(signInRes.ok && signInRes.value.terminal).toBe("t1");
    const candidate = "01900000-0000-7000-8000-000000000501" as c.ExecutionId;
    await screen.accept(login, candidate, true);
    expect(accepted).toEqual([{ login, candidate, accept: true }]);
    await screen.signOut(login);
    expect(screen.now().models[login]).toBeUndefined();
    screen.close();
  });
});

describe("openRunView sendAgain", () => {
  test("forwards sendAgain flag when pressing resume button", async () => {
    const runId = "01900000-0000-7000-8000-000000000600" as c.RunId;
    const run: api.RunView = {
      id: runId,
      pipeline: "01900000-0000-7000-8000-000000000601" as c.PipelineId,
      name: "Agent Run",
      state: "interrupted",
      startedBy: "Sam",
      project: "01900000-0000-7000-8000-000000000100" as c.ProjectId,
      progress: [],
      begin: 1000,
      trust: "trusted",
      version: 1,
      compiled: {
        pipeline: { steps: [{ id: "work" as c.StepName, type: "agent" }] },
        steps: [{ step: { id: "work" as c.StepName, type: "agent" } }],
      },
      inputs: {},
      steps: [
        {
          name: "work" as c.StepName,
          state: "lost",
          continuedAnyway: false,
          inDoubt: [{ kind: "answer" }],
          executions: [],
        },
      ],
      buttons: [{ name: "resume_step", step: "work" as c.StepName, runsAgain: [] }],
      basis: "b42",
    };
    const watch = makeWatch<api.RunView>({ is: "ready", value: run, old: false });
    const fake = makeFakeClient({
      watches: { "run.get": watch as ReturnType<typeof makeWatch<unknown>> },
      call: async () => ok(run),
    });
    const screen = openRunView(fake.client, memoryDevice(), runId);
    const btn = run.buttons[0];
    if (btn) screen.press(btn, run.basis, true);
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.calls).toContainEqual({
      action: "run.press",
      input: { id: runId, button: "resume_step", step: "work", basis: "b42", sendAgain: true },
    });
    screen.close();
  });
});

describe("openEditor AgentView", () => {
  test("uses CLI human name and notes non-ready agent state", async () => {
    const login = "01900000-0000-7000-8000-000000000700" as c.LoginId;
    const fake = makeFakeClient({
      call: async (action) => {
        if (action === "agent.list") {
          return ok([
            {
              login,
              agent: "claude",
              name: "Claude Code",
              state: "signed_out",
              slots: 4,
              working: 0,
            },
          ]);
        }
        return ok(null);
      },
    });
    const editor = openEditor(fake.client, memoryDevice(), {
      project: "01900000-0000-7000-8000-000000000701" as c.ProjectId,
      yaml: `version: 1\nname: Test\nsteps:\n  - id: ask\n    type: agent\n    agent: claude\n    prompt: hi\n`,
    });
    editor.pick("ask" as c.StepName);
    await new Promise((r) => setTimeout(r, 30));
    const agentField = editor.now().fields.find((f) => f.name === "agent");
    expect(agentField?.kind).toBe("choice");
    if (agentField?.kind === "choice" && agentField.choices.is === "ready") {
      expect(agentField.choices.value[0]?.name).toBe("Claude Code (not signed in)");
      expect(agentField.choices.value[0]?.description).toBe("Not signed in");
    }
    editor.close();
  });
});
