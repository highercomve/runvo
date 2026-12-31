/** The address of a link whose own isn't written yet. */
export const UNFINISHED = "runvo:unfinished";

const FENCE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
/** What may become a list, a heading, a rule or a code block with the next letter, and is nothing yet. */
const NOTHING_YET = /(?:^|\n)[ \t>]*(?:[-+*=_~`|]|--|==|\*\*|__|~~|``|#{1,6}|\d{1,9}[.)]?)[ \t]*$/;

const EMPTY_TASK = /((?:^|\n)[ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[(?:[ xX]\]?)?[ \t]*$/;
const BLOCK_START = /^[ \t]*(?:[-*+]|\d{1,9}[.)]|#{1,6}|>)[ \t]/;
const RULER = /^[ \t]*[|:-][ \t|:-]*$/;
/** More open marks are no emphasis anymore, as `limitedMarks` reads them. */
const MOST_OPEN = 50;
const WORD = /[\p{L}\p{N}]/u;

/**
 * Completes Markdown that is still being written, so that its end is read as what it will become: an open table, code block, list, link or emphasis.
 * Only the last block can change by it.
 */
export function finishMarkdown(text: string): string {
  const fence = openFence(text);
  if (fence) {
    const last = text.lastIndexOf("\n") + 1;
    // The language isn't whole yet.
    if (fence.at === last)
      return text.slice(0, last) + text.slice(last).replace(/([`~]{3,}).*$/, "$1");
    const line = text.slice(last).replace(/^[ \t>]+/, "");
    return line && line === fence.mark[0]?.repeat(line.length)
      ? text.slice(0, Math.max(0, last - 1))
      : text;
  }
  const whole = text.replace(/\n$/, "").replace(EMPTY_TASK, "$1").replace(NOTHING_YET, "");
  const all = whole.split("\n");
  const lines = all.slice(all.findLastIndex((one) => /^[ \t>]*$/.test(one)) + 1);
  const last = lines.length - 1;
  const line = lines[last] ?? "";
  const head = lines[last - 1] ?? "";
  const inTable = lines
    .slice(0, last)
    .some((one, index) => index > 0 && RULER.test(one) && one.includes("-"));
  if (!inTable && head.includes("|") && RULER.test(line))
    return whole.slice(0, whole.length - line.length) + ruler(head, line);
  if (!inTable && /^[ \t]*\|/.test(line)) {
    if (!/[^\s|]/.test(line)) return whole.slice(0, whole.length - line.length);
    const done = `${finishCell(line).trimEnd().replace(/\|$/, "").trimEnd()} |`;
    return `${whole.slice(0, whole.length - line.length)}${done}\n${ruler(done, "")}`;
  }
  if (inTable) return whole.slice(0, whole.length - line.length) + finishCell(line);
  const start = lines.findLastIndex((one) => BLOCK_START.test(one));
  const scope = start < 0 ? lines.join("\n") : lines.slice(start).join("\n");
  const marker = BLOCK_START.exec(scope)?.[0] ?? "";
  return (
    whole.slice(0, whole.length - scope.length) + marker + finishInline(scope.slice(marker.length))
  );
}

function openFence(text: string): { mark: string; at: number } | undefined {
  let open: { mark: string; at: number } | undefined;
  let at = 0;
  for (const line of text.split("\n")) {
    const [, mark, rest = ""] = FENCE.exec(line) ?? [];
    if (!open) {
      if (mark && !(mark.startsWith("`") && rest.includes("`"))) open = { mark, at };
    } else if (mark?.startsWith(open.mark) && !rest.trim()) open = undefined;
    at += line.length + 1;
  }
  return open;
}

/** The row under a table's head, with as many cells. What is there of it already stays. */
function ruler(head: string, begun: string): string {
  const cells = (row: string) =>
    row
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/(?<!\\)\|/);
  const there = cells(begun);
  return `|${cells(head)
    .map((_, index) => {
      const cell = there[index]?.trim() ?? "";
      return cell.includes("-") ? cell : `${cell}-`;
    })
    .join("|")}|`;
}

function finishCell(line: string): string {
  const at = line.search(/(?<!\\)\|[^|]*$/) + 1;
  return line.slice(0, at) + finishInline(line.slice(at));
}

/** Closes what is open in a text without blocks. */
function finishInline(text: string): string {
  const open: { mark: string; at: number }[] = [];
  const close = (upTo: string) => {
    let out = upTo;
    for (const { mark, at } of open.reverse()) {
      const inside = out.slice(at + mark.length);
      if (!inside.trim() || /^!?\[\^/.test(out.slice(at))) out = out.slice(0, at);
      else if (!mark.endsWith("[")) out = out.trimEnd() + mark;
      else if (inside.length <= 200) out = `${out.trimEnd()}](${UNFINISHED})`;
    }
    return out;
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\") {
      if (i === text.length - 1) return close(text.slice(0, i));
      i += 2;
      continue;
    }
    if (ch === "[") {
      if (open.length < MOST_OPEN)
        open.push(text[i - 1] === "!" ? { mark: "![", at: i - 1 } : { mark: "[", at: i });
      i++;
      continue;
    }
    if (ch === "]") {
      const at = open.findLastIndex(({ mark }) => mark.endsWith("["));
      const label = text.slice(open[at]?.at ?? i, i + 1);
      if (at >= 0) {
        open.length = at;
        const next = text[i + 1];
        const end =
          next === "(" ? closing(text, i + 2) : next === "[" ? text.indexOf("]", i + 2) : i;
        const maybe = next === undefined && !/^\[(?:\^.*|\d+|[ xX]?)\]$/.test(label);
        if (end < 0 || maybe) return close(`${text.slice(0, i + 1)}(${UNFINISHED})`);
        i = end;
      }
      i++;
      continue;
    }
    if (!"`*_~".includes(ch)) {
      i++;
      continue;
    }
    let end = i;
    while (text[end] === ch) end++;
    const mark = text.slice(i, end);
    if (ch === "`") {
      const until = sameRun(text, end, mark.length);
      if (until < 0) {
        const code = text.slice(end).replace(/`+$/, "");
        return close(text.slice(0, i) + (code.trim() ? mark + code + mark : ""));
      }
      i = until;
      continue;
    }
    const before = text[i - 1];
    const after = text[end];
    const at = before && !/\s/.test(before) ? open.findLastIndex((one) => one.mark === mark) : -1;
    if (at >= 0) open.length = at;
    else if (
      after === undefined &&
      (open.at(-1)?.mark.startsWith(mark) || !before || !WORD.test(before))
    )
      return close(text.slice(0, i));
    else if (
      after !== undefined &&
      !/\s/.test(after) &&
      !(before && WORD.test(before)) &&
      (ch !== "~" || mark.length === 2) &&
      open.length < MOST_OPEN
    )
      open.push({ mark, at: i });
    i = end;
  }
  return close(text);
}

/** The place of the bracket that ends an address. */
function closing(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "(") depth++;
    else if (text[i] === ")" && depth-- === 0) return i;
  }
  return -1;
}

/** The end of the next run of exactly so many backticks. */
function sameRun(text: string, from: number, length: number): number {
  for (let i = text.indexOf("`", from); i >= 0; i = text.indexOf("`", i)) {
    const start = i;
    while (text[i] === "`") i++;
    if (i - start === length) return i;
  }
  return -1;
}
