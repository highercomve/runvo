import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import type { PipelineProposal } from "@runvo/api";
import { id } from "@runvo/core";

const project = id<"project">().parse("01900000-0000-7000-8000-000000000100");
const pipeline = id<"pipeline">().parse("01900000-0000-7000-8000-000000000101");

const baseYaml =
  "version: 1\nname: Demo\nsteps:\n  - { id: example, type: script, image: alpine, run: echo hi }\n" +
  Array.from({ length: 450 }, (_, i) => `# context ${i}\n`).join("") +
  "# the end\n";

const yaml = baseYaml
  .replace("echo hi", `echo ${"goodbye".repeat(100)}`)
  .replace("# the end", "# the \u202Eend");

const proposal: PipelineProposal = {
  id: id<"proposal">().parse("01900000-0000-7000-8000-000000000102"),
  project,
  pipeline,
  basedOn: 1,
  baseYaml,
  yaml,
  changed: true,
  state: "open",
  keyName: "Build laptop",
  why: "Use a farewell.",
  problems: [],
};

for (const width of [360, 1400]) {
  test(`the Inbox and pipeline proposal work by keyboard at ${width}px`, async () => {
    const browser = await chromium.launch();
    let reviewed: unknown;
    let version = 2;
    let current = baseYaml.replace("echo hi", "echo version-two");
    let status: PipelineProposal["state"] = "open";
    let olderOpen = true;
    let failed = false;
    let notify: ((text: string) => void) | undefined;
    let event = 0;
    const changed = () =>
      notify?.(
        `id: ${++event}\ndata: ${JSON.stringify({ is: "changed", what: "pipelines", number: event })}\n\n`,
      );

    const conflict = () =>
      Response.json({
        ok: false,
        problems: [{ code: "changed_meanwhile", text: "The pipeline changed meanwhile." }],
      });
    const out = (value: unknown) => Response.json({ ok: true, value });
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const { pathname } = new URL(req.url);
        switch (pathname) {
          case "/api/live":
            return new Response(
              new ReadableStream({
                start(send) {
                  notify = (text) => send.enqueue(new TextEncoder().encode(text));
                  notify(": open\n\n");
                },
                cancel() {
                  notify = undefined;
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          case "/api/system.status":
            return out({
              version: "1",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
              recoveryConfirmed: true,
            });
          case "/api/person.me":
            return out({
              id: "01900000-0000-7000-8000-000000000999",
              name: "Owner",
              entry: "app",
              csrf: "fixture",
            });
          case "/api/project.list":
            return out([{ id: project, name: "Site", running: 0, asks: 0, paused: false }]);
          case "/api/pipeline.get":
            return out({
              id: pipeline,
              project,
              name: "Demo",
              on: true,
              version,
              yaml: current,
              images: [],
              savedInputs: [],
            });
          case "/api/inbox.list":
            return out({ items: [] });
          case "/api/pipeline.proposals": {
            if (failed)
              return Response.json(
                { ok: false, problems: [{ code: "unavailable", text: "Try again." }] },
                { status: 503 },
              );
            const older = JSON.parse(new URL(req.url).searchParams.get("input") ?? "{}").next;
            return out({
              items: older ? (olderOpen ? [proposal] : []) : status === "open" ? [proposal] : [],
              openCount: olderOpen ? 11 : 10,
              next: older ? undefined : proposal.id,
            });
          }
          case "/api/pipeline.proposal":
            return out({ ...proposal, state: status });
          case "/api/pipeline.decide_proposal": {
            const input = (await req.json()).input;
            if (input.decision === "save" && input.basedOn !== version) return conflict();
            reviewed = input;
            if (input.decision === "reject") {
              olderOpen = false;
              status = "rejected";
            }
            changed();
            return out({
              ...proposal,
              state: input.decision === "reject" ? "rejected" : "saved",
              savedPipeline: pipeline,
              savedVersion: version + 1,
            });
          }
          case "/api/agent.list":
          case "/api/agent.model_lists":
          case "/api/agent.saved":
          case "/api/tool.list":
          case "/api/connection.list":
          case "/api/secret.list":
            return out([]);
          case "/api/notification.status":
            return out({ enabled: false });
          default: {
            if (pathname.startsWith("/api/")) return out({ items: [], problems: [] });
            const file = Bun.file(
              join(
                import.meta.dir,
                "../dist",
                pathname.startsWith("/assets/") ? pathname : "index.html",
              ),
            );
            const mime = pathname.endsWith(".js")
              ? "text/javascript"
              : pathname.endsWith(".css")
                ? "text/css"
                : "text/html";
            return new Response(file, { headers: { "content-type": mime } });
          }
        }
      },
    });
    try {
      const page = await browser.newPage({ viewport: { width, height: 840 } });
      page.setDefaultTimeout(5000);
      await page.goto(`http://127.0.0.1:${server.port}/inbox?proposal=${proposal.id}`);
      const card = page.getByRole("article").filter({ hasText: "Build laptop" });
      await card.waitFor({ timeout: 4500 });
      await page.locator(`#proposal-${proposal.id}:focus`).waitFor();
      await page.keyboard.press("Tab");
      expect(
        await card
          .getByRole("link", { name: "Pipeline change" })
          .evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await page.keyboard.press("Tab");
      expect(
        await card.locator("summary").evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await page.keyboard.press("Enter");
      const diff = card.locator("pre");
      const scroll = card.getByRole("region", { name: "YAML difference lines" });
      expect(await scroll.getAttribute("tabindex")).toBe("0");
      await diff.waitFor();
      await page.keyboard.press("Tab");
      expect(await scroll.evaluate((node) => node === document.activeElement)).toBe(true);
      await page.keyboard.press("End");
      await page.waitForFunction(() => (document.activeElement?.scrollTop ?? 0) > 0);
      expect(await diff.textContent()).toContain("-   - { id: example");
      // Two changes far apart: what lies between them isn't shown as changed.
      expect(
        (await diff.textContent())?.split("\n").filter((line) => /^[-+]/.test(line)).length,
      ).toBeLessThan(10);
      await card
        .getByRole("alert")
        .filter({
          hasText: "Hidden or direction-changing characters found on line 455 ([U+202E]).",
        })
        .waitFor();
      expect(await diff.textContent()).toContain("+   - { id: example");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(await card.getByRole("button", { name: "Save it" }).isDisabled()).toBe(true);
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Enter");
      await page.getByText("11 open", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Older proposals" }).click();
      await page.getByRole("button", { name: "Newest proposals" }).waitFor();
      await page.getByText("11 open", { exact: true }).waitFor();
      // The focused proposal stays in the page when the cursor changes.
      await page.locator(`#proposal-${proposal.id}:focus`).waitFor();
      for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
      expect(
        await card
          .getByRole("button", { name: "Reject", exact: true })
          .evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await page.keyboard.press("Space");
      await page.keyboard.press("Tab");
      expect(
        await card
          .getByLabel("Reason for rejection")
          .evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await page.keyboard.type("Keep the existing pipeline.");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await page.getByText("Proposal rejected.", { exact: true }).waitFor();
      await page.getByText("10 open", { exact: true }).waitFor();
      expect(await page.getByTestId("inbox-empty").count()).toBe(0);
      expect(reviewed).toMatchObject({
        id: proposal.id,
        decision: "reject",
        reason: "Keep the existing pipeline.",
      });

      if (width === 1400) {
        failed = true;
        await page.reload();
        await page.getByText("Could not load pipeline proposals", { exact: true }).waitFor();
        expect(await page.getByTestId("inbox-empty").count()).toBe(0);
        failed = false;
        status = "open";
        reviewed = undefined;
        await page.goto(
          `http://127.0.0.1:${server.port}/projects/${project}/pipelines/${pipeline}/edit?proposal=${proposal.id}`,
        );
        const review = page.getByRole("region", { name: "Proposal review" });
        const save = page.getByRole("button", { name: "Save", exact: true });
        await review.getByText(/version-two/).waitFor();
        await page.getByRole("button", { name: "YAML", exact: true }).click();
        const source = page.locator("textarea").first();
        expect(await source.inputValue()).toBe(yaml);
        const draft = yaml.replace("goodbye", "edited");
        await source.fill(draft);
        version = 3;
        current = baseYaml.replace("echo hi", "echo version-three");
        await save.click();
        await page.getByRole("button", { name: "Review the newer version" }).click();
        await review.getByText(/version-three/).waitFor();
        expect(reviewed).toBeUndefined();
        expect(await source.inputValue()).toBe(draft);
        await save.click();
        await page.waitForURL(`**/pipelines/${pipeline}`);
        expect(reviewed).toMatchObject({
          id: proposal.id,
          decision: "save",
          basedOn: 3,
          yaml: draft,
        });

        await page.goto(
          `http://127.0.0.1:${server.port}/projects/${project}/pipelines/${pipeline}/edit?proposal=${proposal.id}`,
        );
        await page.getByRole("button", { name: "YAML", exact: true }).click();
        await source.fill(draft);
        status = "replaced";
        changed();
        await page.getByText(/This proposal is replaced/).waitFor();
        expect(await source.inputValue()).toBe(draft);
        expect(await save.isDisabled()).toBe(true);
      }
    } finally {
      await browser.close();
      server.stop(true);
    }
  }, 25_000);
}
