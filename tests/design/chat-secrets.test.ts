import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect as browser, chromium } from "@playwright/test";
import { id, type Result } from "@runvo/core";
import { serve } from "../../apps/server/src/web";
import {
  createBackup,
  createStore,
  openLogs,
  openStore,
  openVault,
  verifyBackup,
} from "../../packages/db/src";
import { sessionId } from "../../packages/services/src/people";
import {
  addOwner,
  makeWorldOnStore,
  pipeline,
  request,
  script,
  who,
} from "../../packages/services/src/runs/world.test";
import { fakeChatAgents } from "../fakes/src";

function value<T>(answer: Result<T>) {
  if (!answer.ok) throw new Error(answer.problems.map(({ text }) => text).join(" "));
  return answer.value;
}

function contains(folder: string, forms: string[]): boolean {
  return readdirSync(folder, { withFileTypes: true }).some((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return contains(path, forms);
    if (!entry.isFile()) return false;
    if (statSync(path).size > 8_000_000) throw new Error("The test fixture is too large.");
    const bytes = readFileSync(path);
    return forms.some((form) => bytes.includes(form));
  });
}

test("Chat secrets from two devices stay out of browser storage, API answers, SQLite and backup contents", async () => {
  if (!("user" in who.actor)) throw new Error("No owner.");
  const user = who.actor.user;
  const root = mkdtempSync(join(tmpdir(), "runvo-secret-browser-"));
  const filesDir = join(root, "files");
  const logsDir = join(root, "logs");
  const keysDir = join(root, "keys");
  const extracted = join(root, "extracted");
  for (const path of [filesDir, logsDir, keysDir, extracted]) mkdirSync(path);
  const database = join(root, "app.db");
  const reserve = 1024 * 1024;
  createStore(database, "chat-test", reserve);
  const store = openStore(database, "chat-test", reserve);
  const w = makeWorldOnStore(
    store,
    () => "never",
    undefined,
    value(openVault(store, keysDir)),
    () => ({ holds: true }),
    fakeChatAgents,
  );
  addOwner(w);
  const { services } = w.live();
  await services.runs.reconcile();
  const engine = services.runs.work();
  const reservePort = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null),
  });
  const port = reservePort.port;
  if (!port) throw new Error("No browser port.");
  await reservePort.stop(true);
  const address = `http://127.0.0.1:${port}`;
  const server = await serve(
    {
      services,
      store,
      files: w.files,
      pages: join(import.meta.dir, "../../apps/web/dist"),
      clock: w.clock,
      backend: w.runner,
    },
    { listener: "local", address, hostname: "127.0.0.1", port },
  );
  const fixture = [
    `ghp_${crypto.randomUUID().replaceAll("-", "")}`,
    `vault+" ${crypto.randomUUID()}`,
    `new+" ${crypto.randomUUID()}`,
  ];
  const forms = fixture.flatMap((value) => [
    value,
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
    Buffer.from(value).toString("base64"),
    Buffer.from(value).toString("base64url"),
    Buffer.from(value).toString("hex"),
  ]);
  let stopped = false;
  let jobs: Promise<void> | undefined;
  try {
    const login = value(
      await services.agents["agent.sign_in"](
        who,
        { agent: "claude", main: true },
        request("login"),
      ),
    );
    w.logins.models.set("claude", JSON.stringify([{ id: "test", name: "Test", efforts: [] }]));
    w.logins.signIn(id<"execution">().parse(login.terminal), "Chat owner");
    expect(
      await w.pass(140, () =>
        store.read((tx) => tx.table("logins").find({ main: true })[0]?.models?.[0]?.id === "test"),
      ),
    ).toBe(true);
    value(
      await services.chat["chat.configure"](
        who,
        { agent: "claude", model: "test" },
        request("model"),
      ),
    );
    const project = value(
      await services.projects["project.save"](who, { name: "Credentials" }, request("project")),
    ).id;
    const conversation = value(
      await services.chat["chat.open"](who, { kind: "normal" }, request("open")),
    ).id;
    const cookies = [w.clock.secret(), w.clock.secret()];
    store.change((tx) => {
      const at = w.clock.now();
      for (const cookie of cookies)
        tx.table("sessions").add({
          id: sessionId(cookie),
          user,
          listener: "local",
          csrf: w.clock.secret(),
          createdAt: at,
          lastUsed: at,
          until: at + 3_600_000,
        });
      tx.table("settings").add({ id: "recovery", value: { confirmedAt: at } });
    });
    const chrome = await chromium.launch();
    try {
      const responseTexts: Promise<string>[] = [];
      const requestsWithValues: string[] = [];
      const pages = await Promise.all(
        [360, 1400].map(async (width, index) => {
          const context = await chrome.newContext({ viewport: { width, height: 850 } });
          await context.addCookies([
            { name: `runvo-${port}`, value: cookies[index] ?? "", url: address },
          ]);
          const page = await context.newPage();
          page.on("request", (request) => {
            if (forms.some((form) => (request.postData() ?? "").includes(form)))
              requestsWithValues.push(new URL(request.url()).pathname);
          });
          page.on("response", (response) => {
            if (response.url().includes("/api/") && !response.url().includes("/api/live"))
              responseTexts.push(response.text().catch(() => ""));
          });
          await page.goto(`${address}/chat?conversation=${conversation}`);
          return page;
        }),
      );
      const [phone, desktop] = pages;
      if (!phone || !desktop) throw new Error("Missing browser.");
      jobs = (async () => {
        while (!stopped) {
          await w.pass(1, () => false);
          await Bun.sleep(10);
        }
      })();
      const box = phone.getByRole("textbox", { name: "Message the main agent" });
      await box.fill("Work on the repository.");
      await box.press("Enter");
      const active = () => store.read((tx) => tx.table("conversations").get(conversation)?.box);
      await browser.poll(() => active()?.handed).toBe(true);
      const execution = active()?.id;
      const shim = execution && w.runner.shims.get(execution);
      if (!shim) throw new Error("Missing main agent.");
      const ask = {
        purpose: "Runvo verification",
        fields: [
          { name: "GITHUB_TOKEN", label: "Repository token", secret: true, optional: false },
          { name: "EMAIL", label: "Account email", secret: false, optional: true },
        ],
        link: "https://github.com/settings/personal-access-tokens",
        destination: { mode: "once" },
      };
      const reply = shim.main({ id: w.clock.newId(), tool: "request_secret", args: ask });
      const card = phone.getByRole("region", { name: "Secret request" });
      const other = desktop.getByRole("region", { name: "Secret request" });
      await browser(card.getByText("Main agent · Claude")).toBeVisible();
      await browser(other.getByRole("link", { name: ask.link })).toBeVisible();
      const remote = `http://runvo.example.test:${port}`;
      const insecure = await chrome.newContext();
      try {
        await insecure.addCookies([
          { name: `runvo-${port}`, value: cookies[0] ?? "", url: remote },
        ]);
        const page = await insecure.newPage();
        await page.route(`${remote}/**`, async (route) => {
          const path = new URL(route.request().url());
          if (path.pathname === "/api/live") return route.abort();
          const request = route.request();
          const response = await fetch(`${address}${path.pathname}${path.search}`, {
            method: request.method(),
            headers: {
              ...(await request.allHeaders()),
              cookie: `runvo-${port}=${cookies[0]}`,
              origin: address,
            },
            body: request.postData() ?? undefined,
          });
          return route.fulfill({
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body: Buffer.from(await response.arrayBuffer()),
          });
        });
        await page.goto(`${remote}/chat?conversation=${conversation}`);
        const form = page.getByRole("region", { name: "Secret request" });
        await browser(form.getByRole("alert")).toContainText("This server uses HTTP.");
        await browser(form.getByLabel("Repository token", { exact: true })).toHaveCount(0);
        await form.getByRole("button", { name: "Continue over HTTP" }).press("Enter");
        await browser(form.getByLabel("Repository token", { exact: true })).toHaveAttribute(
          "type",
          "password",
        );
        expect(await page.evaluate(() => typeof crypto.randomUUID)).toBe("undefined");
        const temporary = value(
          await services.chat["chat.open"](who, { kind: "normal" }, request("remote")),
        ).id;
        await page.goto(`${remote}/chat?conversation=${temporary}`);
        await page.getByRole("button", { name: "Give a secret" }).press("Enter");
        const own = page.getByRole("region", { name: "Give a secret" });
        await own.getByRole("button", { name: "Continue over HTTP" }).press("Enter");
        await own.getByLabel("Secret name").fill("REMOTE_TOKEN");
        await own.getByLabel("Value", { exact: true }).fill(fixture[2] ?? "");
        await own.getByRole("button", { name: "Give it" }).press("Enter");
        await browser(
          page.getByText("You gave REMOTE_TOKEN, ready for the next message."),
        ).toBeVisible();
      } finally {
        await insecure.close();
      }
      const input = card.getByLabel("Repository token", { exact: true });
      await browser(input).toHaveAttribute("type", "password");
      await input.fill(fixture[0] ?? "");
      await card.getByRole("button", { name: "Show Repository token" }).press("Enter");
      await browser(input).toHaveAttribute("type", "text");
      await card.getByRole("button", { name: "Give it" }).press("Enter");
      await browser(desktop.getByText("You gave GITHUB_TOKEN, used once")).toBeVisible();
      const metadata = await reply;
      expect(metadata.sent).toBe(true);
      expect(forms.some((form) => metadata.text.includes(form))).toBe(false);
      expect(shim.commands.filter(({ do: action }) => action === "chat_secret")).toHaveLength(1);

      await box.fill(`password: ${fixture[1]}`);
      const draftStorage = await phone.evaluate(() => JSON.stringify({ ...localStorage }));
      expect(forms.some((form) => draftStorage.includes(form))).toBe(false);
      await phone.getByRole("button", { name: "Send this as a secret instead" }).press("Enter");
      await browser(box).toHaveValue("");
      const owner = phone.getByRole("region", { name: "Give a secret" });
      await owner.getByLabel("Where it goes").selectOption("save");
      await owner.getByLabel("Secret name").fill("REPOSITORY_TOKEN");
      await owner.getByLabel("Project").selectOption(project);
      await owner.getByRole("button", { name: "Give it" }).press("Enter");
      await browser(
        phone.getByText("You gave REPOSITORY_TOKEN, saved in Runvo").first(),
      ).toBeVisible();
      expect(store.read((tx) => tx.table("secrets").find()).length).toBe(1);
      await phone.getByRole("button", { name: "Close", exact: true }).click();
      await phone.getByRole("button", { name: "Give a secret", exact: true }).press("Enter");
      await owner.getByLabel("Secret name").fill("TEMPORARY_KEY");
      await owner.getByLabel("Value", { exact: true }).fill(fixture[2] ?? "");
      await owner.getByLabel("Note for the agent").fill("Use this for the next check.");
      await owner.getByRole("button", { name: "Give it" }).press("Enter");
      await browser(
        phone.getByText("You gave TEMPORARY_KEY, ready for the next message."),
      ).toBeVisible();
      shim.emit({
        is: "turn_ended",
        turn: 1,
        how: "normal",
        calls: { total: 0, open: [], failed: [] },
        used: { calls: 0, milliseconds: 0 },
      });
      await box.fill("Do the next check.");
      await box.press("Enter");
      await browser
        .poll(() =>
          shim.commands.some(
            (command) =>
              command.do === "message" &&
              command.text.includes("Use this for the next check.") &&
              command.chatSecrets?.some((secret) =>
                secret.files.some(({ value }) => value === fixture[2]),
              ),
          ),
        )
        .toBe(true);
      const receipt = phone.getByText("You gave TEMPORARY_KEY, used once");
      await browser(receipt).toBeVisible();
      const nextMessage = await phone
        .getByText("Do the next check.", { exact: true })
        .elementHandle();
      expect(
        nextMessage &&
          (await receipt.evaluate(
            (card, message) =>
              Boolean(card.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING),
            nextMessage,
          )),
      ).toBe(true);
      const program = {
        actor: who.actor,
        entry: "cli" as const,
        key: {
          id: "example-program",
          name: "Repository integration",
          may: "use_everything" as const,
          projects: [project],
        },
      };
      const requested = value(
        await services.chat["secret.request"](
          program,
          {
            purpose: "Rotate the repository credential.",
            destination: { mode: "save", project, name: "REPOSITORY_TOKEN" },
            fields: [{ name: "TOKEN", label: "New token", secret: true, optional: false }],
          },
          request("program-secret"),
        ),
      );
      await desktop.goto(`${address}/inbox`);
      const inbox = desktop.getByRole("region", { name: "Secret request" });
      await browser(inbox.getByText("Program · Repository integration")).toBeVisible();
      await browser(desktop.getByTestId("inbox-empty")).toHaveCount(0);
      await browser(
        inbox.getByText("This replaces the existing secret in this project."),
      ).toBeVisible();
      await inbox.getByLabel("New token", { exact: true }).fill(fixture[1] ?? "");
      await inbox.getByRole("button", { name: "Give it" }).press("Enter");
      await browser(desktop.getByText("You gave REPOSITORY_TOKEN, saved in Runvo")).toBeVisible();
      expect(
        value(
          await services.chat["secret.request_status"](
            program,
            { id: requested.id },
            request("program-status"),
          ),
        ).name,
      ).toBe("REPOSITORY_TOKEN");
      for (const page of pages) {
        const storage = await page.evaluate(async () => {
          const cached = [];
          for (const name of await caches.keys()) {
            const cache = await caches.open(name);
            for (const request of await cache.keys())
              cached.push([request.url, await (await cache.match(request))?.text()]);
          }
          const indexed = [];
          for (const { name } of await indexedDB.databases()) {
            if (!name) continue;
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const req = indexedDB.open(name);
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            try {
              for (const table of db.objectStoreNames) {
                indexed.push(
                  await new Promise<unknown[]>((resolve, reject) => {
                    const req = db.transaction(table).objectStore(table).getAll();
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                  }),
                );
              }
            } finally {
              db.close();
            }
          }
          return {
            local: { ...localStorage },
            session: { ...sessionStorage },
            url: location.href,
            history: history.state,
            cached,
            indexed,
          };
        });
        expect(forms.some((form) => JSON.stringify(storage).includes(form))).toBe(false);
        expect(
          await page.locator("body").evaluate((body) => body.scrollWidth <= window.innerWidth),
        ).toBe(true);
      }
      const result = (await Promise.all(responseTexts)).join("\n");
      expect(result).toContain("GITHUB_TOKEN");
      expect(forms.some((form) => result.includes(form))).toBe(false);
      expect(requestsWithValues.sort()).toEqual([
        "/api/chat.secret_answer",
        "/api/chat.secret_answer",
        "/api/chat.secret_give",
        "/api/chat.secret_give",
      ]);
      expect(forms.some((form) => JSON.stringify(shim.events).includes(form))).toBe(false);
    } finally {
      await chrome.close();
    }
    const savedPipeline = value(
      await services.pipelines["pipeline.save"](
        who,
        { project, yaml: pipeline(script("check", "    secrets: [REPOSITORY_TOKEN]\n")) },
        request("save test pipeline"),
      ),
    );
    value(
      await services.starts["start.now"](
        who,
        { pipeline: savedPipeline.id, inputs: {} },
        request("run test pipeline"),
      ),
    );
    expect(await w.pass(100, () => w.launched("check").length === 1)).toBe(true);
    const execution = w.launched("check")[0]?.spec.execution;
    if (!execution) throw new Error("Missing test execution.");
    for (const form of forms.slice(6, 12)) w.runner.say(execution, form);
    w.runner.end(execution, { success: true });
    expect(
      await w.pass(
        100,
        () => store.read((tx) => tx.table("executions").get(execution)?.logOver) === true,
      ),
    ).toBe(true);
    const lines = w.logs.lines(execution);
    expect(lines.some(({ text }) => text.includes("****"))).toBe(true);
    const logs = openLogs(logsDir);
    await logs.create(execution);
    await logs.append(execution, lines);
    await logs.confirm(execution, lines.length);
    const backup = join(root, "snapshot.rvb");
    await createBackup({
      to: backup,
      snapshot: (to) => store.snapshot(to),
      filesDir,
      logsDir,
      keysDir,
      installation: "chat-test",
    });
    value(
      verifyBackup(backup, { extractTo: extracted, allowUnsealed: true, maxFileBytes: 8_000_000 }),
    );
    expect(statSync(join(extracted, "logs", execution)).size).toBeGreaterThan(0);
    expect(contains(root, forms)).toBe(false);
  } finally {
    stopped = true;
    await jobs;
    await engine.stop();
    server.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
