export type DiffLine = { kind: "same" | "add" | "remove"; text: string };

/** Produces a simple readable line diff for file edits. Bounded for large inputs. */
export function simpleDiff(
  before: string,
  after: string,
  maxLines = 400,
  complete = false,
): DiffLine[] {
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
  while (
    tail < a.length - from &&
    tail < b.length - from &&
    a[a.length - tail - 1] === b[b.length - tail - 1]
  )
    tail++;
  const before = a.slice(from, a.length - tail);
  const after = b.slice(from, b.length - tail);
  const removed = before.map((text): DiffLine => ({ kind: "remove", text }));
  const added = after.map((text): DiffLine => ({ kind: "add", text }));
  const changed =
    before.length && after.length && before.length <= maxLines && after.length <= maxLines
      ? diffLines(before, after, maxLines)
      : [...removed, ...added];
  const same = (text: string): DiffLine => ({ kind: "same", text });
  return [...a.slice(0, from).map(same), ...changed, ...a.slice(a.length - tail).map(same)];
}

/**
 * `old` and `new` are the line's numbers before and after. A `gap` is what a diff leaves out, with
 * its own words.
 */
export type DiffRow = { kind: DiffLine["kind"] | "gap"; text: string; old?: number; new?: number };
export type FileDiff = { rows: DiffRow[]; added: number; removed: number };

function counted(rows: DiffRow[]): FileDiff {
  return {
    rows,
    added: rows.filter(({ kind }) => kind === "add").length,
    removed: rows.filter(({ kind }) => kind === "remove").length,
  };
}

export function diffTexts(before: string, after: string, from = 1): FileDiff {
  let old = from;
  let now = from;
  return counted(
    simpleDiff(before, after, 400, true).map(({ kind, text }) => ({
      kind,
      text,
      ...(kind !== "add" && { old: old++ }),
      ...(kind !== "remove" && { new: now++ }),
    })),
  );
}

/**
 * Reads a diff as `git diff` and the CLIs write it. Without a line that says where it is, there are
 * no numbers.
 */
export function readDiff(text: string): FileDiff {
  const rows: DiffRow[] = [];
  let old: number | undefined;
  let now: number | undefined;
  // Lines that the current part still has, so that "--- a" in it is a removed line and not a file's
  // name.
  let left = { old: 0, now: 0 };
  for (const line of text.replace(/\n$/, "").split("\n")) {
    const place = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (place) {
      old = Number(place[1]);
      now = Number(place[3]);
      left = { old: Number(place[2] ?? 1), now: Number(place[4] ?? 1) };
      rows.push({ kind: "gap", text: line });
      continue;
    }
    const outside = left.old <= 0 && left.now <= 0;
    if (
      /^(?:@@|diff |index |new file|deleted file|similarity |rename |\\ )/.test(line) ||
      (outside && /^(?:--- |\+\+\+ )/.test(line))
    ) {
      rows.push({ kind: "gap", text: line });
      continue;
    }
    const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : "same";
    if (kind !== "add") left.old--;
    if (kind !== "remove") left.now--;
    rows.push({
      kind,
      text: kind === "same" ? line.replace(/^ /, "") : line.slice(1),
      ...(kind !== "add" && old !== undefined && { old: old++ }),
      ...(kind !== "remove" && now !== undefined && { new: now++ }),
    });
  }
  return counted(rows);
}
