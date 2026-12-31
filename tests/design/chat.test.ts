import { expect, test } from "bun:test";
import { join } from "node:path";
import { expect as browser, chromium } from "@playwright/test";
import { serve } from "../../apps/server/src/web";
import { chatWorld, value } from "../../packages/services/src/chat/chat.test";
import { sessionId } from "../../packages/services/src/people";
import {
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "../../packages/services/src/runs/world.test";

test("the browser follows a real chat proposal from a failed run to its replacement's result", async () => {
  if (!("user" in who.actor)) throw new Error("No owner.");
  const user = who.actor.user;
  const w = await chatWorld(
    (heard) =>
      heard.at(-1)?.includes("ended with state succeeded")
        ? { says: "The replacement run succeeded." }
        : heard.at(-1)?.startsWith("Started the run")
          ? {}
          : { holds: true },
    undefined,
    (step) => (step === "failed" ? { success: false } : "never"),
  );
  const cookie = w.clock.secret();
  const reservation = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null),
  });
  if (!reservation.port) throw new Error("Could not reserve a browser test port.");
  const port = reservation.port;
  await reservation.stop(true);
  const address = `http://127.0.0.1:${port}`;
  const server = await serve(
    {
      services: w.program.services,
      store: w.store,
      files: w.files,
      pages: join(import.meta.dir, "../../apps/web/dist"),
      clock: w.clock,
      backend: w.runner,
    },
    { listener: "local", address, hostname: "127.0.0.1", port },
  );
  const origin = `http://127.0.0.1:${server.port}`;
  let stopped = false;
  let keepGoing: Promise<void> | undefined;
  try {
    await w.login();
    const conversation = await w.create();
    const failing = await savePipeline(w.program, pipeline(script("failed")));
    const replacement = await savePipeline(
      w.program,
      pipeline(script("print")).replace("name: Build", "name: Replacement"),
    );
    const failed = value(
      await w.program.services.starts["start.now"](
        who,
        { pipeline: failing, inputs: {} },
        request("failed"),
      ),
    ).run;
    if (!failed) throw new Error("No initial run.");
    expect(await w.pass(120, () => w.facts(failed).state === "failed")).toBe(true);
    w.store.change((tx) => {
      const now = w.clock.now();
      tx.table("sessions").add({
        id: sessionId(cookie),
        user,
        listener: "local",
        csrf: w.clock.secret(),
        createdAt: now,
        lastUsed: now,
        until: now + 3_600_000,
      });
      tx.table("settings").add({ id: "recovery", value: { confirmedAt: now } });
    });
    const chrome = await chromium.launch();
    try {
      const context = await chrome.newContext({ viewport: { width: 360, height: 820 } });
      await context.addCookies([{ name: `runvo-${port}`, value: cookie, url: origin }]);
      const page = await context.newPage();
      keepGoing = (async () => {
        while (!stopped) {
          await w.pass(1, () => false);
          await Bun.sleep(10);
        }
      })();
      await page.goto(`${origin}/chat?conversation=${conversation}`);
      const box = page.getByRole("textbox", { name: "Message the main agent" });
      const transcript = page.getByRole("region", { name: "Messages" });
      const send = async (text: string) => {
        await box.fill(text);
        const sent = page.waitForResponse((response) => response.url().endsWith("/api/chat.send"), {
          timeout: 5_000,
        });
        await box.press("Enter");
        expect(await (await sent).json()).toMatchObject({ ok: true });
        await browser
          .poll(() => [...w.cli.conversations.values()].flat().some((one) => one.includes(text)))
          .toBe(true);
      };

      const cli = () => {
        const execution = w.boxes().at(-1)?.spec.execution;
        const shim = execution && w.runner.shims.get(execution);
        if (!shim) throw new Error("No main agent.");
        return shim;
      };

      const tool = (name: string, args: object) =>
        cli().main({ id: w.clock.newId(), tool: name, args });

      const reply = (turn: number, text: string) =>
        cli().emit({
          is: "turn_ended",
          turn,
          how: "normal",
          text,
          calls: { total: 0, open: [], failed: [] },
          used: { calls: 0, milliseconds: 0 },
        });
      await send("What failed today?");
      const overview = await tool("runvo_overview", {});
      expect(overview.text).toContain(failed);
      const read = await tool("runvo_read", { operation: "run.inspect", args: { id: failed } });
      expect(read.text).toContain('"name":"failed"');
      await browser(transcript.getByRole("region", { name: "Live run" })).toHaveCount(0);
      reply(1, "Build failed at the failed step.");
      await browser(
        transcript.getByText("Build failed at the failed step.", { exact: true }),
      ).toBeVisible();

      await send("start it");
      expect(
        (
          await tool("runvo_change", {
            operation: "start.now",
            args: { pipeline: replacement, inputs: {} },
          })
        ).sent,
      ).toBe(true);
      reply(2, "Review the start card.");
      const card = page.getByRole("region", { name: "Proposed change" });
      await browser(card).toContainText("Start Replacement, version 1.");
      await card.getByRole("button", { name: "Do it" }).press("Enter");
      const live = page
        .getByRole("region", { name: "Live run" })
        .filter({ hasText: "Replacement" });
      await browser(live).toContainText("Running");
      await browser(card).toHaveCount(0);
      const disclosure = live.getByRole("button", { name: /Replacement/ });
      await disclosure.press("Enter");
      await browser(live.getByRole("list")).toBeVisible();
      await browser(live.getByRole("status")).toHaveText(/Replacement · Running/);
      const execution = w.launched("print")[0]?.spec.execution;
      if (!execution) throw new Error("The replacement never started.");
      w.runner.end(execution, { success: true });
      await browser(live).toContainText("Done");
      await browser(disclosure).toBeFocused();
      await browser(live.getByRole("status")).toHaveText("Replacement · Done");
      await browser(
        page
          .locator('[role="status"], [aria-live]:not([aria-live="off"])')
          .filter({ hasText: "Replacement · Done" }),
      ).toHaveCount(1);
      await browser(
        live.getByRole("list").getByText("print · Done", { exact: true }),
      ).toBeVisible();
      await browser(
        transcript.getByText("The replacement run succeeded.", { exact: true }),
      ).toBeVisible();
    } finally {
      await chrome.close();
    }
  } finally {
    stopped = true;
    await keepGoing;
    server.stop();
    await w.engine.stop();
  }
}, 30_000);
