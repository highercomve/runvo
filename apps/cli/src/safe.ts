// Control, line and direction characters, except the tab.
const DANGEROUS = /[^\P{Cc}\t]|[\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const SHORT: Record<string, string> = { "\x1b": "^[", "\r": "^M" };

/**
 * Shows what could control the terminal, reorder a text or fake another line, instead of carrying
 * it out.
 */
export const safeTerminalText = (text: string): string =>
  text.replace(
    DANGEROUS,
    (char) =>
      SHORT[char] ??
      (char < "\u0100"
        ? `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`
        : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`),
  );

/** One line of JSON with the same value, but nothing in it that a terminal carries out. */
export const safeJson = (value: unknown): string =>
  `${JSON.stringify(value).replace(DANGEROUS, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
