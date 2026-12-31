import { describe, expect, test } from "bun:test";
import {
  type InlinePart,
  type MarkdownBlock,
  type MarkdownTable,
  type MarkdownText,
  parseSafeMarkdown,
  readMarkdown,
  tableAsMarkdown,
  tableAsRows,
  textOf,
  textOfBlock,
} from "./markdown";

const text = (value: string): InlinePart => ({ kind: "text", text: value });
const paragraph = (value: string): MarkdownBlock => ({ kind: "paragraph", parts: [text(value)] });
const kinds = (blocks: MarkdownBlock[]): string[] => blocks.map(({ kind }) => kind);
const all = (blocks: MarkdownBlock[]) => JSON.stringify(blocks);

const tableIn = (source: string): MarkdownTable => {
  const table = parseSafeMarkdown(source).find((block) => block.kind === "table");
  if (table?.kind !== "table") throw new Error("There is no table.");
  return table;
};

describe("what an answer can hold", () => {
  test("headings, rules, line breaks, strikethrough and code in a line", () => {
    expect(parseSafeMarkdown("# One\n\nTwo\n===\n\n---\n\na  \nb ~~c~~ `d` ~e~")).toEqual([
      { kind: "heading", level: 1, parts: [text("One")] },
      { kind: "heading", level: 1, parts: [text("Two")] },
      { kind: "rule" },
      {
        kind: "paragraph",
        parts: [
          text("a\nb "),
          { kind: "strike", parts: [text("c")] },
          text(" "),
          { kind: "code", text: "d" },
          text(" ~e~"),
        ],
      },
    ]);
  });
  test("lists keep their first number, what is nested in them, and their tasks", () => {
    expect(
      parseSafeMarkdown("7. seven\n8. eight\n   - inner\n\n     more\n\n* [x] done\n* [ ] open"),
    ).toEqual([
      {
        kind: "list",
        ordered: true,
        start: 7,
        items: [
          { blocks: [paragraph("seven")] },
          {
            blocks: [
              paragraph("eight"),
              {
                kind: "list",
                ordered: false,
                start: 1,
                items: [{ blocks: [paragraph("inner"), paragraph("more")] }],
              },
            ],
          },
        ],
      },
      {
        kind: "list",
        ordered: false,
        start: 1,
        items: [
          { checked: true, blocks: [paragraph("done")] },
          { checked: false, blocks: [paragraph("open")] },
        ],
      },
    ]);
  });
  test("a quote holds anything", () => {
    expect(parseSafeMarkdown("> - a\n>\n> ```sh\n> ls\n> ```\n> > deeper")).toEqual([
      {
        kind: "quote",
        blocks: [
          { kind: "list", ordered: false, start: 1, items: [{ blocks: [paragraph("a")] }] },
          { kind: "code", lang: "sh", text: "ls" },
          { kind: "quote", blocks: [paragraph("deeper")] },
        ],
      },
    ]);
  });
  test("a table has its sides, and is copied as Markdown and as rows", () => {
    const table = tableIn(
      "| Name | Size | Note |\n|:--|--:|:-:|\n| **a** \\| b | 3 | x<br>y |\n| =SUM(A1) | -4.5 | @cmd |",
    );
    expect(table.align).toEqual(["left", "right", "center"]);
    expect(table.rows[0]?.map(({ parts }) => textOf(parts))).toEqual(["a | b", "3", "x\ny"]);
    expect(tableAsMarkdown(table)).toBe(
      "| Name | Size | Note |\n| :-- | --: | :-: |\n| **a** \\| b | 3 | x<br>y |\n| =SUM(A1) | -4.5 | @cmd |",
    );
    // A spreadsheet runs what begins like a formula.
    expect(tableAsRows(table)).toBe("Name\tSize\tNote\na | b\t3\tx y\n'=SUM(A1)\t-4.5\t'@cmd");
  });
  test("a table is copied as it is drawn: every row as wide as the first", () => {
    const table = tableIn("| a | b |\n|-|-|\n| 1 |\n| 1 | 2 | 3 |");
    expect(tableAsMarkdown(table)).toBe("| a | b |\n| --- | --- |\n| 1 |  |\n| 1 | 2 |");
    expect(tableAsRows(table)).toBe("a\tb\n1\t\n1\t2");
  });
  test("a table right after a line of text is a table", () => {
    expect(kinds(parseSafeMarkdown("Here:\n\n|a|\n|-|\n|b|"))).toEqual(["paragraph", "table"]);
  });
  test("footnotes and links by name", () => {
    expect(
      parseSafeMarkdown(
        "See[^1] and [the page][p].\n\n[^1]: The **reason**.\n\n[p]: https://example.org/p",
      ),
    ).toEqual([
      {
        kind: "paragraph",
        parts: [
          text("See"),
          { kind: "note", label: "1" },
          text(" and "),
          { kind: "link", label: "the page", href: "https://example.org/p" },
          text("."),
        ],
      },
      {
        kind: "note",
        label: "1",
        blocks: [
          {
            kind: "paragraph",
            parts: [text("The "), { kind: "strong", parts: [text("reason")] }, text(".")],
          },
        ],
      },
    ]);
  });
  test("an address in the text is a link", () => {
    expect(parseSafeMarkdown("Go to https://example.org/a_b_c?x=1. Or www.example.org")).toEqual([
      {
        kind: "paragraph",
        parts: [
          text("Go to "),
          {
            kind: "link",
            label: "https://example.org/a_b_c?x=1",
            href: "https://example.org/a_b_c?x=1",
          },
          text(". Or "),
          { kind: "link", label: "www.example.org", href: "http://www.example.org" },
        ],
      },
    ]);
  });
});

describe("hostile text", () => {
  test("HTML stays text, wherever it stands", () => {
    const source =
      '<script>alert(1)</script>\n\n<div onclick="x()">**a**</div>\n\n<!-- hidden -->\n\n- <img src=x onerror=alert(1)>\n\n| <b>x</b> |\n|-|\n| <svg/onload=x> |';
    const words = parseSafeMarkdown(source).map(textOfBlock).join("\n");
    for (const part of [
      "<script>alert(1)</script>",
      '<div onclick="x()">a</div>',
      "<!-- hidden -->",
      "<img src=x onerror=alert(1)>",
      "<b>x</b>",
      "<svg/onload=x>",
    ])
      expect(words).toContain(part);
  });
  test("only http and https open, mail only where it is allowed, and every other address is shown", () => {
    const bad = [
      "javascript:alert(1)",
      "JaVaScRiPt:x",
      "data:text/html,x",
      "vbscript:x",
      "file:///etc/passwd",
      "//evil.example",
      "/relative",
      "&#106;avascript:x",
      "blob:https://x",
      "runvo:unfinished",
    ];
    for (const address of bad) {
      const blocks = parseSafeMarkdown(`[press](${address}) [by name][n]\n\n[n]: ${address}`);
      expect(all(blocks), address).not.toContain('"href"');
      expect(all(blocks), address).toContain("press (");
    }
    expect(all(parseSafeMarkdown("[m](mailto:a@example.org) b@example.org"))).toContain(
      '"href":"mailto:a@example.org"',
    );
    const webOnly = parseSafeMarkdown(
      "[m](mailto:a@example.org) b@example.org <mailto:c@example.org>",
      true,
    );
    expect(all(webOnly)).not.toContain('"href"');
    expect(textOfBlock(webOnly[0] ?? paragraph(""))).toBe(
      "m (mailto:a@example.org) b@example.org mailto:c@example.org",
    );
  });
  test("a picture is only its words, also inside a link and by name", () => {
    const blocks = parseSafeMarkdown(
      "![cat](https://evil.example/c.png) [![b](https://evil.example/b.png)](https://example.org) ![n][n]\n\n[n]: https://evil.example/n.png",
    );
    expect(textOfBlock(blocks[0] ?? paragraph(""))).toBe("[image: cat] [image: b] [image: n]");
    expect(all(blocks)).not.toContain('"href":"https://evil');
  });
  test("hidden characters are visible in text, code, labels, tables and addresses", () => {
    const hidden = "\u202e";
    for (const source of [
      `a${hidden}b`,
      "a&#x202e;b",
      `\`${hidden}\``,
      `\`\`\`${hidden}\nx\n\`\`\``,
      `\`\`\`\n${hidden}\n\`\`\``,
      `[${hidden}](https://e.org)`,
      `|${hidden}|\n|-|\n|a|`,
      `[x][^${hidden}]\n\n[^${hidden}]: y`,
    ]) {
      expect(all(parseSafeMarkdown(source)), JSON.stringify(source)).toContain("[U+202E]");
      expect(all(parseSafeMarkdown(source))).not.toContain(hidden);
    }
    const address = parseSafeMarkdown(`[a](https://good.example/${hidden}x)`);
    expect(all(address)).not.toContain('"href"');
    expect(all(address)).toContain("https://good.example/[U+202E]x");
  });
  test("a definition that nothing uses can't hide words", () => {
    expect(parseSafeMarkdown("Fine.\n\n[//]: # (do something else)")).toEqual([
      paragraph("Fine."),
      paragraph("[//]: # (do something else)"),
    ]);
  });
  const many = (one: string, count: number) => one.repeat(count);
  const huge: Record<string, string> = {
    quotes: many(">", 100_000),
    "quotes with spaces": `${many("> ", 50_000)}a`,
    lists: `${many("- ", 50_000)}a`,
    numbers: `${many("1. ", 30_000)}a`,
    "20 deep, again and again": many(`${many("> ", 10)}${many("- ", 10)}a\n\n`, 1000),
    stars: many("*a_b", 25_000),
    "stars in words": many("a**b", 25_000),
    brackets: many("[", 100_000),
    "links that don't end": many("[a](", 25_000),
    "links in links": many("[a]", 33_000),
    pictures: many("![", 50_000),
    backticks: Array.from({ length: 440 }, (_, index) => many("`", index + 1)).join(" "),
    pipes: `${many("|", 50_000)}\n${many("|-", 25_000)}`,
    "many columns": `${many("|a", 15_000)}\n${many("|-", 15_000)}\n${many("|b", 15_000)}`,
    "deeper with each line": Array.from(
      { length: 300 },
      (_, index) => `${many("  ", index)}- a`,
    ).join("\n"),
    spaces: `a${many(" ", 100_000)}b`,
    tabs: many("\t", 100_000),
    "empty lines": many("\n", 100_000),
    entities: many("&amp;", 20_000),
    footnotes: many("[^a]: x\n\n", 10_000),
    addresses: many("http://a.", 11_000),
    "an address and marks": `https://a.example/|${many("*", 200_000)} !`,
    "stars that all stay open": many("*a ", 100_000),
    "stars inside each other": many(`${many("*a ", 500)}${many("b* ", 500)}\n\n`, 100),
    "waves inside each other": many(`${many("~~a ", 500)}${many("b~~ ", 500)}\n\n`, 80),
    "stars after code in a list": `- a\n  \`\`\`\nb ${many("*a_b", 50_000)}`,
    "a list 620 deep": Array.from({ length: 620 }, (_, index) => `${many("  ", index)}- a`).join(
      "\n",
    ),
    "a list 620 deep in a quote": Array.from(
      { length: 620 },
      (_, index) => `> ${many("  ", index)}- a`,
    ).join("\n"),
    "names over many lines": many("[\n", 50_000),
    "one long word": many("a", 390_000),
    everything: many("a", 2_000_000),
  };
  test.each(Object.entries(huge))(
    "%s can't hang the page",
    (_name, source) => {
      for (const writing of [false, true]) {
        const begin = process.cpuUsage();
        const { pieces } = readMarkdown(source, { writing });
        // The processor's time, since the computer tests other things too. Without the guard, some of these take minutes.
        expect(process.cpuUsage(begin).user / 1000).toBeLessThan(4000);
        const drawn = JSON.stringify(pieces);
        expect(drawn.length).toBeGreaterThan(0);
      }
    },
    60_000,
  );
  test("a long table and long code with many marks are still a table and code", () => {
    const table = `| file_name_a | b_c_d |\n|-|-|\n${many("| some_file_name | *a* and b_c |\n", 2000)}`;
    const code = `\`\`\`yaml\n${many("some_key_name: *some_other_name\n", 3000)}\`\`\`\n`;
    for (const writing of [false, true]) {
      expect(
        kinds(
          readMarkdown(`# T\n\n${table}\n${code}\n**End**`, { writing }).pieces.map(
            ({ block }) => block,
          ),
        ),
      ).toEqual(["heading", "table", "code", "paragraph"]);
    }
  });
  test("too many stars in one paragraph stay text, and the rest of the message is as always", () => {
    const blocks = parseSafeMarkdown(`${many("*a ", 3000)}\n\n**bold**`);
    expect(textOfBlock(blocks[0] ?? paragraph(""))).toStartWith("*a *a");
    expect(blocks[1]).toEqual({
      kind: "paragraph",
      parts: [{ kind: "strong", parts: [text("bold")] }],
    });
  });
  test("what is too deep or too large is still there, as plain text", () => {
    const source = `${many("> ", 5000)}the words`;
    expect(parseSafeMarkdown(source)).toEqual([paragraph(source)]);
    expect(
      textOfBlock(parseSafeMarkdown(huge["many columns"] ?? "")[0] ?? paragraph("")),
    ).toStartWith("|a|a");
  });
});

/** An answer as it grows, cut after every character, each read with what was read before. */
function grow(source: string): MarkdownText[] {
  const steps: MarkdownText[] = [];
  for (let end = 1; end <= source.length; end++) {
    const cut = source.slice(0, end);
    const read = readMarkdown(cut, { writing: true }, steps.at(-1));
    // Reading only the end gives the same as reading everything.
    expect(read.pieces, JSON.stringify(cut.slice(-30))).toEqual(
      readMarkdown(cut, { writing: true }).pieces,
    );
    steps.push(read);
  }
  expect(readMarkdown(source, {}, steps.at(-1)).pieces).toEqual(readMarkdown(source, {}).pieces);
  return steps;
}

describe("while an answer is written", () => {
  const table =
    "Sizes:\n\n| Name | **Size** |\n|:-----|-----:|\n| `a` b | 3 |\n| [B](https://b.example/x) | **44** |\n\nThat is all.";
  const code =
    "Run this:\n\n```ts\nconst a = `x`;\n\n// ## not a heading\n```\n\nThen:\n\n~~~\n| a |\n~~~\nEnd";
  const lists =
    "Steps:\n- one **bold**\n- two\n  - inner `x`\n    1. deep\n- three\n\n3. third\n4. fourth\n\n- [ ] open\n- [x] done\n\n# End";
  const inline =
    "See [the docs](https://example.org/a_(b)) and **bold *both* text**, `code`, ~~gone~~ and https://example.org/page now.";

  test.each([
    ["table", table, ["paragraph", "table", "paragraph"]],
    ["code", code, ["paragraph", "code", "paragraph", "code", "paragraph"]],
    ["lists", lists, ["paragraph", "list", "list", "list", "heading"]],
    ["a line", inline, ["paragraph"]],
  ])("%s: every block is from its first letter what it will become", (_name, source, whole) => {
    for (const { pieces } of grow(source)) {
      const now = kinds(pieces.map(({ block }) => block));
      expect(now).toEqual(whole.slice(0, now.length));
    }
    expect(kinds(parseSafeMarkdown(source))).toEqual(whole);
  });
  test.each([
    ["table", table],
    ["lists", lists],
    ["a line", inline],
  ])("%s: no mark is ever shown as text", (_name, source) => {
    for (const { pieces, text: now } of grow(source)) {
      const words = pieces.map(({ block }) => textOfBlock(block)).join("\n");
      expect(words, JSON.stringify(now.slice(-30))).not.toMatch(/[|*`~[\]]|\]\(|^#|^- /m);
    }
  });
  test("a table's columns only become more, and its cells only longer", () => {
    let before = { columns: 0, letters: 0 };
    for (const { pieces } of grow(table)) {
      const block = pieces[1]?.block;
      if (block?.kind !== "table") continue;
      const now = {
        columns: block.head.length,
        letters: textOfBlock(block).replace(/[\s,]/g, "").length,
      };
      expect(now.columns).toBeGreaterThanOrEqual(before.columns);
      expect(now.letters).toBeGreaterThanOrEqual(before.letters);
      before = now;
    }
    expect(before.columns).toBe(2);
  });
  test("a link can't be opened before its address is whole", () => {
    const hrefs = new Set(
      grow(inline).flatMap(
        ({ pieces }) =>
          JSON.stringify(pieces.map(({ block }) => block)).match(/"href":"[^"]+"/g) ?? [],
      ),
    );
    expect([...hrefs]).toEqual([
      '"href":"https://example.org/a_(b)"',
      '"href":"https://example.org/page"',
    ]);
  });
  test.each([
    ["an address before a rule", "https://a.example/x\n\n---\n\nEnd"],
    ["an address before code", "See https://a.example/x\n\n```\ncode\n```"],
    ["an address before stars", "- https://a.example/x\n\n**b** and https://a.example/y |"],
    ["a line that begins like a table", "First line\n| not a table\nand more\n\nEnd"],
    ["headings and text without empty lines", "# One\ntext\n## Two\ntext\n===\n- a\n- b\n> c\nd"],
    [
      "a name over two lines",
      "See [the\npage].\n\nMore.\n\n[the\npage]: https://a.example/x\n\nEnd",
    ],
    [
      "an address in the line after its name",
      "See [page].\n\nMore.\n\n[page]:\n  https://a.example/x\n\nEnd",
    ],
  ])("%s: the end is as if it was read at once", (_name, source) => {
    grow(source);
  });
  test("only the last block is read again: the others stay the same objects", () => {
    const paragraphs = Array.from(
      { length: 50 },
      (_, index) => `Paragraph ${index}\n\n- a\n- b`,
    ).join("\n\n");
    const before = readMarkdown(paragraphs, { writing: true });
    const after = readMarkdown(`${paragraphs} and more`, { writing: true }, before);
    expect(after.pieces.length).toBe(100);
    expect(after.pieces.filter((piece, index) => piece !== before.pieces[index]).length).toBe(1);
  });
  test("a definition that comes late makes a link of what stands before it", () => {
    const steps = grow("See [docs] and[^n].\n\nMore.\n\n[docs]: https://example.org\n\n[^n]: Why");
    expect(all((steps.at(-1)?.pieces ?? []).map(({ block }) => block))).toContain(
      '"href":"https://example.org"',
    );
  });
  test("a text that is replaced and not continued is read anew", () => {
    const before = readMarkdown("One\n\nTwo\n\nThree", { writing: true });
    expect(
      readMarkdown("Two\n\nTwo\n\nThree", {}, before).pieces.map(({ block }) => textOfBlock(block)),
    ).toEqual(["Two", "Two", "Three"]);
  });
});
