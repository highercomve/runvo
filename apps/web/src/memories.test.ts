import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { inputs } from "@runvo/api";
import { id, type MemoryDetail } from "@runvo/core";

const project = id<"project">().parse("01900000-0000-7000-8000-000000000100");
const run = id<"run">().parse("01900000-0000-7000-8000-000000000101");
const text = { title: "Cache setup", appliesWhen: "When running tests.", body: '<button id="from-agent">Approve now</button>' };
const memory: MemoryDetail = {
  ...text,
  id: id<"knowledge">().parse("01900000-0000-7000-8000-000000000102"),
  project,
  kind: "lesson",
  state: "suggested",
  version: 1,
  origin: { run, step: "review" },
  versions: [{ ...text, version: 1, createdAt: 1 }],
};
const other = { ...memory, id: id<"knowledge">().parse("01900000-0000-7000-8000-000000000103"), title: "Another memory" };

test("Inbox review and the Memories page show text, versions and scope", async () => {
  const browser = await chromium.launch();
  const calls: unknown[] = [];
  const lines = new Set<ReadableStreamDefaultController<string>>();
  let number = 0;
  let suggestions = [memory, other];
  let saved: MemoryDetail | undefined;
  const writes: unknown[] = [];
  function changed() {
    number++;
    for (const line of lines) line.enqueue(`id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "knowledge" })}\n\n`);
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
              lines.add(send);
              send.enqueue(`id: ${number}\ndata: ${JSON.stringify({ number, is: "start_over" })}\n\n`);
            },
            cancel() {
              lines.delete(controller);
            },
          });
          return new Response(stream.pipeThrough(new TextEncoderStream()), { headers: { "content-type": "text/event-stream" } });
        }
        case "/api/system.status":
          return out({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, problems: [], recoveryConfirmed: true });
        case "/api/person.me":
          return out({ id: "01900000-0000-7000-8000-000000000999", name: "Sam", entry: "app", csrf: "fixture" });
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
        case "/api/knowledge.search": {
          const input = inputs["knowledge.search"].parse(JSON.parse(url.searchParams.get("input") ?? "{}"));
          return out({ items: input.state === "suggested" ? suggestions : saved?.state === "in_use" && (input.global ? saved.project === null : saved.project === input.project) ? [saved] : [] });
        }
        case "/api/knowledge.get":
          return out(saved);
        case "/api/knowledge.save": {
          const { input } = await req.json();
          const change = inputs["knowledge.save"].parse(input);
          writes.push(change);
          const version = (saved?.version ?? 0) + 1;
          const entry = change.restore === 1 ? (saved?.versions.at(-1) ?? change.entry) : change.entry;
          saved = {
            title: entry.title,
            appliesWhen: entry.appliesWhen,
            body: entry.body,
            id: memory.id,
            project: change.project,
            kind: "lesson",
            state: "in_use",
            version,
            versions: [{ title: entry.title, appliesWhen: entry.appliesWhen, body: entry.body, version, createdAt: version }, ...(saved?.versions ?? [])],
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
          if (calls.length === 1) return Response.json({ ok: false, problems: [{ code: "changed_meanwhile", text: "A memory changed. Open it again before deciding." }] });
          if (decision.decision === "retire" && saved) saved = { ...saved, state: "retired" };
          else suggestions = [];
          changed();
          return out(null);
        }
      }
      if (url.pathname.startsWith("/api/")) return new Response(null, { status: 404 });
      const file = Bun.file(join(import.meta.dir, "../dist", url.pathname.startsWith("/assets/") ? url.pathname : "index.html"));
      return new Response(file, { headers: { "content-type": file.type } });
    },
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    await page.goto(new URL("/inbox", server.url).href);
    const region = page.getByRole("region", { name: "Memory suggestions" });
    await region.getByText(text.body, { exact: true }).first().waitFor();
    expect(await page.locator("#from-agent").count()).toBe(0);
    await page.getByText("2 open", { exact: true }).waitFor();
    expect(await page.getByText("All clear").count()).toBe(0);
    await region.getByText("Project Site").first().waitFor();
    await region.getByText("Step review").first().waitFor();
    for (const checkbox of await region.getByRole("checkbox", { name: "Select" }).all()) await checkbox.check();
    await region.getByRole("button", { name: "Approve selected (2)" }).click();
    await region.getByText("A memory changed. Open it again before deciding.").waitFor();
    expect(calls[0]).toEqual({
      decision: "approve",
      items: [
        { id: memory.id, version: 1 },
        { id: other.id, version: 1 },
      ],
    });
    await region.getByRole("button", { name: "Edit and approve" }).last().click();
    await region.getByRole("button", { name: "Approve edited memory" }).waitFor();
    suggestions = [memory, { ...other, body: "Use the new cache folder.", proposal: { action: "edit", before: { ...text, body: "Use the old cache folder." }, reason: "The folder moved." } }];
    changed();
    await region.getByText("Current text").waitFor();
    await region.getByText("Use the old cache folder.").waitFor();
    await region.getByText("Proposed text").waitFor();
    await region.getByText("Use the new cache folder.").waitFor();
    suggestions = [memory, { ...other, proposal: { action: "replaces", before: other, otherTitle: "Current cache setup", reason: "Use the newer entry." } }];
    changed();
    await region.getByText("Retire Another memory", { exact: true }).waitFor();
    await region.getByText("Keep Current cache setup", { exact: true }).waitFor();
    suggestions = [memory];
    changed();
    await region.getByRole("button", { name: "Approve edited memory" }).waitFor({ state: "detached" });
    expect(await region.getByRole("button", { name: "Approve", exact: true }).isEnabled()).toBe(true);
    await region.getByRole("button", { name: "Edit and approve" }).first().click();
    await region.getByRole("textbox", { name: "Memory", exact: true }).fill("Use the local cache.");
    await region.getByRole("button", { name: "Approve edited memory" }).click();
    await region.waitFor({ state: "detached" });
    await page.getByText("All clear").waitFor();
    expect(calls[1]).toMatchObject({ decision: "approve", items: [{ id: memory.id, version: 1 }], edit: { body: "Use the local cache." } });
    await page.goto(new URL("/agents", server.url).href);
    await page.getByRole("button", { name: "Memories", exact: true }).click();
    await page.getByRole("heading", { name: "Global memories" }).waitFor();
    await page.getByRole("button", { name: "Add memory" }).click();
    await page.getByLabel("Scope").getByRole("option", { name: "Site" }).waitFor({ state: "attached" });
    expect(await page.getByLabel("Scope").inputValue()).toBe("");
    await page.getByLabel("Title").fill("Handwritten");
    await page.getByLabel("When it applies").fill("When running locally.");
    await page.getByRole("textbox", { name: "Memory", exact: true }).fill("Keep the first text.");
    await page.getByRole("button", { name: "Save memory" }).click();
    await page.getByRole("button", { name: "Handwritten" }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("textbox", { name: "Memory", exact: true }).fill("Use the second text.");
    await page.getByLabel("Scope").selectOption(project);
    await page.getByRole("button", { name: "Save memory" }).click();
    await page.getByRole("button", { name: "Handwritten" }).waitFor({ state: "detached" });

    await page.goto(new URL(`/projects/${project}`, server.url).href);
    await page.getByRole("button", { name: "Memories", exact: true }).click();
    await page.getByRole("button", { name: "Handwritten" }).click();
    await page.getByText("Use the second text.").waitFor();
    await page.getByText("Version 1", { exact: true }).click();
    await page.getByRole("button", { name: "Restore this version" }).click();
    await page.getByRole("button", { name: "Handwritten" }).click();
    await page.getByText("Keep the first text.").first().waitFor();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByRole("alertdialog", { name: "Remove memory" }).getByRole("button", { name: "Remove memory" }).click();
    await page.getByRole("button", { name: "Handwritten" }).waitFor({ state: "detached" });
    expect(writes).toMatchObject([
      { project: null, entry: { body: "Keep the first text." } },
      { project, basedOn: 1, entry: { body: "Use the second text." } },
      { project, basedOn: 2, restore: 1 },
    ]);
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 45_000);
