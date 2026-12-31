const HIDDEN_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const REVIEW_HIDDEN = /[\p{White_Space}\u2800]/u;
const EMOJI_BASE = /\p{Extended_Pictographic}/u;

function stripAnsiColors(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const code = text.charCodeAt(j);
        if ((code >= 0x30 && code <= 0x39) || code === 0x3b) {
          j++;
        } else {
          break;
        }
      }
      if (text[j] === "m") {
        i = j + 1;
        continue;
      }
    }
    out += text[i];
    i++;
  }
  return out;
}

function isVariationSelector(code: number): boolean {
  return (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xe0100 && code <= 0xe01ef);
}

function formatCode(code: number): string {
  return `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
}

function isShownAsHidden(ch: string, prev: string | undefined): boolean {
  const code = ch.codePointAt(0);
  if (code === undefined) return false;
  // Keep tab and newline as normal whitespace.
  if (code === 0x09 || code === 0x0a) return false;
  // A variation selector directly after an emoji may stay hidden.
  if (isVariationSelector(code) && prev !== undefined && EMOJI_BASE.test(prev)) return false;
  return HIDDEN_CHAR.test(ch);
}

/**
 * Replaces invisible and direction-changing characters with `[U+XXXX]` so nothing dangerous is hidden.
 * Keeps tab and newline, omits ANSI colour sequences (`CSI ...m`), and allows variation selectors right after emojis.
 */
export function showHiddenChars(text: string): string {
  return markHidden(stripAnsiColors(text), false);
}

export function showReviewText(text: string): string {
  return markHidden(text, true);
}

function markHidden(text: string, whole: boolean): string {
  let out = "";
  let prev: string | undefined;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (
      code !== undefined &&
      (whole
        ? code !== 0x0a && code !== 0x20 && (HIDDEN_CHAR.test(ch) || REVIEW_HIDDEN.test(ch))
        : isShownAsHidden(ch, prev))
    ) {
      out += formatCode(code);
    } else {
      out += ch;
    }
    prev = ch;
  }
  return out;
}

/**
 * Finds every line containing invisible or direction-changing characters that `showHiddenChars`
 * marks.
 */
export function findHiddenChars(text: string): { line: number; codes: string[] }[] {
  const lines = text.split("\n");
  const found: { line: number; codes: string[] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const codes: string[] = [];
    let prev: string | undefined;
    for (const ch of raw) {
      const code = ch.codePointAt(0);
      if (code !== undefined && isShownAsHidden(ch, prev)) {
        const tag = formatCode(code);
        if (!codes.includes(tag)) codes.push(tag);
      }
      prev = ch;
    }
    if (codes.length > 0) found.push({ line: i + 1, codes });
  }
  return found;
}
