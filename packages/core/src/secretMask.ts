const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encode(value: string) {
  const escaped = encodeURIComponent(value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD"));
  const bytes = Uint8Array.from(escaped.match(/%[0-9A-F]{2}|./g) ?? [], (part) =>
    part.length === 1 ? part.charCodeAt(0) : Number.parseInt(part.slice(1), 16),
  );
  const base64 = (part: Uint8Array) => {
    let result = "";
    for (let i = 0; i < part.length; i += 3) {
      const one = part[i] ?? 0;
      const two = part[i + 1] ?? 0;
      const three = part[i + 2] ?? 0;
      result += alphabet.charAt(one >> 2) + alphabet.charAt(((one & 3) << 4) | (two >> 4));
      result += i + 1 < part.length ? alphabet.charAt(((two & 15) << 2) | (three >> 6)) : "=";
      result += i + 2 < part.length ? alphabet.charAt(three & 63) : "=";
    }
    return result;
  };
  const url = (text: string) => text.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const middles = [];
  for (let offset = 0; offset < 3 && offset < bytes.length; offset++) {
    const middle = base64(bytes.subarray(offset, bytes.length - ((bytes.length - offset) % 3)));
    middles.push(middle, url(middle));
  }
  const full = base64(bytes);
  return {
    base64: full,
    base64url: url(full),
    hex: Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    middles,
  };
}

/**
 * The spellings in which a value may turn up: as it is, without line ends, in JSON, base64, hex and
 * in addresses.
 */
export function secretForms(values: string[]): string[] {
  const found = new Set<string>();
  const add = (value: string) => {
    if (value.length >= 4) found.add(value);
  };

  const lowerCase = (encoded: string) =>
    encoded.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase());
  for (const value of values) {
    add(value);
    add(JSON.stringify(value).slice(1, -1));
    const json = JSON.stringify(value).replace(
      /[^\x20-\x7E]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    add(json);
    add(json.slice(1, -1));
    add(encode(json).base64);
    add(value.replace(/\s/g, ""));
    // The lines of a log come without their ends.
    add(value.replace(/[\r\n]/g, ""));
    for (const line of value.split(/\r?\n/)) if (line.length >= 8) add(line);
    const { base64, base64url, hex, middles } = encode(value);
    add(base64);
    add(base64url);
    for (const middle of middles) add(middle);
    add(hex);
    add(hex.toUpperCase());
    const safe = value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
    const form = encodeURIComponent(safe)
      .replace(/%20/g, "+")
      .replace(/[!'()~]/g, (letter) => "%" + letter.charCodeAt(0).toString(16).toUpperCase());
    add(form);
    add(lowerCase(form));
    try {
      add(encodeURIComponent(value));
      add(lowerCase(encodeURIComponent(value)));
    } catch {
      // Half a character can't be written in an address.
    }
  }
  return [...found];
}

/**
 * Finds all forms at once and looks at each character once (Aho-Corasick). A state is the longest beginning of a form
 * that the text ends with. Plain number arrays, since a long key has a million states.
 */
function compile(patterns: string[]) {
  const size = patterns.reduce((sum, pattern) => sum + pattern.length, 1);
  const parent = new Int32Array(size);
  const code = new Uint16Array(size);
  const fail = new Int32Array(size);
  const depth = new Int32Array(size);
  /** The longest form that ends here. */
  const longest = new Int32Array(size);
  let made = 1;
  /** All steps from one state to the next, in one hash table that is at most half full. */
  const bits = Math.ceil(Math.log2(size)) + 1;
  const table = new Int32Array(2 ** bits);
  const last = table.length - 1;
  const placeOf = (state: number, character: number): number => {
    let place =
      (Math.imul(state, 0x9e3779b1) ^ Math.imul(character + 1, 0x85ebca6b)) >>> (32 - bits);
    for (
      let next = table[place] ?? 0;
      next !== 0 && (parent[next] !== state || code[next] !== character);
      next = table[place] ?? 0
    )
      place = (place + 1) & last;
    return place;
  };
  for (const pattern of patterns) {
    let state = 0;
    for (let i = 0; i < pattern.length; i++) {
      const character = pattern.charCodeAt(i);
      const place = placeOf(state, character);
      let next = table[place] ?? 0;
      if (next === 0) {
        next = made++;
        parent[next] = state;
        code[next] = character;
        depth[next] = i + 1;
        table[place] = next;
      }
      state = next;
    }
    longest[state] = pattern.length;
  }
  const move = (from: number, character: number): number => {
    let state = from;
    for (;;) {
      const next = table[placeOf(state, character)] ?? 0;
      if (next !== 0 || state === 0) return next;
      state = fail[state] ?? 0;
    }
  };
  // Where to go on after a mismatch is known for the shorter beginnings first.
  const byDepth = new Uint32Array(made)
    .map((_, state) => state)
    .sort((a, b) => (depth[a] ?? 0) - (depth[b] ?? 0));
  for (const state of byDepth) {
    if ((depth[state] ?? 0) < 2) continue;
    const back = move(fail[parent[state] ?? 0] ?? 0, code[state] ?? 0);
    fail[state] = back;
    longest[state] = Math.max(longest[state] ?? 0, longest[back] ?? 0);
  }
  return { move, depth, longest };
}

export function compileSecretMask(patterns: string[]) {
  const { move, depth, longest } = compile(patterns);

  function stream() {
    let state = 0;
    /** Characters read so far, and up to where nothing that comes can change what is hidden. */
    let read = 0;
    let sure = 0;
    let pieces: { text: string; from: number }[] = [];
    let taken = 0;
    /** What to hide, in order and apart from each other. */
    let hidden: { from: number; to: number }[] = [];
    /** So many of them are in pieces that were taken. */
    let gone = 0;
    const cover = (from: number, to: number) => {
      let begin = from;
      for (let last = hidden.at(-1); last && last.to >= begin; last = hidden.at(-1)) {
        begin = Math.min(begin, last.from);
        hidden.pop();
      }
      gone = Math.min(gone, hidden.length);
      hidden.push({ from: begin, to });
    };
    return {
      add(text: string) {
        pieces.push({ text, from: read });
        for (let i = 0; i < text.length; i++) {
          state = move(state, text.charCodeAt(i));
          const length = longest[state] ?? 0;
          if (length !== 0) cover(read + i + 1 - length, read + i + 1);
        }
        read += text.length;
        const begun = read - (depth[state] ?? 0);
        // What is hidden already stays hidden, whatever follows.
        const last = hidden.at(-1);
        sure = Math.max(sure, last && last.from <= begun ? Math.max(last.to, begun) : begun);
      },
      take() {
        const piece = pieces[taken];
        const to = piece ? piece.from + piece.text.length : 0;
        if (!piece || to > sure) return undefined;
        if (++taken > 1000) {
          pieces = pieces.slice(taken);
          taken = 0;
        }
        let text = "";
        let at = piece.from;
        for (let i = gone; i < hidden.length; i++) {
          const range = hidden[i];
          if (!range || range.from >= to) break;
          const begin = Math.max(range.from, at);
          text +=
            piece.text.slice(at - piece.from, begin - piece.from) +
            "*".repeat(Math.min(range.to, to) - begin);
          at = Math.min(range.to, to);
          if (range.to <= to) gone++;
        }
        if (gone > 1000) {
          hidden = hidden.slice(gone);
          gone = 0;
        }
        return text + piece.text.slice(at - piece.from);
      },
      hide() {
        if (sure < read) cover(sure, read);
        sure = read;
      },
      end() {
        sure = read;
      },
    };
  }

  function text(whole: string, unfinished = false) {
    // Like the lines of a log, so that a value that was broken into lines is found too.
    const parts = whole.split(/([\r\n]+)/);
    const lines = stream();
    for (let i = 0; i < parts.length; i += 2) lines.add(parts[i] ?? "");
    if (unfinished) lines.hide();
    else lines.end();
    return parts.map((part, i) => (i % 2 ? part : lines.take())).join("");
  }

  function fragments() {
    let state = 0;
    let tail = "";
    return (piece: string) => {
      const joined = tail + piece;
      const offset = tail.length;
      const plain = piece.replace(/[\r\n]/g, "");
      for (let i = 0; i < plain.length; i++) state = move(state, plain.charCodeAt(i));
      const recent = tail + plain;
      tail = recent.slice(recent.length - (depth[state] ?? 0));
      return text(joined, true).slice(offset);
    };
  }
  return { fragments, text, stream };
}
