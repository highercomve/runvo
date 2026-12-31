import { safeHref } from "@runvo/core";
import type { Definition, Nodes, PhrasingContent, RootContent, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { limitedMarks } from "./markdownMarks";
import { finishMarkdown, UNFINISHED } from "./markdownTail";
import { showHiddenChars } from "./text";

export { safeHref };

export type InlinePart =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "strike"; parts: InlinePart[] }
  /** `parts` only if the label is more than text. */
  | { kind: "link"; label: string; href: string; app?: true; parts?: InlinePart[] }
  /** A link whose address is still being written. */
  | { kind: "unfinished_link"; parts: InlinePart[] }
  | { kind: "note"; label: string };
/** `source` is its Markdown. */
export type TableCell = { parts: InlinePart[]; source: string };
export type MarkdownTable = {
  kind: "table";
  align: (("left" | "right" | "center") | undefined)[];
  head: TableCell[];
  rows: TableCell[][];
};
export type ListItem = { checked?: boolean; blocks: MarkdownBlock[] };
export type MarkdownBlock =
  | { kind: "heading"; level: number; parts: InlinePart[] }
  | { kind: "paragraph"; parts: InlinePart[] }
  | { kind: "code"; lang?: string; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "quote"; blocks: MarkdownBlock[] }
  | MarkdownTable
  | { kind: "rule" }
  | { kind: "note"; label: string; blocks: MarkdownBlock[] };

/** A block of the text's first level. It is the same object as before as long as nothing in it changed. */
export type MarkdownPiece = { block: MarkdownBlock; source: string; start: number };
export type MarkdownText = { text: string; pieces: MarkdownPiece[]; references: string };

function isAppLink(url: string, known: (path: string) => boolean) {
  if (!url.startsWith("/") || url.startsWith("//") || /[\s\\]/.test(url)) return false;
  const [path = ""] = url.split(/[?#]/, 1);
  try {
    if (
      path.split("/").some((segment) => {
        const decoded = decodeURIComponent(segment);
        return (
          decoded === "." ||
          decoded === ".." ||
          /[/\\]/.test(decoded) ||
          [...decoded].some((char) => char < " " || char === "\x7f")
        );
      })
    )
      return false;
    return known(path);
  } catch {
    return false;
  }
}

const DEEPEST = 20;
const WIDEST = 100;
const LONGEST = 400_000;
/** What may name an address or a note. Its name can go over several lines, and the address can stand in the next one. */
const REFERENCE =
  /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*\[(?:\\[\s\S]|[^\]\\]){1,999}\]:.*(?:\n.*)?/gm;
/** HTML is not a language of its own here: it stays the text that it is. */
const options = {
  extensions: [
    gfm({ singleTilde: false }),
    limitedMarks,
    { disable: { null: ["htmlFlow", "htmlText"] } },
  ],
  mdastExtensions: [gfmFromMarkdown()],
};

/** Parses untrusted Markdown into safe blocks: no raw HTML, no pictures from elsewhere, hidden characters visible. */
export function parseSafeMarkdown(input: string, webLinksOnly = false): MarkdownBlock[] {
  return readMarkdown(input, { webLinksOnly }).pieces.map(({ block }) => block);
}

/** `writing`: more will come. `before` is what was read of the same text a moment ago: only its end is read again, from the last block that follows an empty line. */
export function readMarkdown(
  input: string,
  {
    webLinksOnly = false,
    writing = false,
    appLink,
  }: { webLinksOnly?: boolean; writing?: boolean; appLink?: (path: string) => boolean },
  before?: MarkdownText,
): MarkdownText {
  const text = input.replace(/\r\n?/g, "\n");
  if (tooHard(text))
    return {
      text,
      references: "",
      pieces: [
        {
          block: { kind: "paragraph", parts: [{ kind: "text", text: showHiddenChars(text) }] },
          source: text,
          start: 0,
        },
      ],
    };
  // A reference can change what comes before it.
  const references = (text.match(REFERENCE) ?? []).join("\n");
  const alone =
    before &&
    !references &&
    !before.references &&
    before.pieces.findLast(({ start }) =>
      /\n[ \t]*\n$/.test(before.text.slice(Math.max(0, start - 100), start)),
    );
  const from = alone ? alone.start : 0;
  const kept =
    before && text.startsWith(before.text.slice(0, from))
      ? before.pieces.filter(({ start }) => start < from)
      : [];
  const start = kept.length ? from : 0;
  const source = writing ? finishMarkdown(text.slice(start)) : text.slice(start);
  const tree = fromMarkdown(source, options);
  const read = reader(source, tree.children, webLinksOnly, writing, appLink);
  const fresh = tree.children.flatMap((node): MarkdownPiece[] => {
    const block = read.block(node, 0);
    const at = source.lastIndexOf("\n", (node.position?.start.offset ?? 0) - 1) + 1;
    return block
      ? [{ block, source: source.slice(at, node.position?.end.offset), start: start + at }]
      : [];
  });
  const same = before?.references === references ? before.pieces : [];
  const pieces = [...kept, ...fresh].map((piece, index) => {
    const old = same[index];
    // While it is written, the end of a text can look the same and mean something else.
    return old?.source === piece.source &&
      old.start === piece.start &&
      index < kept.length + fresh.length - 1 &&
      index < same.length - 1
      ? old
      : piece;
  });
  return { text, pieces, references };
}

/** The parser takes far too long for very many blocks inside each other, whether they begin in one line or each a little further to the right. */
function tooHard(text: string): boolean {
  if (text.length > LONGEST) return true;
  /** Where the content of each open list begins. */
  const lists: number[] = [];
  let fence = "";
  for (const line of text.split("\n")) {
    // Code that begins at the very left ends only with its own mark.
    const [, mark, rest = ""] = /^(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (fence) {
      if (mark?.startsWith(fence) && !rest.trim()) fence = "";
      continue;
    }
    if (mark && !(mark.startsWith("`") && rest.includes("`"))) {
      fence = mark;
      continue;
    }
    const inLine = nesting(line);
    if (!inLine) continue;
    const before = /^[ \t>]*/.exec(line)?.[0] ?? "";
    let column = 0;
    for (const ch of before) column += ch === "\t" ? 4 - (column % 4) : 1;
    while ((lists.at(-1) ?? -1) > column) lists.pop();
    if (lists.length + inLine > DEEPEST) return true;
    if (line.length > before.length) lists.push(column + 2);
  }
  return false;
}

/** How many quotes and lists begin in this line. */
function nesting(line: string): number {
  let count = 0;
  let i = 0;
  for (;;) {
    while (line[i] === " " || line[i] === "\t") i++;
    const ch = line[i] ?? "";
    if (ch === ">") i++;
    else {
      let end = i;
      while (end - i < 9 && /\d/.test(line[end] ?? "")) end++;
      if (end > i ? !".)".includes(line[end] ?? " ") : !"-+*".includes(ch || " ")) return count;
      if (!/^[ \t]?$/.test(line[end + 1] ?? "")) return count;
      i = end + 1;
    }
    if (i > line.length) return count;
    count++;
  }
}

function reader(
  source: string,
  nodes: RootContent[],
  webLinksOnly: boolean,
  writing: boolean,
  appLink?: (path: string) => boolean,
) {
  const definitions = new Map<string, Definition>();
  const used = new Set<string>();
  const look = (node: Nodes) => {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node);
    if (node.type === "linkReference" || node.type === "imageReference") used.add(node.identifier);
    if ("children" in node) node.children.forEach(look);
  };
  if (source.includes("]:")) nodes.forEach(look);
  const lastLine = source.lastIndexOf("\n") + 1;
  const cut = (node: Nodes) => source.slice(node.position?.start.offset, node.position?.end.offset);
  const plain = (text: string): InlinePart[] => [{ kind: "text", text: showHiddenChars(text) }];

  function link(
    node: Extract<PhrasingContent, { type: "link" | "linkReference" }>,
    url: string,
  ): InlinePart[] {
    const parts = inline(node.children);
    const label = textOf(parts);
    const end = node.position?.end.offset ?? 0;
    // An address without brackets grows letter by letter: it can't be opened before it is whole. A new line ends it.
    const growing =
      writing &&
      end >= lastLine &&
      !cut(node).startsWith("[") &&
      /^[*_~`|\s-]*$/.test(source.slice(end).replace(/^\S+/, ""));
    if (writing && (url === UNFINISHED || growing)) return [{ kind: "unfinished_link", parts }];
    const shown = showHiddenChars(url);
    if (shown === url && appLink && isAppLink(url, appLink))
      return [{ kind: "link", app: true, href: url, label: label || url, parts }];
    const href =
      shown === url && (!webLinksOnly || /^https?:\/\//i.test(url)) ? safeHref(url) : undefined;
    if (href)
      return [
        {
          kind: "link",
          label: label || href,
          href,
          ...(parts.some(({ kind }) => kind !== "text") && { parts }),
        },
      ];
    return !url || label === shown || `mailto:${label}` === url
      ? parts
      : [...parts, { kind: "text", text: ` (${shown})` }];
  }

  function inline(children: PhrasingContent[]): InlinePart[] {
    const out: InlinePart[] = [];
    for (const part of children.flatMap(inlineOf)) {
      const last = out.at(-1);
      if (part.kind === "text" && last?.kind === "text")
        out[out.length - 1] = { kind: "text", text: last.text + part.text };
      else out.push(part);
    }
    return out;
  }

  function inlineOf(node: PhrasingContent): InlinePart[] {
    switch (node.type) {
      case "text":
        return plain(node.value);
      case "break":
        return [{ kind: "text", text: "\n" }];
      case "inlineCode":
        return [{ kind: "code", text: showHiddenChars(node.value) }];
      case "strong":
        return [{ kind: "strong", parts: inline(node.children) }];
      case "emphasis":
        return [{ kind: "em", parts: inline(node.children) }];
      case "delete":
        return [{ kind: "strike", parts: inline(node.children) }];
      case "link":
        return link(node, node.url);
      case "linkReference":
        return link(node, definitions.get(node.identifier)?.url ?? "");
      case "image":
      case "imageReference":
        return plain(node.alt?.trim() ? `[image: ${node.alt.trim()}]` : "[image]");
      case "footnoteReference":
        return [{ kind: "note", label: showHiddenChars(node.label ?? node.identifier) }];
      default:
        return plain(cut(node));
    }
  }

  function table(node: Table): MarkdownBlock {
    const [head, ...rows] = node.children.map((row) =>
      row.children.map((cell): TableCell => {
        const parts = inline(cell.children).map((part) =>
          part.kind === "text" ? { ...part, text: part.text.replace(/<br ?\/?>/gi, "\n") } : part,
        );
        return {
          parts,
          source: showHiddenChars(
            cut(cell)
              .replace(/^\|/, "")
              .replace(/(?<!\\)\|$/, "")
              .trim(),
          ),
        };
      }),
    );
    if (!head || head.length > WIDEST) return { kind: "paragraph", parts: plain(cut(node)) };
    return {
      kind: "table",
      align: head.map((_, index) => node.align?.[index] ?? undefined),
      head,
      rows,
    };
  }

  function blocks(children: RootContent[], depth: number): MarkdownBlock[] {
    return children.flatMap((child) => block(child, depth) ?? []);
  }

  function block(node: RootContent, depth: number): MarkdownBlock | undefined {
    if (depth > DEEPEST) return { kind: "paragraph", parts: plain(cut(node)) };
    switch (node.type) {
      case "heading":
        return { kind: "heading", level: node.depth, parts: inline(node.children) };
      case "paragraph":
        return { kind: "paragraph", parts: inline(node.children) };
      case "code": {
        const lang = showHiddenChars(node.lang ?? "").slice(0, 40);
        return { kind: "code", ...(lang && { lang }), text: showHiddenChars(node.value) };
      }
      case "blockquote":
        return { kind: "quote", blocks: blocks(node.children, depth + 1) };
      case "list":
        return {
          kind: "list",
          ordered: node.ordered === true,
          start: node.start ?? 1,
          items: node.children.map((item) => ({
            ...(typeof item.checked === "boolean" && { checked: item.checked }),
            blocks: blocks(item.children, depth + 1),
          })),
        };
      case "table":
        return table(node);
      case "thematicBreak":
        return { kind: "rule" };
      case "footnoteDefinition":
        return {
          kind: "note",
          label: showHiddenChars(node.label ?? node.identifier),
          blocks: blocks(node.children, depth + 1),
        };
      case "definition":
        // Nothing that was written may be missing without a sign.
        return used.has(node.identifier)
          ? undefined
          : { kind: "paragraph", parts: plain(cut(node)) };
      default:
        return { kind: "paragraph", parts: plain(cut(node)) };
    }
  }
  return { block };
}

/** The words of a text, without its marks. */
export function textOf(parts: InlinePart[]): string {
  return parts
    .map((part) => {
      if (part.kind === "link") return part.label;
      if (part.kind === "note") return "";
      return "parts" in part ? textOf(part.parts) : part.text;
    })
    .join("");
}

export function textOfBlock(block: MarkdownBlock): string {
  switch (block.kind) {
    case "heading":
    case "paragraph":
      return textOf(block.parts);
    case "code":
      return block.text;
    case "rule":
      return "";
    case "table":
      return [block.head, ...block.rows]
        .map((row) => row.map(({ parts }) => textOf(parts)).join(", "))
        .join("\n");
    case "list":
      return block.items.map((item) => item.blocks.map(textOfBlock).join("\n")).join("\n");
    default:
      return block.blocks.map(textOfBlock).join("\n");
  }
}

/** Each row has as many cells as the first one, as it is drawn. */
export function tableAsMarkdown({ align, head, rows }: MarkdownTable): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const marks = { left: ":--", right: "--:", center: ":-:", none: "---" };
  return [
    line(head.map(({ source }) => source)),
    line(align.map((side) => marks[side ?? "none"])),
    ...rows.map((row) => line(head.map((_, place) => row[place]?.source ?? ""))),
  ].join("\n");
}

/** Rows and columns as spreadsheets take them. A cell that would be read as a formula stays text. */
export function tableAsRows({ head, rows }: MarkdownTable): string {
  const cell = (one?: TableCell) => {
    const text = textOf(one?.parts ?? [])
      .replace(/\s+/g, " ")
      .trim();
    return /^[=+\-@]/.test(text) && !/^[+-]?[\d.,]+\s?%?$/.test(text) ? `'${text}` : text;
  };
  return [head, ...rows]
    .map((row) => head.map((_, place) => cell(row[place])).join("\t"))
    .join("\n");
}
