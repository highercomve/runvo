import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserContext,
  expect as browserExpect,
  chromium,
  type Page,
} from "@playwright/test";
import { id, type RunId, type StepName } from "@runvo/core";
import { type WebSocket, WebSocketServer } from "ws";
import { realClock as clock } from "../../apps/server/src/clock";
import { serve } from "../../apps/server/src/web";
import { CSRF_HEADER, LIVE_PATH, type Topic } from "../../packages/api/src";
import { makeServices, type Services } from "../../packages/services/src";
import { buildApp } from "../design/shots";
import { fakeAgents, fakeBackend, fakeFiles, fakeLogs, fakeStore, fakeVault } from "../fakes/src";

const address = "http://localhost:8083";
const password = "a long password";
const pipelineText = `version: 1
name: Ten tabs
steps:
  - { id: example, type: script, image: alpine, run: echo hi }
`;
let pages = "";

beforeAll(async () => {
  pages = await mkdtemp(join(tmpdir(), "runvo-live-tabs-"));
  await buildApp(pages);
}, 60_000);
afterAll(() => rm(pages, { recursive: true, force: true }));

/** The real server and a real browser. `shared` holds the open WebSockets of the live line, `sse` every other live line. */
async function setUp() {
  const shared = new Set<WebSocket>();
  const upgrade = WebSocketServer.prototype.handleUpgrade;
  const spy = spyOn(WebSocketServer.prototype, "handleUpgrade").mockImplementation(function (
    this: WebSocketServer,
    request,
    socket,
    head,
    done,
  ) {
    upgrade.call(this, request, socket, head, (page) => {
      if (request.url === LIVE_PATH) {
        shared.add(page);
        page.on("close", () => shared.delete(page));
      }
      done(page);
    });
  });
  const store = fakeStore();
  const files = fakeFiles();
  const backend = fakeBackend();
  const logs = fakeLogs();
  const made = makeServices({
    store,
    files,
    backend,
    clock,
    logs,
    agents: fakeAgents,
    vault: fakeVault(),
  });
  /** What the pages asked the live service for. */
  const follows: { topics: Topic[]; after: number | undefined }[] = [];
  const services: Services = {
    ...made,
    live: {
      follow(who, topics, after) {
        follows.push({ topics, after });
        return made.live.follow(who, topics, after);
      },
    },
  };
  const start = () =>
    serve(
      { services, store, files, pages, clock, backend },
      { listener: "local", address, port: 8083, hostname: "127.0.0.1" },
    );
  let server = await start();
  const browser = await chromium.launch();
  const context = await browser.newContext();
  const sse: string[] = [];
  context.on("request", (request) => {
    if (new URL(request.url()).pathname === LIVE_PATH) sse.push(request.url());
  });
  const write = async (action: string, input: object) => {
    const me = await (await context.request.get(`${address}/api/person.me`)).json();
    const response = await context.request.post(`${address}/api/${action}`, {
      headers: { origin: address, ...(me.ok && { [CSRF_HEADER]: me.value.csrf }) },
      data: { input, request: clock.newId() },
    });
    const result = await response.json();
    expect(result.ok).toBe(true);
    return result.value;
  };
  await write("person.set_up", { code: services.people.setUpCode(), name: "Owner", password });
  return {
    shared,
    sse,
    follows,
    store,
    logs,
    browser,
    context,
    write,
    async restart(pause: number) {
      server.stop();
      await Bun.sleep(pause);
      server = await start();
    },
    async close() {
      await browser.close();
      server.stop();
      spy.mockRestore();
    },
  };
}

const stopButton = (tab: Page) => tab.getByRole("button", { name: "Stop run", exact: true });
const stopped = (tab: Page) => tab.getByText("Stopped", { exact: true }).first();
const signInButton = (tab: Page) => tab.getByRole("button", { name: "Sign in", exact: true });
const signOutButton = (tab: Page) => tab.getByRole("button", { name: "Sign out", exact: true });

async function tenTabs(context: BrowserContext, run: string, sse: string[]) {
  const tabs: Page[] = [];
  for (let i = 0; i < 10; i++) {
    const tab = await context.newPage();
    tabs.push(tab);
    try {
      await tab.goto(`${address}/runs/${run}`, { waitUntil: "domcontentloaded", timeout: 2000 });
      await browserExpect(stopButton(tab)).toBeEnabled({ timeout: 2000 });
    } catch (cause) {
      throw new Error(`Tab ${i + 1} stalled with ${sse.length} SSE requests.`, { cause });
    }
  }
  return tabs;
}

/** A tab of a browser that has no shared workers. */
async function aloneTab(context: BrowserContext) {
  const tab = await context.newPage();
  await tab.addInitScript(() => {
    Object.defineProperty(window, "SharedWorker", { value: undefined });
  });
  const show = (shown: boolean) =>
    tab.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    }, !shown);
  return { tab, show };
}

test("ten HTTP/1.1 tabs share live news and can stop a run", async () => {
  const world = await setUp();
  try {
    const { browser, context, write, sse, shared, store, logs, follows } = world;
    const project = (await write("project.save", { name: "Live" })).id;
    const pipeline = (await write("pipeline.save", { project, yaml: pipelineText })).id;
    const start = async (): Promise<RunId> =>
      (await write("start.now", { pipeline, inputs: {} })).run;
    const run = await start();

    const tabs = await tenTabs(context, run, sse);
    const [logTab, chatTab, otherLogTab] = tabs;
    const last = tabs.at(-1);
    if (!logTab || !chatTab || !otherLogTab || !last) throw new Error("Ten tabs are required.");
    expect(
      await logTab.evaluate(() =>
        performance
          .getEntriesByType("navigation")
          .filter((entry) => entry instanceof PerformanceNavigationTiming)
          .map((entry) => entry.nextHopProtocol),
      ),
    ).toEqual(["http/1.1"]);
    expect(sse).toEqual([]);
    expect(shared.size).toBe(1);

    const { tab: alone, show } = await aloneTab(context);
    await alone.goto(`${address}/runs/${run}`);
    await browserExpect(stopButton(alone)).toBeEnabled({ timeout: 2000 });
    const hidden = alone.waitForEvent("requestfailed", {
      predicate: (request) => new URL(request.url()).pathname === LIVE_PATH,
      timeout: 2000,
    });
    await show(false);
    await hidden;

    await Promise.all([
      ...tabs.map((tab) => stopped(tab).waitFor({ timeout: 2000 })),
      stopButton(last).click({ timeout: 2000 }),
    ]);
    expect(await stopped(alone).isVisible()).toBe(false);
    const resumed = alone.waitForResponse(
      (response) => new URL(response.url()).pathname === LIVE_PATH,
      { timeout: 2000 },
    );
    await show(true);
    expect(new URL((await resumed).url()).searchParams.get("after")).toMatch(/^\d+$/);
    await stopped(alone).waitFor({ timeout: 2000 });
    await alone.close();

    // A running step with a log, and a chat whose answer is being written.
    const logRun = await start();
    const execution = id<"execution">().parse(clock.newId());
    const attempt = id<"attempt">().parse(clock.newId());
    const conversation = id<"conversation">().parse(clock.newId());
    const message = clock.newId();
    await logs.create(execution);
    store.change((tx) => {
      const row = tx.table("runs").get(logRun);
      if (!row) throw new Error("The run is missing.");
      const step = "example" as StepName;
      tx.table("runs").replace(row, {
        ...row,
        state: "running",
        facts: {
          ...row.facts,
          state: "running",
          attempts: [
            {
              id: attempt,
              step,
              state: "running",
              epoch: 1,
              held: false,
              quiet: false,
              tries: 1,
            },
          ],
        },
      });
      tx.table("executions").add({
        id: execution,
        run: logRun,
        step,
        attempt,
        epoch: 1,
        generation: 1,
        position: 0,
        logOver: false,
        cleaned: false,
        begin: clock.now(),
      });
      tx.table("conversations").add({
        id: conversation,
        title: "Hello",
        request: "1",
        at: clock.now(),
      });
      tx.table("chat_messages").add({
        id: message,
        conversation,
        request: message,
        at: clock.now(),
        text: "Hello",
        via: "app",
        state: "running",
        order: "1",
      });
    });
    let position = 0;
    const logLine = async (text: string) => {
      await logs.append(execution, [{ at: 0, stream: "out", text, position }]);
      position++;
      return store.change((tx) => {
        const row = tx.table("executions").get(execution);
        if (row) tx.table("executions").replace(row, { ...row, position });
        return tx.events.add({
          at: 0,
          is: "log",
          about: { execution },
          data: { from: position - 1, to: position },
        });
      });
    };
    const replied = (...parts: string[]) =>
      store.change((tx) => {
        const row = tx.table("chat_messages").get(message);
        if (!row) throw new Error("The message is missing.");
        tx.table("chat_messages").replace(row, {
          ...row,
          activities: parts.map((text, index) => ({
            id: String(index),
            begin: 0,
            kind: "message" as const,
            status: "done" as const,
            title: text,
            result: text,
          })),
        });
        tx.events.add({
          at: 0,
          is: "reply",
          about: {},
          data: { conversation, message, index: parts.length - 1 },
        });
      });
    const lines = (tab: Page) => tab.getByRole("log").locator("span:last-child");
    const shows = (tab: Page, texts: string[]) =>
      browserExpect(lines(tab)).toHaveText(texts, { timeout: 2000 });
    const said = chatTab.getByRole("region", { name: "Messages" });
    const following = (wanted: Topic) =>
      follows.filter(({ topics }) =>
        topics.some((topic) => JSON.stringify(topic) === JSON.stringify(wanted)),
      );
    for (const tab of [logTab, otherLogTab]) await tab.goto(`${address}/runs/${logRun}`);
    await chatTab.goto(`${address}/chat?conversation=${conversation}`);
    await browserExpect
      .poll(() => [
        following({ log: execution }).length,
        following({ conversation }).length,
        shared.size,
      ])
      .toEqual([2, 1, 1]);
    for (const { topics } of following({ conversation }))
      expect(topics).not.toContainEqual({ log: execution });

    await logLine("first");
    await shows(logTab, ["first"]);
    await shows(otherLogTab, ["first"]);

    // A tab that sleeps and then closes takes nothing from the others.
    const session = await context.newCDPSession(logTab);
    await session.send("Page.setWebLifecycleState", { state: "frozen" });
    replied("Hello back");
    await said.getByText("Hello back").waitFor({ timeout: 2000 });
    await logTab.close();
    const seen = await logLine("second");
    await shows(otherLogTab, ["first", "second"]);
    expect(shared.size).toBe(1);

    // The worker crashes. What happens meanwhile comes once, after the last number.
    const cdp = await browser.newBrowserCDPSession();
    const workers = async () =>
      (await cdp.send("Target.getTargets")).targetInfos.filter(
        (target) => target.type === "shared_worker" && target.url.startsWith(address),
      );
    const [worker, extra] = await workers();
    if (!worker || extra) throw new Error("There must be one shared worker.");
    await cdp.send("Target.closeTarget", { targetId: worker.targetId });
    await logLine("third");
    replied("Hello back", "And more");
    await browserExpect(lines(otherLogTab)).toHaveText(["first", "second", "third"], {
      timeout: 4000,
    });
    await said.getByText("And more").waitFor({ timeout: 2000 });
    expect(await said.getByText("Hello back").count()).toBe(1);
    expect(following({ log: execution }).at(-1)?.after).toBeGreaterThanOrEqual(seen);
    await browserExpect.poll(() => shared.size).toBe(1);
    expect((await workers()).length).toBe(1);

    const upgrade = { connection: "upgrade", upgrade: "websocket" };
    const guest = await browser.newContext();
    const refused = await guest.request.get(`${address}${LIVE_PATH}`, {
      headers: { ...upgrade, origin: address },
    });
    expect(refused.status()).toBe(403);
    await guest.close();
    const otherOrigin = await context.request.get(`${address}${LIVE_PATH}`, {
      headers: { ...upgrade, origin: "http://127.0.0.1:8083" },
    });
    expect(otherOrigin.status()).toBe(403);
  } finally {
    await world.close();
  }
}, 60_000);

test("the tabs share one connection again after the server was away", async () => {
  const world = await setUp();
  try {
    const { context, write, sse, shared } = world;
    const project = (await write("project.save", { name: "Live" })).id;
    const pipeline = (await write("pipeline.save", { project, yaml: pipelineText })).id;
    const { run } = await write("start.now", { pipeline, inputs: {} });
    const tabs = await tenTabs(context, run, sse);
    await world.restart(3000);
    await browserExpect
      .poll(() => shared.size + sse.length, { timeout: 10_000 })
      .toBeGreaterThan(0);
    const last = tabs.at(-1);
    await last?.reload({ timeout: 2000 });
    if (last) await stopButton(last).click({ timeout: 2000 });
    await Promise.all(tabs.map((tab) => stopped(tab).waitFor({ timeout: 10_000 })));
    expect(sse).toEqual([]);
    expect(shared.size).toBe(1);
  } finally {
    await world.close();
  }
}, 60_000);

test("a sign-out reaches every tab, also after two sign-ins and a hidden tab without a line", async () => {
  const world = await setUp();
  try {
    const { context, write, shared } = world;
    await write("person.sign_out", {});
    const tabs = [await context.newPage(), await context.newPage(), await context.newPage()];
    const [first, second, third] = tabs;
    if (!first || !second || !third) throw new Error("Three tabs are required.");
    const signIn = async (tab: Page) => {
      await tab.getByLabel("Password").fill(password);
      await signInButton(tab).click();
      await signOutButton(tab).waitFor({ timeout: 2000 });
    };
    for (const tab of [first, second]) {
      await tab.goto(address);
      await signInButton(tab).waitFor({ timeout: 2000 });
    }
    await signIn(first);
    await browserExpect.poll(() => shared.size).toBe(1);
    await signIn(second);
    await third.goto(address);
    await signOutButton(third).waitFor({ timeout: 2000 });
    // The tabs are back on a connection of the second sign-in.
    await Bun.sleep(1500);
    expect(shared.size).toBe(1);
    await write("person.sign_out", {});
    await Promise.all(tabs.map((tab) => signInButton(tab).waitFor({ timeout: 2000 })));

    await signIn(first);
    const { tab: alone, show } = await aloneTab(context);
    await alone.goto(address);
    await signOutButton(alone).waitFor({ timeout: 2000 });
    await show(false);
    await signOutButton(first).click();
    await signInButton(alone).waitFor({ timeout: 2000 });
  } finally {
    await world.close();
  }
}, 60_000);
