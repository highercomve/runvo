import { utf8Length } from "./pipeline/duration";

const MB = 1_000_000;

/** What one message to the main agent may carry. */
export const CHAT_FILES = {
  count: 20,
  picture: 10 * MB,
  file: 50 * MB,
  together: 100 * MB,
  name: 200,
} as const;

/** An attachment that was put up and never sent. */
export const UNSENT_FILE_LIFE = 24 * 60 * 60_000;
/** Where they lie in the agent's private folder. */
export const ATTACHMENTS = "attachments";

export const PICTURES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type PictureType = (typeof PICTURES)[number];

/** By the first bytes. What a name or a browser says about a file doesn't count. */
export function pictureOf(begin: Uint8Array): PictureType | undefined {
  const text = String.fromCharCode(...begin.subarray(0, 12));
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (text.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (text.startsWith("GIF87a") || text.startsWith("GIF89a")) return "image/gif";
  if (text.startsWith("RIFF") && text.slice(8) === "WEBP") return "image/webp";
  return undefined;
}

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu;

/**
 * A file's name with everything in it visible, also a tab, a line break or the begin of a colour.
 */
export const visibleName = (name: string) =>
  name.replace(
    HIDDEN,
    (hidden) => `[U+${(hidden.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`,
  );

/** Why this file can't be attached to a message that has these already. */
export function chatFileProblem(
  file: { name: string; size: number; picture: boolean },
  others: { size: number }[],
): string | undefined {
  const name = visibleName(file.name);
  const most = file.picture ? CHAT_FILES.picture : CHAT_FILES.file;
  if (file.size > most)
    return `"${name}" is too large. ${file.picture ? "A picture" : "A file"} can have at most ${most / MB} MB.`;
  if (others.length >= CHAT_FILES.count)
    return `"${name}" wasn't added. A message can have at most ${CHAT_FILES.count} attachments.`;
  if (others.reduce((sum, { size }) => sum + size, file.size) > CHAT_FILES.together)
    return `"${name}" wasn't added. The attachments of a message can have at most ${CHAT_FILES.together / MB} MB together.`;
  return undefined;
}

/**
 * A name for the agent's folder: one plain part of a path, everything in it visible, and different
 * from those that are `taken`.
 */
export function safeFileName(name: string, taken: string[] = []): string {
  const plain = visibleName(name.replace(/\p{Cs}/gu, "\uFFFD").normalize("NFC"))
    .replace(/[/\\]/g, "_")
    .trim();
  const whole = /^\.*$/.test(plain) ? "file" : plain;
  const dot = whole.lastIndexOf(".");
  const end = dot > 0 && whole.length - dot <= 20 ? whole.slice(dot) : "";
  const begin = [...whole.slice(0, whole.length - end.length)];
  const used = new Set(taken.map((other) => other.toLowerCase()));
  for (let number = 1; ; number++) {
    const last = `${number > 1 ? ` (${number})` : ""}${end}`;
    while (utf8Length(begin.join("") + last) > CHAT_FILES.name) begin.pop();
    const answer = (begin.join("") + last).trim();
    if (!used.has(answer.toLowerCase())) return answer;
  }
}
