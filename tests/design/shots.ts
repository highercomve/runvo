import { copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
  type Request,
} from "@playwright/test";
import { approval, now, pipelineName, projectName, world, worldForFirstUse } from "./world";

const originalsBudget = 12_900_000; // Leave 7 MB for artifacts and room for the manifest and challenge.
const root = resolve(import.meta.dir, "../..");
const memory = "/dev/shm";

type View = {
  name: string;
  shows: string;
  path: string;
  ready: (page: Page) => Promise<void>;
  prepare?: () => () => void;
  guest?: boolean;
  loading?: boolean;
  phoneOnly?: boolean;
  live?: boolean;
  /** This part scrolls by itself. It is drawn at its full height. */
  whole?: string;
  /** A long picture gets the share of so many. */
  share?: number;
  /** Other widths than the usual ones: wide, narrow. */
  widths?: [number, number];
};

type Entry = { file: string; shows: string; width: number; height: number; theme: string };

export function views(w: Awaited<ReturnType<typeof world>>): View[] {
  const project = `/projects/${w.project}`;
  const pipeline = `${project}/pipelines/${w.pipeline}`;
  const run = (id: string) => `/runs/${id}?step=check-guide`;
  const text = (value: string) => (page: Page) =>
    page.getByText(value, { exact: true }).first().waitFor();
  const selector = (value: string) => (page: Page) => page.locator(value).first().waitFor();
  const state = (name: string) => (page: Page) => page.getByTestId(name).waitFor();
  const heading = selector("main h1");
  return [
    {
      name: "first-use",
      shows: "First use, owner setup form",
      path: "/",
      guest: true,
      ready: selector("#setup-code"),
    },
    {
      name: "sign-in",
      shows: "Returning owner sign-in",
      path: "/",
      guest: true,
      ready: selector("#signin-password"),
    },
    {
      name: "overview",
      shows: "Overview, projects and recent runs",
      path: "/",
      ready: text(projectName),
      live: true,
    },
    {
      name: "settings-menu",
      shows: "Overview navigation menu open",
      path: "/",
      phoneOnly: true,
      live: true,
      ready: async (page) => {
        await text(projectName)(page);
        await page.locator('button[aria-controls="page-menu"]').click();
        await page.locator("#page-menu").waitFor();
      },
    },
    {
      name: "project",
      shows: "Project with a long pipeline name and recent runs",
      path: project,
      ready: text(pipelineName),
      live: true,
      share: 2,
    },
    {
      name: "project-empty",
      shows: "Empty project with no pipelines",
      path: `/projects/${w.empty}`,
      ready: state("project-empty"),
      live: true,
    },
    {
      name: "pipeline",
      shows: "Pipeline, inputs, steps and run history",
      path: pipeline,
      ready: heading,
    },
    {
      name: "pipeline-triggers",
      shows: "Pipeline schedule with a Friday proof",
      path: pipeline,
      ready: async (page) => {
        const schedule = page.getByText("Friday proof", { exact: true }).first();
        await schedule.waitFor();
        await schedule.scrollIntoViewIfNeeded();
      },
    },
    {
      name: "run-activity",
      shows: "Running guide check, agent activity opened",
      path: run(w.running),
      ready: text(
        "The orchard diversion adds 600 metres. Two distance markers already agree with the new route.",
      ),
    },
    {
      name: "run-failed",
      shows: "Failed guide check with failure text and actions",
      path: run(w.failed),
      ready: (page) =>
        page
          .getByText("The elevation chart was missing a caption.", { exact: false })
          .first()
          .waitFor(),
    },
    {
      name: "run-waiting",
      shows: "Run waiting for publishing approval",
      path: run(w.waiting),
      ready: text(approval),
    },
    {
      name: "inbox-question",
      shows: "Inbox, focused winter-route question and approval",
      path: `/inbox?ask=${w.asked}`,
      ready: selector(`#ask-${w.asked}`),
    },
    {
      name: "inbox-approval",
      shows: "Inbox, focused approval and question",
      path: `/inbox?ask=${w.approved}`,
      ready: async (page) => {
        const item = page.locator(`#ask-${w.approved}`);
        await item.waitFor();
        await item.scrollIntoViewIfNeeded();
      },
    },
    {
      name: "run-error",
      shows: "Error opening a missing run",
      path: run(w.missing),
      ready: selector('main [role="alert"]'),
    },
    {
      name: "stop-dialog",
      shows: "Overview with the stop-everything confirmation open",
      path: "/",
      live: true,
      ready: async (page) => {
        await page.getByTestId("open-stop-dialog").click();
        await page.getByRole("alertdialog").waitFor();
      },
    },
    {
      name: "knowledge",
      shows: "Project knowledge with an approved lesson",
      path: `${project}/knowledge?item=${w.knowledge}`,
      ready: text("Write the distance in the caption"),
    },
    {
      name: "ideas",
      shows: "Project idea board and selected idea",
      path: `${project}/ideas?idea=${w.idea}`,
      ready: text("Add a fold-out route finder for the winter guide"),
    },
    {
      name: "connections",
      shows: "Connections and secrets with a paused workshop connection",
      path: "/connections-and-secrets",
      ready: text("Guide workshop"),
    },
    {
      name: "agents",
      shows: "Agent connections and model choices",
      path: "/agents",
      ready: heading,
    },
    {
      name: "saved-agents",
      shows: "Saved agent list",
      path: "/agents/saved",
      ready: text("Proof reader"),
    },
    {
      name: "saved-agent",
      shows: "Saved proof reader configuration",
      path: "/agents/saved/view/Proof%20reader",
      ready: heading,
    },
    { name: "new-agent", shows: "New saved agent form", path: "/agents/saved/new", ready: heading },
    { name: "tools", shows: "Agent tool connections", path: "/agents/tools", ready: heading },
    { name: "skills", shows: "Shared skills settings", path: "/agents/skills", ready: heading },
    {
      name: "global-knowledge",
      shows: "Global knowledge library",
      path: "/agents/knowledge",
      ready: heading,
    },
    { name: "global-ideas", shows: "Global idea board", path: "/agents/ideas", ready: heading },
    {
      name: "global-memories",
      shows: "Global memories library",
      path: "/agents/memories",
      ready: heading,
    },
    {
      name: "project-memories",
      shows: "Project memories library",
      path: `${project}/memories`,
      ready: heading,
    },
    {
      name: "learning",
      shows: "Learning log for an unavailable execution",
      path: `${project}/knowledge/learning/${w.terminal}`,
      ready: heading,
    },
    {
      name: "new-pipeline",
      shows: "New pipeline and examples",
      path: `${project}/pipelines/new`,
      ready: heading,
    },
    {
      name: "edit-pipeline",
      shows: "Pipeline editor with the guide workflow",
      path: `${pipeline}/edit`,
      ready: state("editor-yaml-tab"),
    },
    {
      name: "copy-pipeline",
      shows: "Copy pipeline editor",
      path: `${pipeline}/copy`,
      ready: state("editor-yaml-tab"),
    },
    { name: "keys", shows: "Access keys settings without any keys", path: "/keys", ready: heading },
    { name: "recovery", shows: "Recovery key settings", path: "/recovery-key", ready: heading },
    { name: "backups", shows: "Backup settings", path: "/backups", ready: heading },
    { name: "go-live", shows: "Go live settings", path: "/go-live", ready: heading },
    {
      name: "notifications",
      shows: "Notification settings",
      path: "/notifications",
      ready: heading,
    },
    {
      name: "agent-sign-in",
      shows: "Agent sign-in with no active terminal",
      path: `/agents/sign-in/${w.terminal}`,
      ready: heading,
    },
    {
      name: "tool-sign-in",
      shows: "Tool sign-in with no active terminal",
      path: `/agents/tools/sign-in/${w.terminal}`,
      ready: heading,
    },
    {
      name: "pipeline-loading",
      shows: "Pipeline with its first response pending",
      path: pipeline,
      loading: true,
      ready: selector('main [role="status"][aria-busy="true"]'),
    },
    {
      name: "artifact-preview",
      shows: "Image artifact preview open on a run",
      path: run(w.failed),
      ready: async (page) => {
        await page
          .getByText("proof-preview.png", { exact: true })
          .locator("../..")
          .getByTestId("preview-artifact")
          .click();
        await page.getByRole("img", { name: "proof-preview.png" }).evaluate((element) => {
          if (element instanceof HTMLImageElement) return element.decode();
        });
      },
    },
    {
      name: "inbox-empty",
      shows: "Inbox, all requests and suggestions cleared",
      path: "/inbox",
      ready: state("inbox-empty"),
      prepare: w.clearInbox,
    },
    {
      name: "chat-empty",
      shows: "Chat greeting, example prompts, and connections",
      path: "/chat",
      ready: text("What are we working on?"),
      widths: [1400, 360],
    },
    {
      name: "chat-model-menu",
      shows: "Model picker with providers, favourites, model search and reasoning",
      path: "/chat",
      widths: [1400, 360],
      ready: async (page) => {
        await page.getByRole("button", { name: /^Model: Claude Opus/ }).click();
        await page.getByRole("button", { name: "Claude Opus 5.6", exact: true }).waitFor();
      },
    },
    {
      name: "about",
      shows: "Versions of everything that runs",
      path: "/about",
      ready: text("Claude Code"),
    },
    {
      name: "chat",
      shows: "A long conversation with the main agent, everything folded",
      path: `/chat?conversation=${w.chat}`,
      ready: text("And now the proof, please."),
      whole: ".chat-log",
      widths: [1400, 360],
    },
    {
      name: "chat-cards",
      shows: "A proposed start, choices for the owner, and an approval from an inspected run",
      path: `/chat?conversation=${w.cardsChat}`,
      ready: text("Which edition should the proof show?"),
      whole: ".chat-log",
      widths: [1400, 360],
      share: 2,
    },
    {
      name: "chat-secret",
      shows: "A main agent secret request with protected fields and choice of where it goes",
      path: `/chat?conversation=${w.secretsChat}`,
      ready: text("Secret request"),
      whole: ".chat-log",
      widths: [1400, 360],
    },
    // In three parts, since one picture of everything is larger than its share.
    ...[
      {
        name: "looking",
        shows: "thinking, a command, a file, a search and a helper",
        lines: [0, 1],
      },
      { name: "changing", shows: "changes, output, a failure, the web and a tool", lines: [2] },
      { name: "going-on", shows: "the turn that goes on and the background", lines: [] },
    ].map(
      ({ name, shows, lines }): View => ({
        name: `chat-${name}`,
        shows: `The same conversation with these opened: ${shows}`,
        path: `/chat?conversation=${w.chat}`,
        whole: ".chat-log",
        widths: [1400, 360],
        share: 3,
        ready: async (page) => {
          const turn = page.locator(".chat-turn").nth(lines.length ? 0 : 2);
          await turn.waitFor();
          if (lines.length)
            await turn.getByRole("button", { name: /^Worked for .* steps$/ }).click();
          else await page.getByRole("button", { name: "Details" }).click();
          const calls = turn.locator(".chat-answer > :is(.call, .call-group)");
          for (const line of lines.length ? lines : [0, 1]) {
            const closed = calls.nth(line).locator('.call-line[aria-expanded="false"]');
            while (await closed.count()) await closed.first().click();
          }
        },
      }),
    ),
    {
      name: "chat-active-runs",
      shows: "The newest messages and the active runs above the message box",
      path: `/chat?conversation=${w.runsChat}`,
      ready: async (page) => {
        await page.getByText("Review trail note 10.", { exact: true }).waitFor();
        await page.getByRole("button", { name: /2 runs/ }).click();
      },
      widths: [1440, 390],
    },
    {
      name: "chat-run-question",
      shows: "A run by the turn that started it, with its approval and the active runs bar",
      path: `/chat?conversation=${w.runsChat}`,
      ready: async (page) => {
        await page.getByRole("button", { name: /2 runs/ }).click();
        await page
          .getByRole("region", { name: "Active runs" })
          .getByRole("button", { name: /Winter field guide/ })
          .click();
        const approval = page.getByRole("region", { name: /Approval: Review before publishing/ });
        const run = page.getByRole("region", { name: "Live run" }).filter({ has: approval });
        await run.evaluate((element) => element.scrollIntoView({ block: "start" }));
      },
      widths: [1440, 390],
    },
  ];
}

export async function buildApp(dir: string) {
  const result = Bun.spawn(
    [
      process.execPath,
      join(root, "node_modules/vite/bin/vite.js"),
      "build",
      "--configLoader",
      "runner",
      "--emptyOutDir",
      "--outDir",
      dir,
      "--bypass-lock",
    ],
    {
      cwd: join(root, "apps/web"),
      env: { ...process.env, TMPDIR: memory },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (await result.exited) throw new Error("Could not build the app for pictures.");
}

async function ready(page: Page, view: View) {
  await view.ready(page);
  if (!view.loading) {
    if (view.live) await page.locator('[data-connection="connected"]').waitFor();
    await page.locator('[aria-busy="true"]:visible').first().waitFor({ state: "hidden" });
  }
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

function trackRequests(page: Page, view: View) {
  const pending = new Set<Request>();
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      request.headers().accept?.includes("text/event-stream") ||
      // Chromium reports the shared worker script from the page without its completion.
      /^\/assets\/live-worker-[\w-]+\.js$/.test(path) ||
      (view.loading && path === "/api/pipeline.get")
    )
      return;
    pending.add(request);
  });
  page.on("requestfinished", (request) => pending.delete(request));
  page.on("requestfailed", (request) => pending.delete(request));
  return pending;
}

async function settle(page: Page, pending: Set<Request>) {
  const deadline = performance.now() + 5000;
  do {
    if (!pending.size) {
      // A follow-up render can arrive after the last response has finished.
      const stable = await page.evaluate(
        () =>
          new Promise<boolean>((done) => {
            let quiet: ReturnType<typeof setTimeout>;
            const finish = (stable: boolean) => {
              observer.disconnect();
              clearTimeout(limit);
              clearTimeout(quiet);
              done(stable);
            };

            const schedule = () => {
              clearTimeout(quiet);
              quiet = setTimeout(() => finish(true), 120);
            };
            const observer = new MutationObserver(schedule);
            const limit = setTimeout(() => finish(false), 1500);
            observer.observe(document.body, {
              subtree: true,
              childList: true,
              attributes: true,
              characterData: true,
            });
            schedule();
          }),
      );
      if (stable && !pending.size) return;
    } else await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error("The page was still waiting for data.");
}

async function screenshot(page: Page, byteLimit: number, whole?: string) {
  // Let queued app scrolls finish before positioning sticky elements for the full-page picture.
  await page.evaluate(async () => {
    await new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0)));
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  });
  if (whole) {
    const hidden = await page
      .locator(whole)
      .evaluate((element) => element.scrollHeight - element.clientHeight);
    const size = page.viewportSize();
    if (size) await page.setViewportSize({ width: size.width, height: size.height + hidden });
  }
  const png = await page.screenshot({
    fullPage: true,
    animations: "disabled",
    caret: "hide",
    style: "*, *::before, *::after { animation: none !important; transition: none !important; }",
    timeout: 5000,
  });
  const base64 = await page.evaluate(
    async ({ png, byteLimit }) => {
      const image = new Image();
      image.src = "data:image/png;base64," + png;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not encode the picture.");
      ctx.drawImage(image, 0, 0);
      for (const quality of [1, 0.92, 0.8, 0.65, 0.45, 0.25, 0.14, 0.08]) {
        const blob = await new Promise<Blob | null>((done) =>
          canvas.toBlob(done, "image/webp", quality),
        );
        if (!blob || blob.type !== "image/webp" || blob.size > byteLimit) continue;
        const data = new Uint8Array(await blob.arrayBuffer());
        return data.toBase64();
      }
      throw new Error("Picture could not fit its share of the round's budget.");
    },
    { png: png.toString("base64"), byteLimit },
  );
  return {
    data: Buffer.from(base64, "base64"),
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

export async function captureViews(
  browser: Browser,
  list: View[],
  session: { origin: string; cookie: string; firstUse: string },
  scratch: string,
  folder: string,
) {
  const pictures: Entry[] = [];
  const missing: { file: string; shows: string; reason: string }[] = [];
  const variants = [1440, 390].flatMap((width) =>
    (["light", "dark"] as const).map((theme) => ({ width, theme })),
  );
  const byteLimit = Math.floor(
    originalsBudget /
      list.reduce((count, view) => count + (view.phoneOnly ? 2 : 4) * (view.share ?? 1), 0),
  );
  for (const { width: usual, theme } of variants) {
    let context: BrowserContext | undefined;
    try {
      const origins = [session.origin, session.firstUse];
      for (const [index, view] of list.entries()) {
        const narrow = usual === 390;
        if (view.phoneOnly && !narrow) continue;
        const width = view.widths?.[narrow ? 1 : 0] ?? usual;
        const viewport = { width, height: narrow ? 844 : 1000 };
        const file = String(index + 1).padStart(2, "0") + `-${view.name}-${width}-${theme}.webp`;
        let page: Page | undefined;
        let restore: (() => void) | undefined;
        try {
          if (!context) {
            const candidate = await browser.newContext({
              viewport,
              colorScheme: theme,
              timezoneId: "UTC",
              locale: "en-US",
              reducedMotion: "reduce",
              serviceWorkers: "block",
            });
            try {
              await candidate.route("**/*", (route) =>
                origins.includes(new URL(route.request().url()).origin)
                  ? route.continue()
                  : route.abort(),
              );
              await candidate.routeWebSocket("**/*", (socket) => {
                if (origins.includes(new URL(socket.url()).origin.replace(/^ws:/, "http:")))
                  socket.connectToServer();
                else socket.close();
              });
              context = candidate;
            } catch (error) {
              await candidate.close().catch(() => {});
              throw error;
            }
          }
          page = await context.newPage();
          page.setDefaultTimeout(5000);
          await page.setViewportSize(viewport);
          await context.clearCookies();
          if (!view.guest) {
            const separator = session.cookie.indexOf("=");
            await context.addCookies([
              {
                name: session.cookie.slice(0, separator),
                value: session.cookie.slice(separator + 1),
                url: session.origin,
              },
            ]);
          }
          if (view.loading) await page.route("**/api/pipeline.get?**", () => {});
          const pending = trackRequests(page, view);
          await page.clock.setFixedTime(now);
          restore = view.prepare?.();
          await page.goto(
            `${view.name === "first-use" ? session.firstUse : session.origin}${view.path}`,
            { waitUntil: "load", timeout: 5000 },
          );
          await ready(page, view);
          await page.mouse.move(0, 0);
          await settle(page, pending);
          const shot = await screenshot(page, byteLimit * (view.share ?? 1), view.whole);
          await Bun.write(join(scratch, file), shot.data);
          pictures.push({ file, shows: view.shows, width: shot.width, height: shot.height, theme });
        } catch (error) {
          const reason =
            (error instanceof Error ? error.message.split("\n")[0] : "Picture unavailable.") ??
            "Picture unavailable.";
          missing.push({ file, shows: view.shows, reason });
        } finally {
          await page?.close().catch(() => {});
          restore?.();
        }
      }
    } finally {
      await context?.close().catch(() => {});
    }
  }
  await mkdir(folder, { recursive: true });
  for (const { file } of pictures) {
    const pending = join(folder, `.${file}.pending`);
    await copyFile(join(scratch, file), pending);
    await rename(pending, join(folder, file));
  }
  await Bun.write(
    join(folder, "shots.json"),
    JSON.stringify({ pictures, missing }, null, 2) + "\n",
  );
  for (const { file, reason } of missing) console.error(`Missing ${file}: ${reason}`);
  if (!pictures.length) throw new Error("No pictures could be taken.");
  console.log(`Saved ${pictures.length} pictures to ${folder}.`);
}

export async function takeShots(folder: string) {
  const scratch = await mkdtemp(join(memory, "runvo-shots-"));
  try {
    const pages = join(scratch, "app");
    await buildApp(pages);
    const firstUse = await worldForFirstUse(pages);
    try {
      const w = await world(pages);
      try {
        const browser = await chromium.launch({
          env: { ...process.env, TMPDIR: memory },
          args: ["--disable-dev-shm-usage", "--disable-gpu", "--disable-lcd-text"],
        });
        try {
          await captureViews(
            browser,
            views(w),
            { ...w, firstUse: firstUse.origin },
            scratch,
            folder,
          );
        } finally {
          await browser.close();
        }
      } finally {
        w.server.stop();
      }
    } finally {
      firstUse.server.stop();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.env.TMPDIR = memory;
  const folder = Bun.argv[2];
  if (!folder || Bun.argv.length !== 3) throw new Error("Usage: bun run shots <folder>");
  await takeShots(resolve(folder));
}
