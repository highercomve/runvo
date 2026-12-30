import { attention } from "micromark-core-commonmark";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import type { Construct, Extension, TokenizeContext } from "micromark-util-types";

/** In one paragraph or cell. */
const MOST = 1000;
const DEEPEST = 50;

/**
 * The parser's time grows much faster than the number of stars that belong together. What is too
 * much of it stays the text that it is.
 */
function limited(marks: Construct, name: string): Construct {
  const seen = new WeakMap<TokenizeContext, { all: number; open: number }>();
  return {
    ...marks,
    name,
    tokenize(effects, ok, nok) {
      const count = seen.get(this) ?? { all: 0, open: 0 };
      seen.set(this, count);
      if (count.all >= MOST || count.open >= DEEPEST) return nok;
      return marks.tokenize.call(
        this,
        effects,
        (code) => {
          const mark = this.events.at(-1)?.[1];
          count.all++;
          if (mark?._open && !mark._close) count.open++;
          if (mark?._close && !mark._open && count.open) count.open--;
          return ok(code);
        },
        nok,
      );
    },
  };
}

const stars = limited(attention, "limitedAttention");

const strike = [gfmStrikethrough({ singleTilde: false }).text?.[126] ?? []]
  .flat()
  .map((marks) => limited(marks, "limitedStrikethrough"));

export const limitedMarks: Extension = {
  text: { 42: stars, 95: stars, 126: strike },
  disable: { null: ["attention", "strikethrough"] },
};
