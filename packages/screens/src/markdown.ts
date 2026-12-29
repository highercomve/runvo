import { showHiddenChars } from "./text";

export type InlinePart =
  { kind: "text"; text: string } | { kind: "strong"; text: string } | { kind: "em"; text: string } | { kind: "code"; text: string } | { kind: "link"; label: string; href: string };

export type MarkdownBlock =
  | { kind: "heading"; level: number; parts: InlinePart[] }
  | { kind: "paragraph"; parts: InlinePart[] }
  | { kind: "code"; lang?: string; text: string }
  | { kind: "list"; ordered: boolean; items: InlinePart[][] }
  | { kind: "quote"; parts: InlinePart[] };

const SAFE_LINK = /^(?:https?:\/\/[^\s<>"{}|\\^`[\]]+|mailto:[^\s<>"{}|\\^`[\]@]+@[^\s<>"{}|\\^`[\]]+)$/i;

/** Returns the URL only when it uses a safe scheme (http, https, mailto); otherwise undefined. */
export function safeHref(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_LINK.test(trimmed)) return undefined;
  return trimmed;
}

/** Parses inline Markdown without allowing raw HTML, remote images, or hidden/mismatched links. */
export function parseInlineMarkdown(raw: string): InlinePart[] {
  const text = raw;
  const parts: InlinePart[] = [];
  let i = 0;
  let buffer = "";
  const flush = () => {
    if (buffer) {
      parts.push({ kind: "text", text: showHiddenChars(buffer) });
      buffer = "";
    }
  };

  while (i < text.length) {
    // Inline code: `...`
    if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        parts.push({ kind: "code", text: showHiddenChars(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    // Image syntax ![alt](url): never load remote images; show text only.
    if (text[i] === "!" && text[i + 1] === "[") {
      const closeBracket = text.indexOf("]", i + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const alt = showHiddenChars(text.slice(i + 2, closeBracket).trim());
          buffer += alt ? `[image: ${alt}]` : "[image]";
          i = closeParen + 1;
          continue;
        }
      }
    }
    // Link syntax [label](url): check raw URL for hidden chars so the opened address always matches the shown one.
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const rawLabel = text.slice(i + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen).trim();
          const shownUrl = showHiddenChars(rawUrl);
          const url = shownUrl === rawUrl ? safeHref(rawUrl) : undefined;
          if (url) {
            flush();
            parts.push({ kind: "link", label: showHiddenChars(rawLabel) || url, href: url });
            i = closeParen + 1;
            continue;
          }
          buffer += rawUrl ? `${showHiddenChars(rawLabel)} (${shownUrl})` : showHiddenChars(rawLabel);
          i = closeParen + 1;
          continue;
        }
      }
    }
    // Strong: **...**
    if (text[i] === "*" && text[i + 1] === "*") {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        parts.push({ kind: "strong", text: showHiddenChars(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    // Emphasis: *...*
    if (text[i] === "*" && text[i + 1] !== " " && text[i + 1] !== undefined) {
      const end = text.indexOf("*", i + 1);
      if (end > i + 1) {
        flush();
        parts.push({ kind: "em", text: showHiddenChars(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    buffer += text[i];
    i++;
  }
  flush();
  return parts;
}

/** Parses untrusted Markdown text into safe blocks (no raw HTML, no remote images, hidden chars visible). */
export function parseSafeMarkdown(input: string): MarkdownBlock[] {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^```(\w+)?/.exec(trimmed);
    if (fence) {
      const lang = fence[1];
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(showHiddenChars(lines[i] ?? ""));
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code", ...(lang ? { lang } : {}), text: codeLines.join("\n") });
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      blocks.push({ kind: "heading", level: (heading[1] ?? "#").length, parts: parseInlineMarkdown(heading[2] ?? "") });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ kind: "quote", parts: parseInlineMarkdown(quoteLines.join(" ")) });
      continue;
    }

    // Unordered or ordered list
    const ulMatch = /^[-*]\s+(.*)$/.exec(trimmed);
    const olMatch = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: InlinePart[][] = [];
      while (i < lines.length) {
        const current = (lines[i] ?? "").trim();
        const match = ordered ? /^\d+\.\s+(.*)$/.exec(current) : /^[-*]\s+(.*)$/.exec(current);
        if (!match) break;
        items.push(parseInlineMarkdown(match[1] ?? ""));
        i++;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? "";
      const ct = current.trim();
      if (!ct || ct.startsWith("```") || /^(#{1,6})\s+/.test(ct) || ct.startsWith(">") || /^[-*]\s+/.test(ct) || /^\d+\.\s+/.test(ct)) break;
      paraLines.push(current);
      i++;
    }
    blocks.push({ kind: "paragraph", parts: parseInlineMarkdown(paraLines.join("\n")) });
  }

  return blocks;
}

export type DiffLine = { kind: "same" | "add" | "remove"; text: string };

/** Produces a simple readable line diff for file edits. Bounded for large inputs. */
export function simpleDiff(before: string, after: string, maxLines = 400, complete = false): DiffLine[] {
  const a = before === "" ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const b = after === "" ? [] : after.replace(/\r\n/g, "\n").split("\n");
  return complete ? fullLineDiff(a, b, maxLines) : diffLines(a, b, maxLines);
}

function diffLines(a: string[], b: string[], maxLines: number): DiffLine[] {
  if (a.length > maxLines || b.length > maxLines) {
    const out: DiffLine[] = [];
    for (const line of a.slice(0, maxLines)) out.push({ kind: "remove", text: line });
    for (const line of b.slice(0, maxLines)) out.push({ kind: "add", text: line });
    return out;
  }

  // LCS matrix for clean small diffs
  const n = a.length;
  const m = b.length;
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    if (!row || !nextRow) continue;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) row[j] = (nextRow[j + 1] ?? 0) + 1;
      else row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] ?? "" });
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      out.push({ kind: "remove", text: a[i] ?? "" });
      i++;
    } else {
      out.push({ kind: "add", text: b[j] ?? "" });
      j++;
    }
  }
  while (i < n) {
    out.push({ kind: "remove", text: a[i] ?? "" });
    i++;
  }
  while (j < m) {
    out.push({ kind: "add", text: b[j] ?? "" });
    j++;
  }
  return out;
}

function fullLineDiff(a: string[], b: string[], maxLines: number): DiffLine[] {
  let from = 0;
  while (from < a.length && a[from] === b[from]) from++;
  let tail = 0;
  while (tail < a.length - from && tail < b.length - from && a[a.length - tail - 1] === b[b.length - tail - 1]) tail++;
  const before = a.slice(from, a.length - tail);
  const after = b.slice(from, b.length - tail);
  const removed = before.map((text): DiffLine => ({ kind: "remove", text }));
  const added = after.map((text): DiffLine => ({ kind: "add", text }));
  const changed = before.length && after.length && before.length <= maxLines && after.length <= maxLines ? diffLines(before, after, maxLines) : [...removed, ...added];
  const same = (text: string): DiffLine => ({ kind: "same", text });
  return [...a.slice(0, from).map(same), ...changed, ...a.slice(a.length - tail).map(same)];
}

/** Extracts unique http/https URLs from terminal output (stripping ANSI escape sequences). */
export function extractTerminalLinks(text: string): string[] {
  let clean = "";
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x1b && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if (c >= 0x40 && c <= 0x7e) break;
        j++;
      }
      i = j + 1;
      continue;
    }
    clean += text[i];
    i++;
  }
  const matches = clean.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,);:]+$/, "");
    const safe = safeHref(trimmed);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      out.push(safe);
    }
  }
  return out;
}

export type BufferLine = { text: string; isWrapped: boolean; full: boolean };

/** Joins wrapped or hard-broken full-width terminal buffer rows and extracts unique http/https links. */
export function extractLinksFromBufferLines(lines: BufferLine[]): string[] {
  const joined: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const prev = lines[i - 1];
    const shouldJoin = joined.length > 0 && prev !== undefined && (line.isWrapped || (prev.full && line.text.length > 0 && !/^\s/.test(line.text)));
    if (shouldJoin) {
      joined[joined.length - 1] = `${joined[joined.length - 1] ?? ""}${line.text}`;
    } else {
      joined.push(line.text);
    }
  }
  return extractTerminalLinks(joined.join("\n"));
}

/** Merges new terminal links into existing ones: longer links replace their shorter prefix, keeping only the newest `max`. */
export function mergeTerminalLinks(existing: string[], found: string[], max = 2): string[] {
  const list = [...existing];
  for (const url of found) {
    const idxExact = list.indexOf(url);
    if (idxExact !== -1) continue;
    // Ignore if already covered as a prefix of a longer existing link.
    if (list.some((item) => item.startsWith(url) && item.length > url.length)) continue;
    // Replace any shorter prefix with the longer complete link.
    const prefixIdx = list.findIndex((item) => url.startsWith(item) && url.length > item.length);
    if (prefixIdx !== -1) {
      list[prefixIdx] = url;
    } else {
      list.push(url);
    }
  }
  return list.slice(-max);
}
