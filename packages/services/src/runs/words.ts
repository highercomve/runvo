import type { LogLine } from "@runvo/core";
import { UNREADABLE } from "../connections";

const SHOWN = 200;
/**
 * Of a long line only the beginning is kept while it is read: enough that the longest secret (64
 * KB) that begins in what is shown is whole for the mask.
 */
const KEPT = 70_000;
const COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const VISIBLE = /[^\s\p{C}\p{Default_Ignorable_Code_Point}\u2800]/u;

/**
 * The last line so far in which something can be seen. `open`: what a stream has written of a line
 * that goes on.
 */
export type LastLine = { open: Record<LogLine["stream"], string>; text: string };

/** `text` is masked. A long line comes in pieces, and a progress bar writes over its own line. */
export function noteLine(last: LastLine, stream: LogLine["stream"], text: string, lineEnd = true) {
  const parts = text.split("\r");
  for (const [i, part] of parts.entries()) {
    const line = (last.open[stream] + part).replace(COLOURS, "").trimStart().slice(0, KEPT);
    if (VISIBLE.test(line)) last.text = line;
    last.open[stream] = lineEnd || i < parts.length - 1 ? "" : line;
  }
}

/** Masked again, since a colour in the middle of a secret hid it from the first mask. */
export function lastWords({ text }: LastLine, mask: (text: string) => string): string | undefined {
  if (text.startsWith(UNREADABLE)) return undefined;
  const words = mask(text.trim());
  return words === UNREADABLE
    ? undefined
    : words
        .slice(0, SHOWN)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trim() || undefined;
}
