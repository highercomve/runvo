import { showHiddenChars } from "./text";

const COLORS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

export type AnsiSpan = {
  text: string;
  color?: (typeof COLORS)[number];
  bold?: true;
  dim?: true;
  underline?: true;
};

/** The sequences that move the cursor or clear the screen. They have nothing to say here. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is what ANSI codes begin with.
const CODE = /\x1b\[([0-9;:?]{0,64})([@-~])/g;

/**
 * Lines of what a program printed, with their colours. Backgrounds and hidden text are left out, so that everything can be read.
 * A line that was written over, such as a progress bar, is shown as it was in the end.
 */
export function ansiLines(output: string): AnsiSpan[][] {
  let style: Omit<AnsiSpan, "text"> = {};
  return output
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => {
      const spans: AnsiSpan[] = [];
      const add = (raw: string) => {
        const text = showHiddenChars(raw);
        if (text) spans.push({ text, ...style });
      };
      let end = line.length;
      while (line[end - 1] === "\r") end--;
      const shown = line.slice(0, end).slice(line.slice(0, end).lastIndexOf("\r") + 1);
      let from = 0;
      for (const code of shown.matchAll(CODE)) {
        add(shown.slice(from, code.index));
        from = code.index + code[0].length;
        if (code[2] === "m") style = next(style, code[1] ?? "");
      }
      add(shown.slice(from));
      return spans;
    });
}

function next(style: Omit<AnsiSpan, "text">, codes: string): Omit<AnsiSpan, "text"> {
  let now = { ...style };
  const numbers = codes.split(/[;:]/).map(Number);
  for (let i = 0; i < numbers.length; i++) {
    const code = numbers[i] ?? 0;
    if (code === 0) now = {};
    else if (code === 1) now.bold = true;
    else if (code === 2) now.dim = true;
    else if (code === 4) now.underline = true;
    else if (code === 22) now = { ...now, bold: undefined, dim: undefined };
    else if (code === 24) now.underline = undefined;
    else if (code === 39) now.color = undefined;
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97))
      now.color = COLORS[code % 10];
    else if (code === 38 || code === 48) {
      const color = numbers[i + 1] === 5 ? (numbers[i + 2] ?? 16) : 16;
      if (code === 38) now.color = color < 16 ? COLORS[color % 8] : undefined;
      i += numbers[i + 1] === 5 ? 2 : 4;
    }
  }
  return now;
}
