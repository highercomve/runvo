import { safeHref } from "@runvo/core";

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
    const shouldJoin =
      joined.length > 0 &&
      prev !== undefined &&
      (line.isWrapped || (prev.full && line.text.length > 0 && !/^\s/.test(line.text)));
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
