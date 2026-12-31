import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { shots } from "./shots";

setDefaultTimeout(45_000);

const distDir = join(import.meta.dir, "../dist");
const p1 = "01900000-0000-7000-8000-000000000001";
const pipe1 = "01900000-0000-7000-8000-000000000010";
const run1 = "01900000-0000-7000-8000-000000000100";
const attempt1 = "01900000-0000-7000-8000-000000000200";
const attempt5k = "01900000-0000-7000-8000-000000000299";
const askQ = "01900000-0000-7000-8000-000000000301";
const askP = "01900000-0000-7000-8000-000000000302";
const askW = "01900000-0000-7000-8000-000000000303";
const askF = "01900000-0000-7000-8000-000000000304";
const login1 = "01900000-0000-7000-8000-000000000401";
const login2 = "01900000-0000-7000-8000-000000000402";

/**
 * The same rules for the browser as from the real server. They have hidden the terminal's styles
 * before.
 */
const security =
  /"content-security-policy":\s*"([^"]+)"/.exec(
    await Bun.file(join(import.meta.dir, "../../server/src/web.ts")).text(),
  )?.[1] ?? "";

const mime = (path: string) => {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".webmanifest")) return "application/manifest+json";
  return "application/octet-stream";
};

async function assertNoOverlapOrOverflow(page: import("@playwright/test").Page, label: string) {
  const result = await page.evaluate(() => {
    const overflow =
      document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
    const header = document.querySelector("header");
    const logo = header?.querySelector('button[aria-label="Runvo home"]')?.getBoundingClientRect();
    let headerOverlap = false;
    if (header && logo) {
      const hRect = header.getBoundingClientRect();
      if (logo.left < hRect.left - 1 || logo.right > hRect.right + 1) headerOverlap = true;
      for (const el of header.querySelectorAll("button, a")) {
        if (el.getAttribute("aria-label") === "Runvo home") continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (
          r.left < logo.right - 1 &&
          r.right > logo.left + 1 &&
          r.top < logo.bottom - 1 &&
          r.bottom > logo.top + 1
        ) {
          headerOverlap = true;
        }
        if (r.right > hRect.right + 1) headerOverlap = true;
      }
    }
    return {
      overflow,
      headerOverlap,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    };
  });
  expect(result, `${label} overflow/header check`).toEqual({
    overflow: false,
    headerOverlap: false,
    scrollWidth: result.scrollWidth,
    clientWidth: result.clientWidth,
  });
}

async function assertActivityRowsTouch(page: import("@playwright/test").Page, label: string) {
  const gaps = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-activity-row]")]
      .map((el) => ({ id: el.getAttribute("data-activity-row"), rect: el.getBoundingClientRect() }))
      .sort((a, b) => a.rect.top - b.rect.top);
    const bad: { a: string | null; b: string | null; gap: number }[] = [];
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1];
      const curr = rows[i];
      if (!prev || !curr) continue;
      const gap = Math.round(curr.rect.top - prev.rect.bottom);
      if (Math.abs(gap) > 2) bad.push({ a: prev.id, b: curr.id, gap });
    }
    return bad;
  });
  expect(gaps, `${label} gaps`).toEqual([]);
}

test("agent activity, inbox, unclear resume, agents, and terminal sign-in on wide and narrow screens", async () => {
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 400) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const longUrl = `https://claude.ai/oauth/authorize?code_challenge=${"a".repeat(400)}`;
  expect(longUrl.length).toBeGreaterThan(440);

  let asks = [
    {
      id: askQ,
      run: run1,
      step: "work",
      kind: "question",
      title: "Which target?",
      text: "Pick one.",
      choices: ["staging", "prod"],
      basis: "b1",
    },
    {
      id: askP,
      run: run1,
      step: "work",
      kind: "permission",
      title: "Run npm test?",
      text: "Needs permission.",
      basis: "b2",
    },
    {
      id: askW,
      run: run1,
      step: "work",
      kind: "work_limit",
      title: "Tool call limit reached",
      text: "Used 500 of 500.",
      basis: "b3",
    },
    {
      id: askF,
      run: run1,
      step: "work",
      kind: "finish",
      title: "Ready to finish?",
      text: "Write again or finish.",
      basis: "b4",
    },
  ];
  let agents = [
    {
      login: login1,
      agent: "claude",
      name: "Claude Code",
      account: "sam@example.com",
      state: "ready",
      slots: 4,
      working: 1,
    },
    {
      login: login2,
      agent: "codex",
      name: "Codex",
      account: "old@example.com",
      state: "other_account",
      newAccount: "new@example.com",
      candidate: "01900000-0000-7000-8000-000000000777",
      slots: 2,
      working: 0,
    },
  ];

  const activities = [
    {
      id: "a1",
      kind: "message",
      status: "done",
      title: "Summary",
      begin: Date.now() - 8000,
      end: Date.now() - 7000,
      result:
        "Done with **tests** and [docs](https://runvo.dev/docs), [mail](mailto:team@runvo.dev). ![x](https://evil.example/a.png)",
    },
    {
      id: "a2",
      kind: "subagent",
      status: "done",
      title: "Check diff",
      begin: Date.now() - 6000,
      end: Date.now() - 4000,
    },
    {
      id: "a3",
      parent: "a2",
      kind: "command",
      status: "done",
      title: "bun test",
      begin: Date.now() - 5500,
      end: Date.now() - 4500,
      input: { command: "bun test" },
      result: { stdout: "all green", exitCode: 0 },
    },
    {
      id: "a4",
      parent: "a2",
      kind: "file_edit",
      status: "done",
      title: "Edit app.ts",
      begin: Date.now() - 4400,
      end: Date.now() - 4100,
      input: {
        path: "app.ts",
        old: "const a = 1;\nconst b = 2;",
        new: "const a = 2;\nconst b = 3;\nconst c = 4;",
      },
    },
    {
      id: "a5",
      kind: "future_unknown",
      status: "done",
      title: "Unknown event",
      begin: Date.now() - 3000,
      end: Date.now() - 2900,
    },
    {
      id: "a6",
      kind: "error",
      status: "failed",
      title: "Flaky call",
      begin: Date.now() - 2000,
      end: Date.now() - 1900,
      result: "timed out",
    },
  ];

  const activities5k = Array.from({ length: 5000 }, (_, i) => ({
    id: `m${i}`,
    kind: i % 5 === 0 ? "command" : "tool_call",
    status: i % 100 === 0 ? "failed" : "done",
    title: `Step item ${i}`,
    begin: Date.now() - 10_000 + i,
    end: Date.now() - 9_900 + i,
    input: { command: `echo ${i}` },
  }));

  const answer = `deploy to staging

${"x".repeat(250)}
Final answer line.`;
  const makeRunView = (attempt: string) => ({
    id: run1,
    pipeline: pipe1,
    name: "Agent Run",
    state: "interrupted",
    startedBy: "Sam",
    begin: Date.now() - 20_000,
    trust: "trusted",
    version: 1,
    compiled: {
      pipeline: {
        version: 1,
        name: "Agent Run",
        steps: [{ id: "work", type: "agent", prompt: "Fix the bug" }],
      },
      steps: [{ step: { id: "work", type: "agent", prompt: "Fix the bug" }, after: [] }],
    },
    inputs: {},
    steps: [
      {
        name: "work",
        attempt,
        state: "lost",
        model: "claude-sonnet-4",
        skills: ["review", "notes"],
        calls: 12,
        callLimit: 500,
        inDoubt: [{ kind: "answer" }],
        continuedAnyway: false,
        executions: [],
      },
    ],
    buttons: [{ name: "resume_step", step: "work", runsAgain: [] }],
    basis: "r1",
  });

  const usageRefreshes: string[] = [];
  const usageAt = Date.now() - 5 * 60_000;
  const usageReset = Date.now() + 179 * 60_000;
  let termHits = 0;
  let use5k = false;
  let quotaWait: "retry" | "expire" | "question" | "model" | undefined;
  let quotaPress: unknown;
  let quotaAnswer: unknown;
  const quotaUntil = Date.parse("2030-01-10T09:00:00Z");
  let termMode: "wrapped" | "hard" | "reconnect" = "wrapped";
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/terminals/")) {
        if (srv.upgrade(req)) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      if (url.pathname === "/api/live") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        let input: unknown = {};
        if (req.method === "POST") {
          const body = (await req.json()) as { input?: unknown };
          input = body.input;
        } else if (url.searchParams.get("input")) {
          input = JSON.parse(url.searchParams.get("input") ?? "{}");
        }
        if (action === "system.status")
          return ok({
            version: "0.1.0",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            problems: [],
            recoveryConfirmed: true,
          });
        if (action === "person.me")
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "web",
            csrf: "csrf",
          });
        if (action === "project.list")
          return ok([{ id: p1, name: "Website", paused: false, running: 1, asks: asks.length }]);
        if (action === "pipeline.get")
          return ok({
            id: pipe1,
            project: p1,
            name: "Agent Run",
            on: true,
            version: 1,
            yaml: "",
            images: [],
            savedInputs: [],
          });
        if (action === "run.get") {
          const run = makeRunView(use5k ? attempt5k : attempt1);
          if (!quotaWait) return ok(run);
          return ok({
            ...run,
            state: "waiting",
            steps: run.steps.map(({ inDoubt: _, ...step }) => ({
              ...step,
              state: "waiting_input",
              ...((quotaWait === "retry" || quotaWait === "model") && { quotaUntil }),
              ...(quotaWait === "model" && {
                modelPick: { reasons: ["Claude (opus): 95% used, left out"] },
              }),
              ...(quotaWait === "expire" && { quotaExpiresAt: quotaUntil }),
              ...(quotaWait === "question"
                ? {
                    waitsFor: [{ kind: "work_limit", ask: askW }],
                    reason: "The usage limit was reached 5 times without a finished turn.",
                  }
                : { reason: "The usage limit is reached. You've hit your 5-hour limit" }),
            })),
            buttons:
              quotaWait === "question" ? [] : [{ name: "try_now", step: "work", runsAgain: [] }],
            basis: "quota-1",
          });
        }
        if (action === "run.given")
          return ok({
            type: "agent",
            text: {
              state: "recorded",
              prompt: "Fix the bug",
              messages: [{ id: "answer", kind: "answer", text: answer, inDoubt: true }],
            },
          });
        if (action === "run.files") return ok([]);
        if (action === "run.activity") {
          const attempt = (input as { attempt?: string }).attempt;
          return ok({ items: attempt === attempt5k ? activities5k : activities });
        }
        if (action === "inbox.list") return ok({ items: asks });
        if (
          action === "inbox.answer" ||
          action === "inbox.permit" ||
          action === "inbox.allow_more_work" ||
          action === "inbox.finish"
        ) {
          const id = (input as { id?: string }).id;
          if (action === "inbox.allow_more_work" && id === askW) quotaAnswer = input;
          asks = asks.filter((a) => a.id !== id);
          return ok(null);
        }
        if (action === "run.press") {
          if (quotaWait) {
            quotaPress = input;
            return refuse(
              "changed_meanwhile",
              "The run changed. Check it again before choosing an action.",
              409,
            );
          }
          return ok(makeRunView(attempt1));
        }
        if (action === "agent.list") return ok(agents);
        if (action === "agent.refresh_usage") {
          const { refresh } = input as { refresh: string };
          usageRefreshes.push(refresh);
          return ok(null);
        }
        if (action === "agent.usage") {
          return ok({
            at: usageAt,
            checking: false,
            failed: true,
            windows: [
              { name: "Session", used: 13.900000000000006, counts: "all", resetsAt: usageReset },
              { name: "Week", used: 90, counts: ["Fable"] },
              { name: "Previous window", counts: "all", resetsAt: usageAt },
            ],
          });
        }
        if (action === "agent.choices") {
          return ok({
            models: [
              {
                id: "model-alpha",
                name: "Model Alpha",
                description: "Fast model",
                efforts: ["low", "high"],
              },
            ],
            at: Date.now(),
          });
        }
        if (action === "agent.accept") {
          const { login, candidate, accept } = input as {
            login: string;
            candidate: string;
            accept: boolean;
          };
          if (candidate !== "01900000-0000-7000-8000-000000000777")
            return refuse("changed_meanwhile", "This sign-in was replaced by a newer one.");
          agents = agents.map((a) =>
            a.login === login
              ? { ...a, state: "ready", account: accept ? (a.newAccount ?? a.account) : a.account }
              : a,
          );
          return ok(null);
        }
        if (action === "agent.sign_in") return ok({ terminal: "term-1" });
        if (action === "agent.sign_out") return ok(null);
        return refuse("unavailable", `${action} not mocked`, 503);
      }
      const filePath =
        url.pathname.startsWith("/assets/") || url.pathname.includes(".")
          ? join(distDir, url.pathname)
          : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists())
        return new Response(file, {
          headers: { "content-type": mime(filePath), "content-security-policy": security },
        });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": security,
        },
      });
    },
    websocket: {
      open(ws) {
        termHits += 1;
        const enc = new TextEncoder();
        if (termMode === "reconnect") {
          if (termHits === 1) {
            ws.send(enc.encode("First screen\r\n"));
            setTimeout(() => ws.close(1006, "dropped"), 150);
          } else {
            ws.send(enc.encode("Replayed screen\r\n"));
            setTimeout(() => ws.close(1000, "done"), 200);
          }
          return;
        }
        // Send the 450-char URL in cut chunks.
        const sendChunks = (payload: string) => {
          const step = 37;
          let i = 0;
          const sendNext = () => {
            if (i >= payload.length) {
              setTimeout(() => ws.close(1000, "done"), 150);
              return;
            }
            ws.send(enc.encode(payload.slice(i, i + step)));
            i += step;
            setTimeout(sendNext, 15);
          };
          sendNext();
        };
        if (termMode === "wrapped") {
          sendChunks(`${longUrl}\r\n`);
        } else {
          // Hard-break every 80 cols with \r\n (like a CLI doing manual wrap).
          const parts: string[] = [];
          for (let i = 0; i < longUrl.length; i += 80) parts.push(longUrl.slice(i, i + 80));
          sendChunks(`${parts.join("\r\n")}\r\n`);
        }
      },
      message() {},
    },
  });

  const browser = await chromium.launch();
  try {
    for (const width of [2560, 1400, 1200, 390, 360]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();

      // 1. Run page with Activity view + inDoubt + NO wide resume_step button
      use5k = false;
      await page.goto(`${server.url}runs/${run1}`);
      await page.getByText("claude-sonnet-4").waitFor();
      await page.getByText("12 of 500").waitFor();
      await page.getByText("Skills review, notes", { exact: true }).waitFor();
      await page.getByText("What may already have happened").waitFor();
      await page.getByText("Final answer line.").waitFor();
      await page.getByText("Send my answer again").waitFor();
      await page.getByText("Go on without it").waitFor();
      expect(await page.getByRole("button", { name: /^Resume work$/i }).count()).toBe(0);
      await assertNoOverlapOrOverflow(page, `run-${width}`);

      if (width === 1200) {
        const searchBox = await page.getByLabel("Search activity").boundingBox();
        expect(searchBox?.width ?? 0).toBeGreaterThan(200);
      }

      if (width === 2560) {
        const list = await page.getByLabel("Activity list").boundingBox();
        expect(list?.width ?? 0).toBeGreaterThan(1900);
      }

      await page.getByLabel("Activity list").getByText("tests", { exact: true }).waitFor();
      expect(
        await page
          .getByLabel("Activity list")
          .getByRole("link", { name: "mail" })
          .getAttribute("href"),
      ).toBe("mailto:team@runvo.dev");
      await page.getByRole("button", { name: /asked 1 helper/i }).click();
      await page.getByRole("button", { name: /Check diff/ }).click();
      await page.getByRole("button", { name: /changed 1 file/ }).click();
      await page.getByRole("button", { name: /Changed app\.ts/ }).click();
      await page.getByText("const c = 4;").waitFor();
      await page.waitForTimeout(80);
      await assertActivityRowsTouch(page, `run-opened-${width}`);
      if (width !== 360)
        await page.screenshot({ path: join(shots, `a5-run-${width}.png`), fullPage: true });

      // 2. Inbox page
      await page.goto(`${server.url}inbox`);
      await page.getByRole("heading", { name: "Inbox" }).waitFor();
      await page.getByText("Which target?").waitFor();
      await assertNoOverlapOrOverflow(page, `inbox-${width}`);
      if (width !== 360)
        await page.screenshot({ path: join(shots, `a5-inbox-${width}.png`), fullPage: true });

      // 3. Agents page
      await page.goto(`${server.url}agents`);
      await page.getByRole("heading", { name: "Agents" }).waitFor();
      await page.getByText("Claude Code").waitFor();
      await page.getByText("Model Alpha").waitFor();
      await page.getByText("Other account").waitFor();
      const usage = page.getByRole("region", { name: "Subscription usage" });
      await usage.getByText("13.9% used", { exact: true }).waitFor();
      await usage.getByText("90% used", { exact: true }).waitFor();
      await usage.getByText("Nearly used up").waitFor();
      await usage.getByText("Fable").waitFor();
      await usage.getByText("Usage unknown").waitFor();
      await usage.getByText("The latest check failed.").waitFor();
      await usage.getByText("Asked 5 min ago").waitFor();
      const reset = usage.getByText("Resets in 3 h");
      expect(await reset.getAttribute("datetime")).toBe(new Date(usageReset).toISOString());
      expect(await reset.getAttribute("title")).toBeTruthy();
      if (width === 360 || width === 1400) {
        for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme });
          await assertNoOverlapOrOverflow(page, `agents-${width}-${colorScheme}`);
          expect(await usage.getByRole("meter", { name: "Week" }).getAttribute("value")).toBe("90");
        }
      }
      const askAgain = page.waitForRequest(
        (request) =>
          request.url().includes("/api/agent.refresh_usage") &&
          request.method() === "POST" &&
          request.postData()?.includes("now") === true,
      );
      await usage.getByRole("button", { name: "Ask again" }).click();
      await askAgain;
      expect(usageRefreshes).toContain("stale");
      await assertNoOverlapOrOverflow(page, `agents-${width}`);
      if (width !== 360)
        await page.screenshot({ path: join(shots, `a5-agents-${width}.png`), fullPage: true });

      // 4. Sign-in terminal page (450-char wrapped URL + ended button)
      if (width !== 360) {
        termMode = "wrapped";
        termHits = 0;
        await page.goto(`${server.url}agents/sign-in/term-1`);
        await page.getByRole("heading", { name: "Agent sign-in" }).waitFor();
        await page.locator(`a[href="${longUrl}"]`).waitFor({ timeout: 5000 });
        await page.getByText("The sign-in terminal ended.").waitFor({ timeout: 5000 });
        const shown = await page.locator(".xterm-rows").evaluate((rows) => {
          const { color, fontFamily } = getComputedStyle(rows);
          return {
            color,
            fontFamily,
            height: rows.firstElementChild?.getBoundingClientRect().height ?? 0,
          };
        });
        expect(security).toContain("default-src 'self'");
        expect(shown.color).toBe("rgb(255, 255, 255)");
        expect(shown.fontFamily).toContain("monospace");
        expect(shown.height).toBeGreaterThan(10);
        await assertNoOverlapOrOverflow(page, `terminal-${width}`);
        await page.screenshot({ path: join(shots, `a5-terminal-${width}.png`), fullPage: true });
      }

      await context.close();
    }

    quotaWait = "retry";
    const quotaContext = await browser.newContext({
      timezoneId: "Asia/Kolkata",
      viewport: { width: 390, height: 900 },
    });
    const quotaPage = await quotaContext.newPage();
    await quotaPage.clock.setFixedTime(new Date("2030-01-09T22:00:00Z"));
    await quotaPage.goto(`${server.url}runs/${run1}`);
    await quotaPage
      .getByText("The usage limit is reached. You've hit your 5-hour limit", { exact: true })
      .waitFor();
    await quotaPage.getByText("Goes on at 14:30.", { exact: true }).waitFor();
    await quotaPage.getByRole("button", { name: "Try now", exact: true }).click();
    await quotaPage
      .getByText("The run changed. Check it again before choosing an action.")
      .waitFor();
    expect(quotaPress).toEqual({ id: run1, step: "work", button: "try_now", basis: "quota-1" });
    await quotaPage.clock.setFixedTime(new Date("2030-01-09T15:00:00Z"));
    await quotaPage.reload();
    await quotaPage.getByText("Goes on at 14:30 on 10 Jan 2030.", { exact: true }).waitFor();

    quotaWait = "model";
    quotaPress = undefined;
    await quotaPage.reload();
    await quotaPage
      .getByText("Checks usage again at 14:30 on 10 Jan 2030.", { exact: true })
      .waitFor();
    await quotaPage.getByRole("button", { name: "Try again", exact: true }).press("Enter");
    await quotaPage
      .getByText("The run changed. Check it again before choosing an action.")
      .waitFor();
    expect(quotaPress).toEqual({ id: run1, step: "work", button: "try_now", basis: "quota-1" });

    quotaWait = "expire";
    await quotaPage.reload();
    await quotaPage
      .getByText("The quota wait expires at 14:30 on 10 Jan 2030.", { exact: true })
      .waitFor();
    await quotaPage.getByRole("button", { name: "Try now", exact: true }).waitFor();

    quotaWait = "question";
    await quotaPage.reload();
    const usageReason = quotaPage.getByText(
      "The usage limit was reached 5 times without a finished turn.",
      { exact: true },
    );
    expect(await usageReason.evaluate((element) => getComputedStyle(element).color)).toBe(
      await usageReason.evaluate(
        (element) => getComputedStyle(element.parentElement ?? element).color,
      ),
    );
    asks = asks.map((ask) =>
      ask.id === askW
        ? {
            ...ask,
            text: "The usage limit was reached 5 times without a finished turn.",
            choices: ["Try again", "Stop"],
            title: "work",
          }
        : ask,
    );
    await quotaPage.goto(`${server.url}inbox?ask=${askW}`);
    const usage = quotaPage.getByRole("region", { name: "Usage limit: work" });
    await usage.getByText("The usage limit was reached 5 times without a finished turn.").waitFor();
    await usage.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await usage.getByRole("button", { name: "Try again", exact: true }).click();
    await quotaPage.getByText("Retry scheduled.", { exact: true }).waitFor();
    expect(quotaAnswer).toEqual({ id: askW, goOn: true });
    const change = {
      id: askW,
      run: run1,
      step: "work",
      kind: "quota_switch",
      title: "work",
      text: "It made 3 tool calls before the limit.",
      choices: ["Go on with gpt on clean files", "Wait"],
      basis: "b5",
    };
    for (const [button, said, goOn] of [
      ["Wait", "Waiting for the reset.", false],
      ["Go on with gpt on clean files", "Starting again on clean files.", true],
    ] as const) {
      asks = [...asks, change];
      await quotaPage.reload();
      await usage.getByText("It made 3 tool calls before the limit.").waitFor();
      await usage.getByRole("button", { name: button, exact: true }).press("Enter");
      await quotaPage.getByText(said, { exact: true }).waitFor();
      expect(quotaAnswer).toEqual({ id: askW, goOn });
    }
    await quotaContext.close();
    quotaWait = undefined;

    // 5. Activity 5000 items: scroll through and confirm rows still touch after resize
    const ctx5k = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const page5k = await ctx5k.newPage();
    use5k = true;
    await page5k.goto(`${server.url}runs/${run1}`);
    await page5k.getByText("5000 items").waitFor();
    // One group of thousands: only what is in view is drawn.
    await page5k.getByRole("button", { name: /Ran 1000 commands, used 4000 tools/ }).click();
    await page5k.getByText("Step item 1", { exact: false }).first().waitFor();
    expect(await page5k.locator("[data-activity-row]").count()).toBeLessThan(80);
    await page5k.evaluate(() => {
      const el = document.querySelector('section[aria-label="Activity list"]');
      if (el) el.scrollTop = 100_000;
    });
    await page5k.waitForTimeout(80);
    await assertActivityRowsTouch(page5k, "5k-scrolled");
    await page5k.setViewportSize({ width: 390, height: 800 });
    await page5k.waitForTimeout(80);
    await assertActivityRowsTouch(page5k, "5k-resized");
    await ctx5k.close();

    // 6. Terminal reconnect (close 1006 -> reset & replay -> close 1000 ended)
    const ctxRec = await browser.newContext({ viewport: { width: 390, height: 800 } });
    const pageRec = await ctxRec.newPage();
    termMode = "reconnect";
    termHits = 0;
    await pageRec.goto(`${server.url}agents/sign-in/term-rec`);
    await pageRec.getByText("The sign-in terminal ended.").waitFor({ timeout: 6000 });
    expect(termHits).toBeGreaterThanOrEqual(2);
    await ctxRec.close();
  } finally {
    await browser.close();
    server.stop();
  }
});
