import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { type Browser, expect as browser, chromium, type Page } from "@playwright/test";
import type { Message } from "@runvo/api";
import type { Activity } from "@runvo/core";

const dist = join(import.meta.dir, "../dist");
const id = "01900000-0000-7000-8000-000000000001";

const mime = (path: string) =>
  path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html";

const now = Date.now();

const call = (
  name: string,
  kind: Activity["kind"],
  title: string,
  input: unknown,
  result: unknown,
  more: Partial<Activity> = {},
): Activity => ({
  id: name,
  kind,
  title,
  status: "done",
  begin: now - 60_000,
  end: now - 56_000,
  input,
  result,
  ...more,
});

const calls = (...activities: Activity[]): NonNullable<Message["reply"]> =>
  activities.map((activity) => ({ is: "activity", activity }));

const text = (markdown: string): NonNullable<Message["reply"]> => [{ is: "text", markdown }];

const half = (markdown: string): NonNullable<Message["reply"]> => [
  { is: "text", markdown, writing: true },
];

const turn = (
  name: string,
  state: Message["state"],
  reply: Message["reply"],
  more: Partial<Message> = {},
): Message => ({
  id: name,
  at: now - 90_000,
  from: "person",
  via: "app",
  state,
  parts: [{ is: "text", markdown: "A question" }],
  reply,
  began: now - 80_000,
  ...(state !== "running" && { ended: now }),
  ...more,
});

/** A server with one conversation that a test changes. */
function serve() {
  const listeners = new Set<ReadableStreamDefaultController<string>>();
  let number = 0;
  const world = {
    messages: [] as Message[],
    awake: false,
    asked: [] as string[],
    stopped: 0,
    whole: new Map<string, Activity>(),
    show(...messages: Message[]) {
      world.messages = messages;
      number++;
      for (const line of listeners)
        line.enqueue(
          `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "chat" })}\n\n`,
        );
    },
  };
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        let mine: ReadableStreamDefaultController<string>;
        const stream = new ReadableStream<string>({
          start(line) {
            mine = line;
            listeners.add(line);
            line.enqueue(": ready\n\n");
          },
          cancel: () => void listeners.delete(mine),
        });
        return new Response(stream.pipeThrough(new TextEncoderStream()), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (!url.pathname.startsWith("/api/")) {
        const file = join(dist, url.pathname.startsWith("/assets/") ? url.pathname : "index.html");
        return new Response(Bun.file(file), { headers: { "content-type": mime(file) } });
      }
      switch (url.pathname.slice(5)) {
        case "system.status":
          return ok({
            version: "1",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            problems: [],
            recoveryConfirmed: true,
          });
        case "person.me":
          return ok({ id, name: "Owner", entry: "app", csrf: "fixture" });
        case "inbox.list":
          return ok({ items: [] });
        case "chat.settings":
          return ok({
            agents: [
              {
                login: id,
                agent: "claude",
                name: "Claude Code",
                state: "ready",
                slots: 2,
                working: 0,
                workingOn: [],
              },
            ],
            choice: { agent: "claude", model: "m", effort: "deep" },
          });
        case "chat.list":
          return ok({ items: [{ id, title: "Talk", kind: "normal" }] });
        case "chat.get":
          return ok({
            id,
            title: "Talk",
            kind: "normal",
            messages: world.messages,
            paused: false,
            restored: false,
            crowded: false,
            unsent: [],
            working: world.messages.some(({ state }) => state === "running"),
            awake: world.awake,
            now: Date.now(),
          });
        case "chat.activity": {
          const activity = url.search + (req.method === "POST" ? await req.text() : "");
          world.asked.push(activity);
          const found = [...world.whole].find(([name]) => activity.includes(name))?.[1];
          return found
            ? ok(found)
            : Response.json({
                ok: false,
                problems: [{ code: "not_found", text: "It isn't kept any more." }],
              });
        }
        case "chat.stop_turn":
          world.stopped++;
          world.awake = false;
          world.show(...world.messages);
          return ok(null);
        default:
          return ok([]);
      }
    },
  });
  return { world, server };
}

let chrome: Browser;
beforeAll(async () => {
  chrome = await chromium.launch();
});
afterAll(() => chrome.close());

const sizes = [
  { width: 360, colorScheme: "light", hasTouch: true },
  { width: 1400, colorScheme: "dark", hasTouch: false },
] as const;

async function open(
  size: (typeof sizes)[number],
  first: Message[],
  run: (page: Page, world: ReturnType<typeof serve>["world"]) => Promise<void>,
  motion: "reduce" | "no-preference" = "reduce",
  awake = false,
) {
  const { world, server } = serve();
  world.messages = first;
  world.awake = awake;
  const { width, ...rest } = size;
  const context = await chrome.newContext({
    viewport: { width, height: 820 },
    reducedMotion: motion,
    ...rest,
  });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    const outside: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (!request.url().startsWith(server.url.href) && !request.url().startsWith("data:"))
        outside.push(request.url());
    });
    await page.addInitScript(() => {
      Object.assign(window, { copied: [] });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text: string) => void Reflect.get(window, "copied").push(text) },
      });
    });
    await page.goto(`${server.url.href}chat?conversation=${id}`);
    await page.locator(".chat-turn").first().waitFor();
    await run(page, world);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    expect(errors).toEqual([]);
    expect(outside).toEqual([]);
  } finally {
    await context.close();
    server.stop(true);
  }
}

const copied = (page: Page) => page.evaluate(() => Reflect.get(window, "copied").at(-1));

/** The smallest contrast between a text and what is behind it. */
const contrast = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((elements) => {
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const light = (colors: string[]) => {
      if (!canvas) throw new Error("No canvas.");
      for (const color of colors) {
        canvas.fillStyle = color;
        canvas.fillRect(0, 0, 1, 1);
      }
      const [r = 0, g = 0, b = 0] = [...canvas.getImageData(0, 0, 1, 1).data].map((part) =>
        part / 255 <= 0.03928 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4,
      );
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    return Math.min(
      ...elements.map((element) => {
        const behind: string[] = [];
        for (let at: Element | null = element; at; at = at.parentElement)
          behind.unshift(getComputedStyle(at).backgroundColor);
        const [a, b] = [light(behind), light([...behind, getComputedStyle(element).color])];
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      }),
    );
  });

const long = Array.from(
  { length: 120 },
  (_, line) => `const line${line} = "${line}"; // ${line}`,
).join("\n");

const everything = `# Title

A paragraph that is long enough to need more than one line at every width, so that one can see how many letters a line holds before it ends, which should be about seventy-five.

| Name | Amount | ${Array.from({ length: 8 }, (_, n) => `Column ${n}`).join(" | ")} |
|:--|--:|${"---|".repeat(8)}
${Array.from({ length: 40 }, (_, row) => `| Row ${row} | ${row} | ${Array.from({ length: 8 }, () => "some words in a cell").join(" | ")} |`).join("\n")}

7. Seven
8. Eight
   - [x] done
   - [ ] open

> A quote
>
> \`\`\`diff
> @@ -1,1 +1,1 @@
> -old
> +new
> \`\`\`

\`\`\`ts
${long}
\`\`\`

\`\`\`nonsense
plain ${"wide ".repeat(100)}
\`\`\`

The last ~~words~~ words[^n].

[^n]: The note.`;

for (const size of sizes)
  test(
    `an answer is drawn, scrolled and copied at ${size.width} pixels`,
    () =>
      open(size, [turn("one", "answered", text(everything))], async (page) => {
        const answer = page.locator(".chat-answer");
        await browser(answer.getByRole("heading", { name: "Title" })).toBeVisible();
        // At most about 75 letters stand in a line.
        const lines = await answer.locator("p", { hasText: "A paragraph" }).evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size;
        });
        expect(170 / lines).toBeLessThan(80);
        // The table scrolls by itself and keeps its first row.
        const table = answer.getByRole("region", { name: "Table" });
        await browser(table.getByRole("columnheader")).toHaveCount(10);
        expect(
          await table
            .locator("td")
            .nth(1)
            .evaluate((cell) => getComputedStyle(cell).textAlign),
        ).toBe("right");
        const moved = await table.evaluate((element) => {
          element.scrollTop = 400;
          element.scrollLeft = 200;
          return {
            down: element.scrollTop,
            side: element.scrollLeft,
            head:
              (element.querySelector("th")?.getBoundingClientRect().top ?? 0) -
              element.getBoundingClientRect().top,
          };
        });
        expect(moved.down).toBe(400);
        expect(moved.side).toBe(200);
        expect(Math.abs(moved.head)).toBeLessThan(3);
        await answer.getByRole("button", { name: "Copy as Markdown" }).click();
        expect(await copied(page)).toStartWith("| Name | Amount | Column 0");
        await answer.getByRole("button", { name: "Copy for a spreadsheet" }).click();
        expect(await copied(page)).toStartWith("Name\tAmount\tColumn 0");
        expect(await answer.locator("ol").getAttribute("start")).toBe("7");
        await browser(answer.getByRole("img", { name: "Done:" })).toHaveCount(1);
        await browser(answer.locator("blockquote .diff-add")).toHaveText(/new/);
        // Code: folded, coloured, copied whole, wrapped on demand.
        const code = answer.getByRole("figure", { name: "Code, ts" });
        await browser(code.locator(".tone-word").first()).toBeVisible();
        expect(
          await contrast(
            page,
            ".code-block [class*=tone-], .code-block .code-name, .diff-add, .diff-remove",
          ),
        ).toBeGreaterThan(4.5);
        await browser(code.locator(".code-line")).toHaveCount(30);
        await code.getByRole("button", { name: "Show all 120 lines" }).click();
        await browser(code.locator(".code-line")).toHaveCount(120);
        await code.getByRole("button", { name: "Copy code" }).click();
        expect(await copied(page)).toBe(long);
        const plain = answer.getByRole("figure", { name: "Code, nonsense" });
        const wide = () =>
          plain.locator("pre").evaluate((element) => element.scrollWidth > element.clientWidth + 1);
        expect(await wide()).toBe(true);
        await plain.getByRole("button", { name: "Wrap lines" }).click();
        expect(await wide()).toBe(false);
        await answer.getByRole("button", { name: "Copy answer" }).click();
        expect(await copied(page)).toBe(everything);
        // A selection goes across blocks, and line numbers and signs aren't in it.
        const selected = await answer.evaluate((element) => {
          getSelection()?.selectAllChildren(element);
          return getSelection()?.toString() ?? "";
        });
        expect(selected).toContain("A paragraph");
        expect(selected).toContain("The last words words");
        expect(selected).not.toMatch(/Copy|Wrap lines|Worked for|Times/);
        await answer.getByRole("button", { name: "Times" }).click();
        await browser(answer.getByText(/^Sent .*, ended /)).toBeVisible();
      }),
    30_000,
  );

const every = calls(
  call("think", "thinking", "I weigh it", undefined, "I weigh it"),
  call(
    "cmd",
    "command",
    "Bash",
    { command: "bun test\nsecond\nthird\nfourth\nfifth\nsixth", description: "Run all tests" },
    `${Array.from({ length: 40 }, (_, n) => `\u001b[32mline ${n}\u001b[0m`).join("\n")}\n`,
  ),
  call("fail", "command", "Bash", { command: "make proof" }, "Exit code 2\nno rule", {
    status: "failed",
  }),
  call(
    "read",
    "tool_call",
    "Read",
    { file_path: `/work/${"deep/".repeat(20)}file.ts` },
    "     1\tconst a = 1;",
  ),
  call(
    "edit",
    "file_edit",
    "Edit",
    { file_path: "/work/a.ts", old_string: "a\nb", new_string: "a\nc\nd" },
    "ok",
  ),
  call("mcp", "mcp_call", "mcp__github__create_issue", { title: "It breaks", draft: false }, [
    { type: "text", text: '{"number":41}' },
  ]),
  call("odd", "unknown", "Something", { x: 1 }, "answer"),
);

for (const size of sizes)
  test(
    `calls are grouped, folded and opened at ${size.width} pixels, also by keyboard`,
    () =>
      open(size, [turn("one", "answered", [...every, ...text("The answer.")])], async (page) => {
        const answer = page.locator(".chat-answer");
        const fold = answer.getByRole("button", { name: /^Worked for 1m 20s · \d+ steps$/ });
        await browser(fold).toHaveAttribute("aria-expanded", "false");
        await browser(answer.locator(".call-line")).toHaveCount(0);
        await fold.focus();
        await page.keyboard.press("Enter");
        await browser(fold).toHaveAttribute("aria-expanded", "true");
        const group = answer.locator(".call-group > .call-line");
        await browser(group).toHaveText(/Ran 2 commands, read 1 file/);
        await browser(group).toHaveText(/1 failed/);
        await group.focus();
        await page.keyboard.press("Space");
        await browser(group).toHaveAttribute("aria-expanded", "true");
        const line = (name: RegExp) =>
          answer.locator(".call", { has: page.locator(":scope > .call-line", { hasText: name }) });
        // The words are the description, never the command.
        const command = line(/Run all tests/);
        await browser(answer.getByText("bun test")).toHaveCount(0);
        await command.locator(".call-line").click();
        await browser(command.locator(".call-command")).toContainText("bun test");
        await browser(command.getByRole("button", { name: "Show more" })).toBeVisible();
        const output = command.locator(".call-output");
        await browser(output.locator(".ansi-green")).toHaveCount(20);
        expect(
          await output.evaluate(
            (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
          ),
        ).toBeLessThan(2);
        await command.getByRole("button", { name: "Show all 40 lines" }).click();
        await browser(output.locator(".ansi-green")).toHaveCount(40);
        await browser(line(/make proof/).locator(".call-line")).toContainText(
          "Failed: exit code 2",
        );
        const read = line(/^Read/);
        await browser(read.locator(".call-text")).toContainText("…");
        await read.locator(".call-line").click();
        await browser(read.getByText(`/work/${"deep/".repeat(20)}file.ts`)).toBeVisible();
        const edit = line(/a\.ts/);
        await browser(edit.locator(".call-counts")).toHaveText("+2 −1");
        await edit.locator(".call-line").click();
        await browser(edit.locator(".diff-add")).toHaveCount(2);
        const tool = line(/github/);
        await tool.locator(".call-line").click();
        await browser(tool.getByRole("rowheader", { name: "Title" })).toBeVisible();
        await tool.getByRole("button", { name: "Show as JSON" }).click();
        await browser(tool.getByText('"It breaks"')).toBeVisible();
        await line(/Something/)
          .locator(".call-line")
          .click();
        await browser(line(/Something/).getByRole("table")).toHaveCount(2);
        expect(
          await contrast(
            page,
            ".call-text, .call-why, .call-counts > span, .call-time, .ansi-green, [class^=shell-]",
          ),
        ).toBeGreaterThan(4.5);
      }),
    30_000,
  );

test(
  "the newest call is shown while it works, and what was opened stays open afterwards",
  () =>
    open(
      sizes[0],
      [
        turn(
          "one",
          "running",
          calls(call("a", "command", "Bash", { command: "ls", description: "List it" }, "x")),
        ),
      ],
      async (page, world) => {
        const running = calls(
          call("a", "command", "Bash", { command: "ls", description: "List it" }, "x"),
          call(
            "b",
            "command",
            "Bash",
            { command: "sleep 9", description: "Wait for it" },
            undefined,
            { status: "running", end: undefined, begin: Date.now() - 5000 },
          ),
        );
        world.show(turn("one", "running", running));
        const group = page.locator(".call-group > .call-line");
        await browser(group).toHaveText(/Wait for it.*2 calls.*[5-9]s/);
        await browser(page.getByText(/^Working for/)).toBeVisible();
        await group.click();
        await page.locator(".call-inside .call-line", { hasText: "List it" }).click();
        await browser(page.locator(".call-output")).toHaveText(/x/);
        world.show(turn("one", "answered", [...running, ...text("Ready.")]));
        await browser(page.getByText("Ready.", { exact: true }).first()).toBeVisible();
        await browser(page.locator(".call-output")).toHaveText(/x/);
        await browser(page.locator(".call", { hasText: "Wait for it" }).last()).toContainText(
          "still running when the turn ended",
        );
      },
    ),
  30_000,
);

test("a large call is asked for when it is opened, and a problem can be tried again", () => {
  const large = call(
    "large-one",
    "command",
    "Bash",
    { command: "cat big", description: "Show the large file" },
    "",
  );
  const held: NonNullable<Message["reply"]> = [
    {
      is: "activity",
      activity: { ...large, input: undefined, result: undefined, title: "Show the large file" },
      held: 90_000,
    },
  ];
  return open(sizes[1], [turn("one", "running", held)], async (page, world) => {
    const line = page.locator(".call-line", { hasText: "Show the large file" });
    await line.waitFor();
    expect(world.asked).toEqual([]);
    await line.click();
    await browser(page.getByText("It isn't kept any more.")).toBeVisible();
    world.whole.set("large-one", { ...large, result: "the whole text" });
    await page.getByRole("button", { name: "Try again" }).click();
    await browser(page.getByText("the whole text")).toBeVisible();
    expect(world.asked).toHaveLength(2);
  });
}, 30_000);

test("half-written text is drawn as what it will be, and what is ready stays the same", () => {
  const whole = `Before.\n\n| A | B |\n|---|---|\n| **one** | [two](https://example.org/two) |\n\n\`\`\`ts\nconst a = 1;\nconst b = 2;\n\`\`\`\n\n- first\n- second \`code\`\n`;
  return open(sizes[0], [turn("one", "running", half("Before."))], async (page, world) => {
    await page.evaluate(() => {
      const first = document.querySelector(".md > p");
      const seen: string[] = [];
      Object.assign(window, { first, seen });
      new MutationObserver(() =>
        seen.push(document.querySelector(".chat-answer")?.textContent ?? ""),
      ).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    for (let end = 8; end <= whole.length; end += 3) {
      world.show(turn("one", "running", half(whole.slice(0, end))));
      await Bun.sleep(12);
    }
    world.show(turn("one", "running", half(whole)));
    await browser(page.locator(".md li code")).toHaveText("code");
    const { same, seen } = await page.evaluate(() => ({
      same: Reflect.get(window, "first") === document.querySelector(".md > p"),
      seen: Reflect.get(window, "seen"),
    }));
    expect(same).toBe(true);
    expect(seen.length).toBeGreaterThan(10);
    for (const text of seen) expect(text).not.toMatch(/\||```|\*\*|\]\(|runvo:/);
  });
}, 30_000);

test("an answer of 100 kB with 50 blocks stays smooth on a slow phone while it grows", () => {
  const words = "Some words of a long answer with `code` and **more** in it. ".repeat(28);
  const block = (n: number) =>
    [
      `## Part ${n}\n\n${words}\n${words}`,
      `\`\`\`ts\n${Array.from({ length: 60 }, (_, line) => `const value_${line} = "${n}"; // a comment`).join("\n")}\n\`\`\``,
      `| Name | Value |\n|---|---|\n${Array.from({ length: 40 }, (_, row) => `| row_${row} | ${n} and some words |`).join("\n")}`,
    ][n % 3] ?? "";
  const whole = Array.from({ length: 50 }, (_, n) => block(n)).join("\n\n");
  expect(whole.length).toBeGreaterThan(90_000);
  return open(
    sizes[0],
    [turn("one", "running", half(whole.slice(0, -1300)))],
    async (page, world) => {
      await browser(page.locator(".md > *").first()).toBeVisible();
      const phone = await page.context().newCDPSession(page);
      await phone.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await page.evaluate(() => {
        const long: number[] = [];
        Object.assign(window, { long });
        new PerformanceObserver((list) =>
          long.push(...list.getEntries().map(({ duration }) => duration)),
        ).observe({ entryTypes: ["longtask"] });
        // Shows that the measuring works.
        setTimeout(() => {
          const end = performance.now() + 100;
          while (performance.now() < end);
        });
      });
      await browser
        .poll(() => page.evaluate(() => Reflect.get(window, "long").splice(0).length))
        .toBeGreaterThan(0);
      // As fast as the shim tells it.
      for (let left = 1200; left >= 0; left -= 60) {
        world.show(turn("one", "running", half(whole.slice(0, whole.length - left))));
        await Bun.sleep(180);
      }
      await browser(page.locator(".md table").last()).toContainText("row_39");
      const long = await page.evaluate((): number[] => Reflect.get(window, "long"));
      const longest = Math.max(0, ...long);
      console.log(
        `${whole.length} letters, 21 updates, 4 times slower: ${long.length} tasks over 50 ms, the longest ${Math.round(longest)} ms`,
      );
      expect(longest).toBeLessThan(400);
    },
  );
}, 60_000);

test("a text is copied from a server without HTTPS too, where the browser has no clipboard for pages", () =>
  open(
    sizes[1],
    [
      turn("one", "answered", [
        ...text("I look."),
        ...calls(call("a", "command", "Bash", { command: "ls" }, "x")),
        ...text("**It** is."),
      ]),
    ],
    async (page) => {
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { value: undefined });
        document.addEventListener("copy", () => {
          const field = document.activeElement;
          if (field instanceof HTMLTextAreaElement)
            Reflect.get(window, "copied").push(
              field.value.slice(field.selectionStart, field.selectionEnd),
            );
        });
      });
      const button = page.getByRole("button", { name: "Copy answer" });
      await button.click();
      expect(await copied(page)).toBe("**It** is.");
      // What was unfolded is part of what one sees and copies.
      await page.getByRole("button", { name: /^Worked for/ }).click();
      await browser(button).toBeVisible();
      await button.click();
      expect(await copied(page)).toBe("I look.\n\n**It** is.");
    },
  ));

test("a command's output can be made higher, and is as small as its text at first", () => {
  const output = Array.from({ length: 20 }, (_, n) => `line ${n}`).join("\n");
  return open(
    sizes[1],
    [
      turn(
        "one",
        "running",
        calls(
          call("a", "command", "Bash", { command: "ls", description: "Many" }, output),
          call("b", "command", "Bash", { command: "pwd", description: "Few" }, "x"),
        ),
      ),
    ],
    async (page) => {
      await page.locator(".call-group > .call-line").click();
      for (const name of ["Few", "Many"])
        await page.locator(".call-inside .call-line", { hasText: name }).click();
      const fields = page.locator(".call-output");
      const height = async (at: number) => (await fields.nth(at).boundingBox())?.height ?? 0;
      expect(await height(0)).toBeCloseTo(256, 0);
      expect(await height(1)).toBeLessThan(60);
      await fields.first().evaluate((field) => field.scrollIntoView({ block: "center" }));
      const box = await fields.first().boundingBox();
      if (!box) throw new Error("There is no output.");
      await page.mouse.move(box.x + box.width - 3, box.y + box.height - 3);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 3, box.y + box.height + 97, { steps: 4 });
      await page.mouse.up();
      expect(await height(0)).toBeGreaterThan(330);
    },
  );
});

for (const size of sizes)
  test(`what one reads stays in its place at ${size.width} pixels, and one can jump to the newest`, () => {
    const lines = Array.from({ length: 80 }, (_, line) => `Line ${line} of the answer`).join(
      "\n\n",
    );
    const some = calls(
      ...["a", "b", "c"].map((name) =>
        call(name, "command", "Bash", { command: name, description: `Do ${name}` }, "x"),
      ),
    );
    return open(size, [turn("one", "running", [...some, ...text(lines)])], async (page, world) => {
      const log = page.getByRole("region", { name: "Messages" });
      const jump = page.getByRole("button", { name: /Jump to the newest/ });
      await browser(log.getByText("Line 79 of the answer")).toBeInViewport();
      await browser(jump).toHaveCount(0);
      await log.evaluate((element) => {
        element.scrollTop = element.scrollHeight / 2;
      });
      await browser(jump).toHaveText("Jump to the newest");
      // Something else changed on the server: nothing new is here.
      const asked = page.waitForResponse((response) => response.url().includes("/api/chat.get"));
      world.show(...world.messages);
      await asked;
      await Bun.sleep(150);
      await browser(jump).toHaveText("Jump to the newest");
      const reading = log.getByText("Line 40 of the answer");
      await reading.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await Bun.sleep(100);
      const before = (await reading.boundingBox())?.y ?? 0;
      world.show(
        turn("one", "answered", [...some, ...text(`${lines}\n\nThe end.`)]),
        turn("two", "running", text("More")),
      );
      await browser(jump).toHaveText("Jump to the newestNew");
      expect(Math.abs(((await reading.boundingBox())?.y ?? 0) - before)).toBeLessThan(2);
      await jump.click();
      await browser(log.getByText("More", { exact: true })).toBeInViewport();
      await browser(jump).toHaveCount(0);
      // What one opens at the end stays there too, when more comes below it.
      const last = calls(
        call("z", "command", "Bash", { command: "z", description: "Do z" }, "z\n".repeat(60)),
      );
      world.show(turn("one", "answered", text(lines)), turn("two", "running", last));
      const line = log.locator(".call-line", { hasText: "Do z" });
      await browser(line).toBeInViewport();
      await line.click();
      await browser(log.locator(".call-output")).toBeVisible();
      await Bun.sleep(100);
      const there = (await line.boundingBox())?.y ?? 0;
      world.show(
        turn("one", "answered", text(lines)),
        turn("two", "running", [...last, ...text(lines)]),
      );
      await browser(log.getByText("Line 79 of the answer")).toHaveCount(2);
      expect(Math.abs(((await line.boundingBox())?.y ?? 0) - there)).toBeLessThan(2);
    });
  }, 30_000);

test(
  "work in the background has a line of its own and can be stopped",
  () =>
    open(
      sizes[0],
      [
        turn("one", "answered", [
          {
            is: "activity",
            held: 50_000,
            activity: call(
              "bg",
              "command",
              "Bash",
              { command: "serve", description: "Show the guide", run_in_background: true },
              undefined,
              { status: "running", end: undefined },
            ),
          },
          ...text("It runs."),
        ]),
      ],
      async (page, world) => {
        world.whole.set(
          "bg",
          call("bg", "command", "Bash", { command: "serve" }, "all that it printed", {
            status: "running",
            end: undefined,
          }),
        );
        const line = page.getByRole("region", { name: "In the background" });
        await browser(line).toContainText(/1 task goes on in the background · 1m/);
        await line.getByRole("button", { name: "Details" }).click();
        await browser(line.locator(".call-line")).toHaveText(/Show the guide/);
        await line.locator(".call-line").click();
        await browser(line.locator(".call-output")).toHaveText(/all that it printed/);
        expect(world.asked[0]).toContain("one");
        // Its Stop would end a newer answer too, so it isn't there while one is written.
        const before = world.messages;
        world.show(...before, turn("two", "running", half("More")));
        await browser(line.getByRole("button", { name: "Stop" })).toHaveCount(0);
        world.show(...before);
        await line.getByRole("button", { name: "Stop" }).click();
        await browser(line).toHaveCount(0);
        expect(world.stopped).toBe(1);
      },
      "reduce",
      true,
    ),
  30_000,
);

test("new text is told once when it is whole, and words move only for who wants it", async () => {
  await open(sizes[1], [turn("one", "running", half("Half"))], async (page, world) => {
    const news = page.getByTestId("chat-news");
    await page.evaluate(() => {
      const told: string[] = [];
      Object.assign(window, { told });
      const element = document.querySelector('[data-testid="chat-news"]');
      if (element)
        new MutationObserver(() => told.push(element.textContent ?? "")).observe(element, {
          subtree: true,
          childList: true,
          characterData: true,
        });
    });
    await browser(page.getByText("Half")).toBeVisible();
    await browser(news).toHaveText("");
    // Also with a call after it.
    world.show(
      turn("one", "running", [
        ...half("Half of **it**"),
        ...calls(call("a", "command", "Bash", { command: "ls" }, "x")),
      ]),
    );
    await browser(page.locator(".chat-answer strong")).toHaveText("it");
    await browser(news).toHaveText("");
    world.show(turn("one", "answered", text("Half of **it** is whole.")));
    await browser(news).toHaveText("Half of it is whole.");
    world.show(
      turn("one", "answered", text("Half of **it** is whole.")),
      turn("two", "running", []),
    );
    await browser(page.locator(".chat-turn")).toHaveCount(2);
    expect(await page.evaluate(() => Reflect.get(window, "told"))).toEqual([
      "Half of it is whole.",
    ]);
    expect(
      await page
        .locator(".turn-line .is-running")
        .evaluate((element) => getComputedStyle(element).animationName),
    ).toBe("none");
  });
  await open(
    sizes[1],
    [turn("one", "running", text("Half"))],
    async (page) => {
      expect(
        await page
          .locator(".turn-line .is-running")
          .evaluate((element) => getComputedStyle(element).animationName),
      ).toBe("goes-on");
    },
    "no-preference",
  );
}, 30_000);

for (const size of sizes)
  test(`hostile text stays text inside its place at ${size.width} pixels`, () => {
    const bad = `<img src=x onerror="window.hacked=1"><style>body{display:none}</style><script>window.hacked=1</script>\n\n![p](https://evil.example/p.png) [x](javascript:window.hacked=1) [bank](https://evil.example)\n\n${"\u0301".repeat(400)}\n\n# ${"W".repeat(3000)}\n\nabc\u202Edef`;
    const escapes = `\u001b]8;;javascript:window.hacked=1\u0007link\u001b]8;;\u0007\u001b[2J\u001b[1;1H<b onclick=x>\u001b[999C`;
    const reply = [
      ...calls(
        call(
          "n",
          "command",
          "Bash",
          {
            command: "<script>window.hacked=1</script>",
            description: `<img src=x onerror=window.hacked=1>${"n".repeat(5000)}\u202E`,
          },
          escapes,
        ),
        call(
          "w",
          "search",
          "WebSearch",
          { query: "q" },
          'Links: [{"title":"<b>t</b>","url":"javascript:window.hacked=1"},{"title":"Good","url":"https://evil.example/a"}]',
        ),
      ),
      ...text(bad),
    ];
    return open(
      size,
      [turn("deep", "answered", text(`${">".repeat(5000)} deep`)), turn("one", "running", reply)],
      async (page) => {
        while (await page.locator('.call-line[aria-expanded="false"]').count())
          await page.locator('.call-line[aria-expanded="false"]').first().click();
        const answer = page.locator(".chat-answer").last();
        await browser(answer.getByText("<script>window.hacked=1</script>").first()).toBeVisible();
        expect(
          await answer
            .locator("img:not([class]), script, style, iframe, [onerror], [onclick]")
            .count(),
        ).toBe(0);
        expect(
          await answer
            .locator("a")
            .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
        ).toSatisfy(
          (all) =>
            all.length > 0 &&
            all.every((href: string | null) => href?.startsWith("https://evil.example")),
        );
        expect(await page.evaluate(() => Reflect.get(window, "hacked"))).toBeUndefined();
        await browser(answer.getByText("abc[U+202E]def")).toBeVisible();
        // Nothing of it is drawn outside of the answer.
        const inside = await answer.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return [...element.querySelectorAll(".md > *, .call-line, .call-box")].every(
            (part) => part.getBoundingClientRect().right <= box.right + 1,
          );
        });
        expect(inside).toBe(true);
      },
    );
  }, 30_000);
