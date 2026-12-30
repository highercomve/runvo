import type { LanguageFn } from "highlight.js";
import { useEffect, useState } from "react";

type Load = () => Promise<{ default: LanguageFn }>;

/** Each comes with a file of its own, only once a text in it is shown. */
const LANGUAGES: Record<string, Load> = {
  typescript: () => import("highlight.js/lib/languages/typescript"),
  python: () => import("highlight.js/lib/languages/python"),
  bash: () => import("highlight.js/lib/languages/bash"),
  json: () => import("highlight.js/lib/languages/json"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
  xml: () => import("highlight.js/lib/languages/xml"),
  css: () => import("highlight.js/lib/languages/css"),
  go: () => import("highlight.js/lib/languages/go"),
  rust: () => import("highlight.js/lib/languages/rust"),
  java: () => import("highlight.js/lib/languages/java"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  sql: () => import("highlight.js/lib/languages/sql"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  php: () => import("highlight.js/lib/languages/php"),
};

const NAMES: Record<string, string> = {
  ...Object.fromEntries(
    ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "javascript"].map((name) => [
      name,
      "typescript",
    ]),
  ),
  ...Object.fromEntries(["sh", "shell", "zsh", "console"].map((name) => [name, "bash"])),
  ...Object.fromEntries(["html", "svg", "vue"].map((name) => [name, "xml"])),
  ...Object.fromEntries(["c", "h", "cc", "hpp", "c++"].map((name) => [name, "cpp"])),
  py: "python",
  yml: "yaml",
  jsonc: "json",
  scss: "css",
  golang: "go",
  rs: "rust",
  cs: "csharp",
  docker: "dockerfile",
  rb: "ruby",
};

/** What the many names of the library are for the eye. */
const TONES: [RegExp, string][] = [
  [/comment|quote|doctag/, "note"],
  [/string|regexp|symbol|link/, "text"],
  [/number|literal|variable\.constant/, "number"],
  [/keyword|operator|meta|tag|selector/, "word"],
  [/title|function|built_in|section|name/, "name"],
  [/attr|property|type|class|variable|params/, "kind"],
];

/** Very long lines and texts stay plain: the library would work on them for seconds. */
const LONGEST_LINE = 2000;
const LONGEST = 60_000;

export type ColorSpan = { text: string; tone?: string };
type Colors = (text: string) => ColorSpan[][];
const ready = new Map<string, Colors>();

async function load(language: string): Promise<Colors | undefined> {
  const get = LANGUAGES[language];
  if (!get) return undefined;
  const [{ createLowlight }, grammar] = await Promise.all([import("./lowlight"), get()]);
  const { highlight } = createLowlight({ [language]: grammar.default });
  type Node = ReturnType<typeof highlight>["children"][number];
  return (text) => {
    const lines: ColorSpan[][] = [[]];
    const walk = (nodes: Node[], tone?: string) => {
      for (const node of nodes) {
        if (node.type === "text") {
          for (const [index, piece] of node.value.split("\n").entries()) {
            if (index) lines.push([]);
            if (piece) lines.at(-1)?.push({ text: piece, ...(tone && { tone }) });
          }
        } else if (node.type === "element") {
          const name = [node.properties.className].flat().join(" ");
          walk(node.children, TONES.find(([test]) => test.test(name))?.[1] ?? tone);
        }
      }
    };
    walk(highlight(language, text).children);
    return lines;
  };
}

/** The coloured lines of a text, or nothing as long as it is to be shown plain. */
export function useColors(language: string | undefined, text: string): ColorSpan[][] | undefined {
  const name = language?.toLowerCase() ?? "";
  const known = Object.hasOwn(NAMES, name)
    ? NAMES[name]
    : Object.hasOwn(LANGUAGES, name)
      ? name
      : undefined;
  const [, setLoaded] = useState(known !== undefined && ready.has(known));
  useEffect(() => {
    if (!known || ready.has(known)) return;
    let here = true;
    load(known)
      .then((colors) => {
        if (colors) ready.set(known, colors);
        if (here) setLoaded(true);
      })
      // Without its colours a text can still be read.
      .catch(() => {});
    return () => {
      here = false;
    };
  }, [known]);
  const colors = known && ready.get(known);
  if (
    !colors ||
    text.length > LONGEST ||
    text.split("\n").some((line) => line.length > LONGEST_LINE)
  )
    return undefined;
  return colors(text);
}
