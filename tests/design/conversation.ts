import type { Activity } from "@runvo/core";
import { describeCall } from "../../packages/agents/src/claude/activity";
import type { Row } from "../../packages/ports/src/index";

/** One long conversation with every kind of text and call, as Claude Code tells them. */
export function conversation(
  now: number,
): Omit<Row<"chat_messages">, "id" | "conversation" | "request" | "via" | "order">[] {
  const begin = now - 15 * 60_000;
  let at = begin;
  let number = 0;
  const after = (seconds: number) => {
    at += seconds * 1000;
    return at;
  };

  const said = (kind: "message" | "thinking", text: string, seconds = 3): Activity => ({
    id: `said-${++number}`,
    kind,
    status: "done",
    title: text.slice(0, 80),
    begin: at,
    end: after(seconds),
    result: text,
  });

  const call = (
    tool: string,
    input: object,
    result: unknown,
    more: Partial<Activity> = {},
  ): Activity => ({
    id: `call-${++number}`,
    ...describeCall(tool, input),
    status: "done",
    begin: at,
    end: after(4),
    input,
    result,
    ...more,
  });
  const helper = call(
    "Agent",
    {
      description: "Compare both distance tables",
      prompt:
        "Compare the distances in routes.csv with those in the printed guide. Name each one that differs.",
      subagent_type: "Explore",
    },
    [
      {
        type: "text",
        text: "Two differ: **Orchard loop** (4.1 km printed, 4.7 km measured) and **Mill path**.",
      },
    ],
  );
  const inHelper = [
    call(
      "Read",
      { file_path: "/work/guide/data/routes.csv" },
      "     1\tname,km\n     2\tOrchard loop,4.7\n     3\tMill path,2.3",
      { parent: helper.id },
    ),
    call(
      "Grep",
      { pattern: "km", path: "/work/guide/print" },
      "/work/guide/print/orchard.md:8:Length: 4.1 km",
      { parent: helper.id },
    ),
  ];
  const plan = (done: number) =>
    call(
      "TodoWrite",
      {
        todos: ["Read the route notes", "Correct the distances", "Check the print edition"].map(
          (content, index) => ({
            content,
            status: index < done ? "completed" : index === done ? "in_progress" : "pending",
          }),
        ),
      },
      "ok",
    );
  const colours = Array.from(
    { length: 34 },
    (_, index) => `\u001b[32m✓\u001b[0m route ${index + 1} \u001b[2m[${index % 7}ms]\u001b[0m`,
  ).join("\n");
  const first: Activity[] = [
    said(
      "thinking",
      "I'm weighing whether the orchard diversion changes the printed distances, or only the map.",
    ),
    said("message", "I look at the notes first, then at what is printed."),
    plan(0),
    call(
      "Bash",
      {
        command: "cd /work/guide && git log --oneline -n 3 -- data/routes.csv | cat",
        description: "See what changed in the routes last",
      },
      "4be1f20 Measure the orchard loop again\n91c02aa Add the winter diversion",
    ),
    call(
      "Read",
      { file_path: "/work/guide/editions/winter/large-print/chapters/orchard-loop.md", offset: 12 },
      "    12\t## Orchard loop\n    13\t\n    14\tLength: 4.1 km, about **70 minutes**.\n    15\tThe path is closed from November.",
    ),
    call(
      "Grep",
      { pattern: "4\\.1 km", path: "/work/guide" },
      "/work/guide/print/orchard.md:8:Length: 4.1 km\n/work/guide/print/orchard.md:31:After 4.1 km you are back.\n/work/guide/web/index.html:112:<b>4.1 km</b>",
    ),
    helper,
    ...inHelper,
    plan(1),
    said("message", "Two distances are old. I correct them."),
    call(
      "Edit",
      {
        file_path: "/work/guide/print/orchard.md",
        old_string: "## Orchard loop\n\nLength: 4.1 km\nTime: 60 minutes",
        new_string:
          "## Orchard loop\n\nLength: 4.7 km\nTime: 70 minutes\nWinter: use the diversion",
      },
      "The file /work/guide/print/orchard.md has been updated. Here's a snippet:\n     6→## Orchard loop\n     7→\n     8→Length: 4.7 km\n     9→Time: 70 minutes\n    10→Winter: use the diversion",
    ),
    call(
      "Write",
      {
        file_path: "/work/guide/print/check.ts",
        content:
          'const longest = 12;\n\n/** Every route in the guide. */\nexport function check(km: number) {\n  if (km > longest) throw new Error("Too long");\n}\n',
      },
      "File created successfully at: /work/guide/print/check.ts",
    ),
    call(
      "Bash",
      {
        command: "bun test --only print 2>&1 | tail -40",
        description: "Check every route in the print edition",
      },
      colours,
    ),
    call(
      "Bash",
      { command: "make proof" },
      "Exit code 2\nmake: *** No rule to make target 'proof'.  Stop.",
      { status: "failed" },
    ),
    call(
      "WebSearch",
      { query: "accessible large print font size" },
      'Web search results for query: "accessible large print font size"\n\nLinks: [{"title":"Clear print guidelines","url":"https://print.example/clear"},{"title":"Large print in books","url":"https://books.example/large?size=18"}]\n\nMost advise **16 to 18 points**.',
    ),
    call(
      "mcp__github__create_issue",
      { title: "Mill path needs a new measurement", labels: ["guide", "winter"], draft: false },
      [{ type: "text", text: '{"number":41,"state":"open","author":{"login":"lantern"}}' }],
    ),
    plan(3),
  ];
  const answer = `## The winter guide is corrected

Two distances were old. The **orchard loop** is now 4.7 km, since the diversion adds ~~500~~ 600 metres.[^1] The rest agrees with the notes, see [the measurements](https://workshop.example/routes/2026) or https://workshop.example/map.

| Route | Printed | Measured | Note |
|:------|--------:|---------:|:-----|
| Orchard loop | 4.1 km | **4.7 km** | The diversion through the orchard, open from November to March |
| Mill path | 2.0 km | 2.3 km | Starts at the \`old mill\` now |
| Lantern hill | 6.4 km | 6.4 km | |
| Canal walk | 3.2 km | 3.2 km | Benches every 400 metres, and a café at the lock that is closed in winter |

---

What is left:

3. Measure the mill path once more
4. Print a proof
   - [x] in the usual size
   - [ ] in large print

> The path is steep after rain.
>
> - Bring shoes that hold.

\`\`\`ts
// Used by the print edition.
export const minutes = (km: number, climb = 0): number => Math.round(km * 13 + climb / 10);
console.log(\`Orchard loop: \${minutes(4.7, 80)} minutes\`, "and a line that is long enough to leave the narrow side of any phone");
\`\`\`

\`\`\`diff
@@ -8,2 +8,2 @@
-Length: 4.1 km
+Length: 4.7 km
 Closed from November.
\`\`\`

[^1]: Measured twice on 12 December.`;
  const ended = at;
  at += 60_000;
  const second = at;
  const later: Activity[] = [
    said("message", "I start the preview and leave it running."),
    call(
      "Bash",
      {
        command: "bun run preview --port 4000",
        description: "Show the guide on this computer",
        run_in_background: true,
      },
      "Command running in background with ID: b1",
      {
        status: "running",
        end: undefined,
      },
    ),
  ];
  const shown = "The preview runs at http://localhost:4000 until you stop it.";
  later.push(said("message", shown, 0));
  const secondEnd = at;
  at = now - 41_000;
  const third = at;
  const going: Activity[] = [
    said(
      "thinking",
      "The proof has no rule in the Makefile, so I look for how it was printed last year.",
    ),
    said("message", "There is no rule for the proof. I look at how it was made last year."),
    call(
      "Bash",
      {
        command: "git log --all -S proof -- Makefile",
        description: "Find the old rule for the proof",
      },
      "77aa0c1 Remove the proof",
    ),
    call(
      "Bash",
      { command: "git show 77aa0c1", description: "Read the change that removed it" },
      undefined,
      { status: "running", end: undefined },
    ),
  ];
  return [
    {
      text: "Do the distances in the winter guide still agree with the route notes? Correct what is old.",
      state: "answered",
      at: begin - 2000,
      began: begin,
      ended,
      activities: [...first, said("message", answer, 0)],
      answer,
    },
    {
      text: "Show me the guide.",
      state: "answered",
      at: second - 1000,
      began: second,
      ended: secondEnd,
      activities: later,
      answer: shown,
    },
    {
      text: "And now the proof, please.",
      state: "running",
      at: third - 1000,
      began: third,
      activities: going,
    },
  ];
}
