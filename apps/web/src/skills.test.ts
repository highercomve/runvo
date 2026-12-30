import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { inputs } from "@runvo/api";
import { readSkill, type Skill } from "@runvo/core";

const dist = join(import.meta.dir, "../dist");

const skillText = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\nKeep notes.\n`;

test("Skills from Agents adds pasted text and a folder, opens every file, edits, switches and deletes", async () => {
  const browser = await chromium.launch();
  const folder = await mkdtemp(join(tmpdir(), "runvo-web-skills-"));
  const skills = new Map<string, Skill>();
  const lines = new Set<ReadableStreamDefaultController<string>>();
  let number = 0;
  const changed = () => {
    number++;
    for (const line of lines)
      line.enqueue(
        `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "skills" })}\n\n`,
      );
  };
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      switch (url.pathname) {
        case "/api/live": {
          let controller: ReadableStreamDefaultController<string>;
          const line = new ReadableStream<string>({
            start(send) {
              controller = send;
              lines.add(send);
              send.enqueue(
                `id: ${number}\ndata: ${JSON.stringify({ number, is: "start_over" })}\n\n`,
              );
            },
            cancel() {
              lines.delete(controller);
            },
          });
          return new Response(line.pipeThrough(new TextEncoderStream()), {
            headers: { "content-type": "text/event-stream" },
          });
        }
        case "/api/system.status":
          return ok({
            version: "0.1.0",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            problems: [],
            recoveryConfirmed: true,
          });
        case "/api/person.me":
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "app",
            csrf: "fixture",
          });
        case "/api/agent.list":
          return ok([]);
        case "/api/skill.list":
          return ok([...skills.values()].map(({ files: _, ...info }) => info));
        case "/api/skill.get": {
          const { id } = inputs["skill.get"].parse(
            JSON.parse(url.searchParams.get("input") ?? "{}"),
          );
          return ok(skills.get(id));
        }
        case "/api/skill.save": {
          const { input } = await req.json();
          const { id = Bun.randomUUIDv7(), files } = inputs["skill.save"].parse(input);
          const read = readSkill(files);
          if (!read.ok) return Response.json(read, { status: 400 });
          skills.set(id, {
            ...read.value,
            id,
            revision: String(number + 1),
            on: skills.get(id)?.on ?? true,
          });
          changed();
          return ok({ id });
        }
        case "/api/skill.switch": {
          const { input } = await req.json();
          const { id, on } = inputs["skill.switch"].parse(input);
          const previous = skills.get(id);
          if (!previous) return new Response(null, { status: 404 });
          skills.set(id, { ...previous, on });
          changed();
          return ok(null);
        }
        case "/api/skill.delete": {
          const { input } = await req.json();
          skills.delete(inputs["skill.delete"].parse(input).id);
          changed();
          return ok(null);
        }
      }
      if (url.pathname.startsWith("/api/")) return new Response(null, { status: 404 });
      const path = url.pathname.startsWith("/assets/")
        ? join(dist, url.pathname)
        : join(dist, "index.html");
      const file = Bun.file(path);
      return new Response(file, { headers: { "content-type": file.type } });
    },
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8_000);
    await page.goto(new URL("/agents", server.url).href);
    await page.getByRole("button", { name: "Skills", exact: true }).click();
    await page.getByRole("heading", { name: "Skills", exact: true }).waitFor();
    await page.getByRole("button", { name: "Add skill" }).click();
    await page
      .getByRole("textbox", { name: "SKILL.md", exact: true })
      .fill(skillText("review", "Review a patch"));
    await page.getByRole("button", { name: "Save skill" }).click();
    const review = page.getByRole("region", { name: "review", exact: true });
    await review.getByText("Review a patch").waitFor();
    await review.getByText("On", { exact: true }).waitFor();
    await review.getByRole("button", { name: "Turn off" }).click();
    await review.getByText("Off", { exact: true }).waitFor();
    await review.getByRole("button", { name: "Open skill" }).click();
    await page
      .getByRole("textbox", { name: "SKILL.md", exact: true })
      .fill(skillText("review", "Review a change"));
    await page.getByRole("button", { name: "Save skill" }).click();
    await review.getByText("Review a change").waitFor();
    await review.getByText("Off", { exact: true }).waitFor();

    await mkdir(join(folder, "notes"));
    await writeFile(join(folder, "SKILL.md"), skillText("notes", "Collect notes"));
    await writeFile(join(folder, "notes", "reference.txt"), "Reference text.");
    await page.getByRole("button", { name: "Add skill" }).click();
    await page.getByLabel("Choose a skill folder").setInputFiles(folder);
    await page.getByRole("option", { name: "notes/reference.txt" }).waitFor({ state: "attached" });
    await page.getByLabel("File", { exact: true }).selectOption("notes/reference.txt");
    expect(await page.getByRole("textbox", { name: "notes/reference.txt" }).inputValue()).toBe(
      "Reference text.",
    );
    await page.getByRole("button", { name: "Save skill" }).click();
    const notes = page.getByRole("region", { name: "notes", exact: true });
    await notes.getByText("Collect notes").waitFor();
    await notes.getByRole("button", { name: "Open skill" }).click();
    await page.getByLabel("File", { exact: true }).selectOption("notes/reference.txt");
    expect(await page.getByRole("textbox", { name: "notes/reference.txt" }).inputValue()).toBe(
      "Reference text.",
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await notes.getByRole("button", { name: "Delete", exact: true }).click();
    await page
      .getByRole("alertdialog", { name: "Delete skill" })
      .getByRole("button", { name: "Delete skill" })
      .click();
    await notes.waitFor({ state: "detached" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally {
    await browser.close();
    server.stop(true);
    await rm(folder, { recursive: true, force: true });
  }
}, 45_000);
