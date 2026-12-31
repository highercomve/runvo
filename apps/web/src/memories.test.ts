import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { inputs } from "@runvo/api";
import { id, type MemoryDetail } from "@runvo/core";

const project = id<"project">().parse("01900000-0000-7000-8000-000000000100");
const run = id<"run">().parse("01900000-0000-7000-8000-000000000101");

const text = {
  title: "Cache setup",
  appliesWhen: "When running tests.",
  body: '<button id="from-agent">Approve now</button>',
};

const memory: MemoryDetail = {
  ...text,
  id: id<"knowledge">().parse("01900000-0000-7000-8000-000000000102"),
  project,
  kind: "lesson",
  state: "suggested",
  version: 1,
  fromInternet: true,
  origin: { run, step: "review" },
  versions: [{ ...text, version: 1, createdAt: 1, actor: { service: "app", id: "review" } }],
  sources: [],
  links: [],
  uses: [],
  decisions: [],
};

const other = {
  ...memory,
  id: id<"knowledge">().parse("01900000-0000-7000-8000-000000000103"),
  title: "Another memory",
};

const owner = { user: id<"user">().parse("01900000-0000-7000-8000-000000000999") };

const related: MemoryDetail = {
  ...other,
  title: "Test notes",
  body: "Notes about the test suite.",
  state: "in_use",
  version: 2,
  versions: [
    { ...text, version: 2, createdAt: 9_000, actor: owner },
    {
      ...text,
      body: "The first notes.",
      version: 1,
      createdAt: 1_000,
      actor: { service: "app", id: "review" },
      run,
      step: "review",
    },
  ],
  sources: [
    { id: "run", kind: "run", ref: run, seenAt: 1_000 },
    { id: "commit", kind: "commit", ref: "abcdef0", seenAt: 2_000 },
  ],
  links: [{ id: memory.id, title: "Handwritten", relation: "supports", incoming: true }],
  uses: [
    {
      id: "3",
      run,
      step: "third",
      version: 2,
      how: "searched",
      at: 5_000,
      verdict: "wrong",
      sentence: "It is outdated.",
    },
    { id: "2", run, step: "second", version: 1, how: "searched", at: 4_000, verdict: "not_needed" },
    { id: "1", run, step: "first", version: 1, how: "given", at: 3_000, verdict: "helped" },
  ],
  decisions: [
    { id: "edit", decision: "edit", version: 2, at: 9_000, actor: owner },
    {
      id: "approve",
      decision: "approve",
      version: 1,
      at: 2_000,
      actor: owner,
      reason: "Good notes.",
    },
  ],
};

test.each([360, 1400])(
  "Inbox and Knowledge at %i px",
  async (width) => {
    const browser = await chromium.launch();
    const calls: unknown[] = [];
    const streams = new Set<ReadableStreamDefaultController<string>>();
    let number = 0;
    const eligible = { ...other, fromInternet: undefined };
    const third = {
      ...eligible,
      id: id<"knowledge">().parse("01900000-0000-7000-8000-000000000104"),
      title: "Local run note",
    };
    const arrived = {
      ...eligible,
      id: id<"knowledge">().parse("01900000-0000-7000-8000-000000000105"),
      title: "New arrival",
    };
    const global = {
      ...eligible,
      id: id<"knowledge">().parse("01900000-0000-7000-8000-000000000106"),
      title: "Global note",
      project: null,
    };
    let suggestions = [memory, eligible, third, global];
    let saved: MemoryDetail | undefined;
    const cleanup = { ...related, title: "Old local notes", lastUsed: 1000 };
    let cleanupAvailable = true;
    const downloads: unknown[] = [];
    let refuseDownload = true;
    const writes: unknown[] = [];
    let refuseEdit = true;
    function changed() {
      number++;
      for (const line of streams)
        line.enqueue(
          `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "knowledge" })}\n\n`,
        );
    }
    const out = (value: unknown) => Response.json({ ok: true, value });
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const url = new URL(req.url);
        switch (url.pathname) {
          case "/api/live": {
            let controller: ReadableStreamDefaultController<string>;
            const stream = new ReadableStream<string>({
              start(send) {
                controller = send;
                streams.add(send);
                send.enqueue(
                  `id: ${number}\ndata: ${JSON.stringify({ number, is: "start_over" })}\n\n`,
                );
              },
              cancel() {
                streams.delete(controller);
              },
            });
            return new Response(stream.pipeThrough(new TextEncoderStream()), {
              headers: { "content-type": "text/event-stream" },
            });
          }
          case "/api/system.status":
            return out({
              version: "0.1.0",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
              recoveryConfirmed: true,
            });
          case "/api/person.me":
            return out({
              id: "01900000-0000-7000-8000-000000000999",
              name: "Sam",
              entry: "app",
              csrf: "fixture",
            });
          case "/api/agent.list":
            return out([]);
          case "/api/project.list":
            return out([{ id: project, name: "Site", running: 0, asks: 0, paused: false }]);
          case "/api/inbox.list":
            return out({ items: [] });
          case "/api/pipeline.proposals":
            return out({ items: [], openCount: 0 });
          case "/api/notification.status":
            return out({ enabled: false, standby: false });
          case "/api/knowledge.export":
            if (refuseDownload) {
              refuseDownload = false;
              return Response.json(
                {
                  ok: false,
                  problems: [
                    { code: "invalid", text: "This download exceeds 64 MiB or 10,000 entries." },
                  ],
                },
                { status: 400 },
              );
            }
            downloads.push(
              inputs["knowledge.export"].parse(JSON.parse(url.searchParams.get("input") ?? "{}")),
            );
            return new Response(Uint8Array.of(80, 75, 5, 6), {
              headers: { "content-type": "application/zip" },
            });
          case "/api/knowledge.search": {
            const input = inputs["knowledge.search"].parse(
              JSON.parse(url.searchParams.get("input") ?? "{}"),
            );
            if (input.project === project && input.unused) {
              return out({
                items: [
                  ...(saved?.state === "in_use" ? [{ ...saved, lastUsed: null }] : []),
                  ...(cleanupAvailable ? [cleanup] : []),
                ],
                topics: [],
              });
            }
            if (
              input.project === project &&
              input.state === "still_true" &&
              saved?.state === "still_true"
            ) {
              return out({ items: [saved, { ...cleanup, state: "still_true" }], topics: [] });
            }
            if (input.words === "notes")
              return out({
                items:
                  input.project === related.project && input.state === "in_use" ? [related] : [],
                topics: [],
              });
            const matches =
              saved &&
              (input.global ? saved.project === null : saved.project === input.project) &&
              (!input.state || input.state === saved.state) &&
              (!input.kind || input.kind === saved.kind) &&
              (!input.topic || input.topic === saved.topic) &&
              (!input.words || saved.title.toLowerCase().includes(input.words.toLowerCase()));
            return out({
              items: input.state === "suggested" ? suggestions : matches ? [saved] : [],
              topics:
                saved?.state === "in_use" && saved.topic ? [{ topic: saved.topic, count: 1 }] : [],
            });
          }
          case "/api/knowledge.get": {
            const input = inputs["knowledge.get"].parse(
              JSON.parse(url.searchParams.get("input") ?? "{}"),
            );
            return out(
              input.id === related.id
                ? related
                : saved?.id === input.id
                  ? saved
                  : suggestions.find(({ id }) => id === input.id),
            );
          }
          case "/api/knowledge.link": {
            const { input } = await req.json();
            expect(inputs["knowledge.link"].parse(input)).toEqual({
              from: memory.id,
              to: related.id,
              how: "part_of",
            });
            if (saved)
              saved = {
                ...saved,
                links: [
                  { id: related.id, title: related.title, relation: "part_of", incoming: false },
                ],
              };
            changed();
            return out(null);
          }
          case "/api/knowledge.save": {
            const { input } = await req.json();
            const change = inputs["knowledge.save"].parse(input);
            if (change.basedOn && refuseEdit) {
              refuseEdit = false;
              return Response.json({
                ok: false,
                problems: [
                  { code: "changed_meanwhile", text: "This entry changed. Open it again." },
                ],
              });
            }
            writes.push(change);
            const version = (saved?.version ?? 0) + 1;
            const entry =
              change.restore === 1 ? (saved?.versions.at(-1) ?? change.entry) : change.entry;
            saved = {
              title: entry.title,
              appliesWhen: entry.appliesWhen,
              body: entry.body,
              id: memory.id,
              project: change.project,
              kind: change.kind ?? saved?.kind ?? "lesson",
              topic: change.topic ?? saved?.topic,
              state: "in_use",
              version,
              versions: [
                {
                  title: entry.title,
                  appliesWhen: entry.appliesWhen,
                  body: entry.body,
                  version,
                  createdAt: version,
                  actor: { service: "app", id: "review" },
                },
                ...(saved?.versions ?? []),
              ],
              sources: [
                { id: "unsafe", kind: "link", ref: "javascript:alert(1)", seenAt: 1 },
                {
                  id: "web",
                  kind: "link",
                  ref: "https://example.test/",
                  quote: "A quote\u202E\u001b[8mhidden\u001b[0m",
                  seenAt: 1,
                },
                { id: "repairable", kind: "link", ref: "https://exam\tple.test/", seenAt: 1 },
              ],
              uses: [
                {
                  id: "use",
                  run,
                  step: "review",
                  version: 1,
                  how: "given",
                  at: 1,
                  verdict: "helped",
                  sentence: "This saved time.",
                },
              ],
              links: saved?.links ?? [],
              decisions: [
                {
                  id: "approval",
                  decision: "approve",
                  version: 1,
                  at: 1,
                  actor: { service: "app", id: "review" },
                  reason: "Worth keeping.",
                },
              ],
            };
            changed();
            return out(saved);
          }
          case "/api/pipeline.list":
          case "/api/run.list":
            return out({ items: [] });
          case "/api/project.trusted_repos.get":
            return out({ repos: [] });
          case "/api/knowledge.decide": {
            const { input } = await req.json();
            const decision = inputs["knowledge.decide"].parse(input);
            calls.push(decision);
            if (calls.length === 1)
              return Response.json({
                ok: false,
                problems: [
                  {
                    code: "changed_meanwhile",
                    text: "A memory changed. Open it again before deciding.",
                  },
                ],
              });
            if (decision.decision === "reject") {
              suggestions = suggestions.filter(
                (item) => !decision.items.some(({ id }) => id === item.id),
              );
            } else if (decision.decision === "restore" && saved)
              saved = { ...saved, state: "in_use", version: saved.version + 1 };
            else if (decision.decision === "retire" && saved) {
              if (decision.items.some(({ id }) => id === cleanup.id)) cleanupAvailable = false;
              saved = { ...saved, state: "retired" };
            } else if (decision.decision === "still_true" && saved)
              saved = { ...saved, state: "in_use" };
            else suggestions = [];
            changed();
            return out(null);
          }
        }
        if (url.pathname.startsWith("/api/")) return new Response(null, { status: 404 });
        const file = Bun.file(
          join(
            import.meta.dir,
            "../dist",
            url.pathname.startsWith("/assets/") ? url.pathname : "index.html",
          ),
        );
        return new Response(file, { headers: { "content-type": file.type } });
      },
    });
    try {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      page.setDefaultTimeout(8000);
      await page.goto(new URL("/inbox", server.url).href);
      const region = page.getByRole("region", { name: "Memory suggestions" });
      await region.getByText(text.body, { exact: true }).first().waitFor();
      expect(await page.locator("#from-agent").count()).toBe(0);
      await page.getByText("4 open", { exact: true }).waitFor();
      expect(await page.getByTestId("inbox-empty").count()).toBe(0);
      await region
        .getByRole("article")
        .first()
        .getByText("Project Site", { exact: true })
        .waitFor();
      await region.getByText("Step review").first().waitFor();
      expect(await region.getByText("From the internet", { exact: true }).count()).toBe(1);
      await region
        .getByText("Open internet suggestions, changes, and replacements one at a time.")
        .waitFor();
      const selectAll = region.getByRole("button", { name: "Select all on this page" });
      await selectAll.focus();
      await page.keyboard.press("Enter");
      suggestions = [global, memory, { ...eligible, version: 2 }, third, arrived];
      changed();
      await region.getByText(arrived.title, { exact: true }).waitFor();
      await region.getByRole("button", { name: "Approve selected (2)" }).click();
      await region.getByText("A memory changed. Open it again before deciding.").waitFor();
      expect(calls[0]).toEqual({
        decision: "approve",
        items: [
          { id: other.id, version: 1 },
          { id: third.id, version: 1 },
        ],
      });
      await region.getByLabel("Select from").selectOption("");
      await selectAll.press("Enter");
      await region.getByRole("button", { name: "Approve selected (1)" }).waitFor();
      await region.getByLabel("Select from").selectOption(project);
      for (const title of [third.title, arrived.title]) {
        await region
          .getByRole("article")
          .filter({ hasText: title })
          .getByRole("checkbox", { name: "Select" })
          .press("Space");
      }
      await region.getByRole("button", { name: "Reject selected (2)" }).press("Enter");
      await region
        .getByRole("textbox", { name: "Reason for these suggestions" })
        .fill("Already documented.");
      await region.getByRole("button", { name: "Reject 2 memories" }).press("Enter");
      await region.getByText(arrived.title, { exact: true }).waitFor({ state: "detached" });
      expect(calls[1]).toEqual({
        decision: "reject",
        reason: "Already documented.",
        items: [
          { id: third.id, version: 1 },
          { id: arrived.id, version: 1 },
        ],
      });
      await region
        .getByRole("article")
        .filter({ hasText: eligible.title })
        .getByRole("button", { name: "Edit and approve" })
        .click();
      await region.getByRole("button", { name: "Approve edited memory" }).waitFor();
      suggestions = [
        memory,
        {
          ...other,
          body: "Use the new cache folder.",
          proposal: {
            action: "edit",
            before: { ...text, body: "Use the old cache folder." },
            reason: "The folder moved.",
          },
        },
      ];
      changed();
      await region.getByRole("button", { name: "Open Another memory", exact: true }).click();
      await region.getByText("Current text").waitFor();
      await region.getByText("Use the old cache folder.").waitFor();
      await region.getByText("Proposed text").waitFor();
      await region.getByText("Use the new cache folder.").waitFor();
      suggestions = [
        memory,
        {
          ...other,
          proposal: {
            action: "replaces",
            before: other,
            otherTitle: "Current cache setup",
            reason: "Use the newer entry.",
          },
        },
      ];
      changed();
      await region.getByText("Retire Another memory", { exact: true }).waitFor();
      await region.getByText("Keep Current cache setup", { exact: true }).waitFor();
      suggestions = [
        memory,
        {
          ...eligible,
          proposal: {
            action: "feedback",
            before: eligible,
            reason: "Two agents reported that this entry was wrong.",
          },
          wrongReports: [
            { id: "one", run, sentence: "The cache path changed." },
            { id: "two", run, sentence: "The service no longer runs." },
          ],
        },
      ];
      changed();
      const reports = region.getByRole("list", { name: "Wrong reports" });
      await reports.getByText("The cache path changed.").waitFor();
      await reports.getByText("The service no longer runs.").waitFor();
      expect(await reports.getByRole("button", { name: "Open run" }).count()).toBe(2);
      await region.getByRole("button", { name: "Keep", exact: true }).waitFor();
      await region.getByRole("button", { name: "Edit", exact: true }).waitFor();
      await region.getByRole("button", { name: "Retire", exact: true }).waitFor();
      suggestions = [memory];
      changed();
      await region
        .getByRole("button", { name: "Approve edited memory" })
        .waitFor({ state: "detached" });
      await region.getByRole("button", { name: "Open Cache setup", exact: true }).press("Enter");
      expect(await region.getByRole("button", { name: "Approve", exact: true }).isEnabled()).toBe(
        true,
      );
      await region.getByRole("button", { name: "Edit and approve" }).first().click();
      await region
        .getByRole("textbox", { name: "Memory", exact: true })
        .fill("Use the local cache.");
      await region.getByRole("button", { name: "Approve edited memory" }).click();
      await region.waitFor({ state: "detached" });
      await page.getByTestId("inbox-empty").waitFor();
      expect(calls[2]).toMatchObject({
        decision: "approve",
        items: [{ id: memory.id, version: 1 }],
        edit: { body: "Use the local cache." },
      });
      suggestions = [third];
      await page.goto(
        new URL(`/projects/${project}/knowledge?item=${third.id}&version=2`, server.url).href,
      );
      await page
        .getByRole("status")
        .filter({ hasText: "This item changed from version 2 to 1" })
        .waitFor();
      expect(await page.getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
      await page.goto(
        new URL(`/projects/${project}/knowledge?item=${third.id}&version=1`, server.url).href,
      );
      await Promise.all([
        page.waitForResponse(
          (response) => new URL(response.url()).pathname === "/api/knowledge.decide",
        ),
        page.getByRole("button", { name: "Reject", exact: true }).click(),
      ]);
      expect(calls.at(-1)).toMatchObject({
        decision: "reject",
        items: [{ id: third.id, version: 1 }],
      });
      suggestions = [global];
      await page.goto(new URL(`/agents/knowledge?item=${global.id}&version=1`, server.url).href);
      await Promise.all([
        page.waitForResponse(
          (response) => new URL(response.url()).pathname === "/api/knowledge.decide",
        ),
        page.getByRole("button", { name: "Approve", exact: true }).click(),
      ]);
      expect(calls.at(-1)).toMatchObject({
        decision: "approve",
        items: [{ id: global.id, version: 1 }],
      });
      await page.goto(new URL("/agents", server.url).href);
      await page.getByRole("button", { name: "Knowledge", exact: true }).click();
      await page.waitForURL("**/agents/knowledge");
      await page.goto(new URL("/agents/memories", server.url).href);
      await page.getByRole("heading", { name: "Knowledge", exact: true }).waitFor();
      await page.getByText("No entries yet", { exact: false }).waitFor();
      const add = page.getByRole("button", { name: "Add entry" });
      await add.press("Enter");
      await page.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
      expect(await add.evaluate((button) => button === document.activeElement)).toBe(true);
      await add.press("Enter");
      await page
        .getByLabel("Scope")
        .getByRole("option", { name: "Site" })
        .waitFor({ state: "attached" });
      expect(await page.getByLabel("Scope").inputValue()).toBe("");
      await page.getByLabel("Title").fill("Handwritten");
      await page.getByLabel("When it applies").fill("When running locally.");
      await page
        .getByRole("textbox", { name: "Entry text", exact: true })
        .fill("Keep the first text.");
      await page.getByLabel("Kind", { exact: true }).selectOption("finding");
      await page.getByLabel("Topic", { exact: true }).fill("Tests");
      await page.getByRole("button", { name: "Save entry" }).click();
      const entry = page.getByRole("button", { name: /Handwritten/ });
      await page.getByRole("searchbox", { name: "Search knowledge" }).fill("missing");
      await page.getByRole("searchbox", { name: "Search knowledge" }).press("Enter");
      await page.getByText("No matching entries", { exact: false }).waitFor();
      await page.getByRole("searchbox", { name: "Search knowledge" }).fill("Handwritten");
      await page.getByLabel("Filter by kind").selectOption("finding");
      await page.getByLabel("Filter by topic").selectOption("Tests");
      await page.getByLabel("Filter by state").selectOption("in_use");
      await page.waitForURL(/state=in_use/);
      expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
        words: "Handwritten",
        kind: "finding",
        topic: "Tests",
        state: "in_use",
      });
      await page.reload();
      await entry.press("Enter");
      const details = page.getByRole("region", { name: "Entry details" });
      await details.getByText("javascript:alert(1)", { exact: true }).waitFor();
      expect(await details.getByRole("link", { name: "javascript:alert(1)" }).count()).toBe(0);
      expect(
        await details.getByRole("link", { name: "https://example.test/" }).getAttribute("rel"),
      ).toContain("noreferrer");
      expect(
        await details.getByRole("link", { name: "https://example.test/" }).getAttribute("target"),
      ).toBe("_blank");
      expect(await details.getByRole("link").count()).toBe(1);
      await details.getByText("A quote[U+202E][U+001B][8mhidden[U+001B][0m").waitFor();
      await details.getByText("This saved time.", { exact: false }).waitFor();
      await details.getByText("Worth keeping.", { exact: false }).waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await entry.click();
      expect(
        await details
          .getByRole("heading")
          .first()
          .evaluate((heading) => heading === document.activeElement),
      ).toBe(true);
      const edit = details
        .getByRole("button", { name: "Edit", exact: true })
        .and(page.locator(":enabled"));
      await edit.press("Enter");
      await page.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
      expect(await edit.evaluate((button) => button === document.activeElement)).toBe(true);
      await edit.press("Enter");
      expect(await page.getByLabel("Kind", { exact: true }).inputValue()).toBe("finding");
      expect(await page.getByLabel("Topic", { exact: true }).inputValue()).toBe("Tests");
      await page
        .getByRole("textbox", { name: "Entry text", exact: true })
        .fill("Use the second text.");
      await page.getByLabel("Scope").selectOption(project);
      await page.getByRole("button", { name: "Save entry" }).click();
      const alert = page
        .getByRole("alert")
        .filter({ hasText: "This entry changed. Open it again." });
      await alert.waitFor();
      expect(await alert.evaluate((alert) => alert.parentElement === document.activeElement)).toBe(
        true,
      );
      await page.getByRole("button", { name: "Save entry" }).click();
      await entry.waitFor({ state: "detached" });

      await page.goto(new URL(`/projects/${project}`, server.url).href);
      await page.getByRole("button", { name: "Knowledge", exact: true }).click();
      await page.goto(new URL(`/projects/${project}/memories?state=in_use`, server.url).href);
      await entry.click();
      await page.getByText("Use the second text.").waitFor();
      await details.getByRole("button", { name: "Connect", exact: true }).click();
      await details.getByLabel("Relationship", { exact: false }).selectOption("part_of");
      const connectSearch = details.getByRole("searchbox", { name: "Search entries to connect" });
      await connectSearch.fill("notes");
      await connectSearch.press("Enter");
      await details.getByRole("button", { name: related.title }).click();
      await details.getByText("Part of", { exact: false }).waitFor();
      await details.getByRole("button", { name: related.title }).click();
      await details.getByText(related.body).waitFor();
      await details.getByText("From the internet", { exact: true }).waitFor();
      const at = (ms: number) => page.evaluate((ms) => new Date(ms).toLocaleString(), ms);
      const lines = async (heading: string) =>
        (
          await details
            .locator(`h3:text-is("${heading}") + ul > li, h3:text-is("${heading}") + p + ul > li`)
            .allInnerTexts()
        ).map((line) => line.replace(/\s+/g, " "));
      expect(await lines("Sources")).toEqual([
        `Run ${run} · ${await at(1_000)}`,
        `abcdef0 · ${await at(2_000)}`,
      ]);
      expect(await details.getByRole("link").count()).toBe(0);
      expect(await lines("Connected entries")).toEqual(["Supported by Handwritten"]);
      await details.getByText("Helped 1 · Not needed 1 · Wrong 1", { exact: true }).waitFor();
      expect(await lines("Use and feedback")).toEqual([
        `Read by third · Run ${run} · ${await at(5_000)} Wrong · It is outdated.`,
        `Read by second · Run ${run} · ${await at(4_000)} · Version 1 Not needed`,
        `Given to first · Run ${run} · ${await at(3_000)} · Version 1 Helped`,
      ]);
      await details.getByText(`Edited by Owner · ${await at(9_000)}`, { exact: true }).waitFor();
      await details
        .getByText(`Approved by Owner · ${await at(2_000)} · Good notes.`, { exact: true })
        .waitFor();
      await details.getByText("Version 1", { exact: true }).last().click();
      await details.getByText("The first notes.").waitFor();
      await details
        .getByRole("button", { name: `Run ${run}` })
        .first()
        .click();
      await page.waitForURL(`**/runs/${run}`);
      await page.goBack();
      await entry.click();
      await page.getByText("Version 1", { exact: true }).click();
      await page.getByRole("button", { name: "Restore this version" }).click();
      await entry.click();
      await page.getByText("Keep the first text.").first().waitFor();
      if (saved) saved = { ...saved, state: "still_true" };
      changed();
      await page.getByLabel("Filter by state").selectOption("still_true");
      await page.getByRole("checkbox", { name: "Select Handwritten" }).press("Space");
      await page.getByRole("checkbox", { name: `Select ${cleanup.title}` }).press("Space");
      await page.getByRole("button", { name: "Still true for selected (2)" }).press("Enter");
      expect(calls.at(-1)).toMatchObject({
        decision: "still_true",
        items: [{ id: memory.id }, { id: cleanup.id }],
      });
      await page.getByLabel("Filter by state").selectOption("in_use");
      await entry.click();
      const retire = page.getByRole("button", { name: "Retire", exact: true });
      page.once("dialog", async (dialog) => {
        expect(dialog.message()).toContain("removed from future attempts");
        await dialog.dismiss();
      });
      await retire.click();
      expect(await entry.count()).toBe(1);
      page.once("dialog", (dialog) => dialog.accept());
      await retire.click();
      await entry.waitFor({ state: "detached" });
      await page.getByLabel("Filter by state").selectOption("retired");
      await entry.click();
      await page
        .getByRole("button", { name: "Restore to use" })
        .and(page.locator(":enabled"))
        .press("Enter");
      await details.getByRole("button", { name: "Edit", exact: true }).waitFor();
      await page.getByLabel("Filter by state").selectOption("unused");
      await page.getByText("Never used", { exact: true }).waitFor();
      const oldest = await page.evaluate(() => new Date(1000).toLocaleDateString());
      await page.getByText(`Last used ${oldest}`).waitFor();
      await page.getByRole("checkbox", { name: "Select Handwritten" }).press("Space");
      await page.getByRole("checkbox", { name: `Select ${cleanup.title}` }).press("Space");
      await page.getByRole("button", { name: "Retire selected (2)" }).press("Enter");
      await page.getByText("No matching entries", { exact: false }).waitFor();
      expect(calls.at(-1)).toMatchObject({
        decision: "retire",
        items: [{ id: memory.id }, { id: cleanup.id }],
      });
      await page
        .getByRole("checkbox", { name: "Include retired and rejected entries" })
        .press("Space");
      await page.getByRole("button", { name: "Download as files" }).press("Enter");
      await page
        .getByText("This download exceeds 64 MiB or 10,000 entries.", { exact: true })
        .waitFor();
      const downloaded = page.waitForEvent("download");
      await page.getByRole("button", { name: "Download as files" }).press("Enter");
      expect((await downloaded).suggestedFilename()).toBe("project-knowledge.zip");
      expect(downloads).toEqual([{ project, includeArchived: true }]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      expect(writes).toMatchObject([
        { project: null, entry: { body: "Keep the first text." } },
        { project, basedOn: 1, entry: { body: "Use the second text." } },
        { project, basedOn: 2, restore: 1 },
      ]);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  45_000,
);
