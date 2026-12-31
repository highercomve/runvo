import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseAst } from "vite";

/** The words of an address or a file's name: "$projectId" and "ProjectId" are both "project" and "id". */
const words = (text: string) =>
  text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);

/** The lines for the pages that these files draw. A file that belongs to no single address, such as main.tsx, can change every page. */
export function fittingMap(map: string, files: string[]) {
  const entries = map
    .trim()
    .split(/\n\n/)
    .filter((entry) => entry.startsWith("`"));
  const related = files.map((file) => {
    const name = words((file.split("/").at(-1) ?? "").replace(/(?:Page|View|Screen)?\.[^.]+$/, ""));
    return entries.filter((entry) => {
      const route = entry.split("`")[1];
      if (route === "/") return name.join(" ") === "home";
      const address = words(route ?? "");
      return (
        name.length > 0 &&
        name.every((word) => address.includes(word) || address.includes(`${word}s`))
      );
    });
  });
  return (
    related.some((matches) => matches.length === 0) ? entries : [...new Set(related.flat())]
  ).join("\n\n");
}

function canChangePage(file: string) {
  if (!/\.[cm]?[jt]sx?$/.test(file)) return true;
  const read = (commit: string) =>
    spawnSync("git", ["show", `${commit}:${file}`], { encoding: "utf8" });
  const before = read("pr-base");
  const after = read("pr-head");
  if (before.status !== 0 || after.status !== 0) return true;
  // Compiler and bundler directives can have effects even when the code prints the same.
  if (
    [before.stdout, after.stdout].some((text) =>
      /\/\/[/#@]|\/\*[!#]|@(?:jsx|ts-|vite|__|license)|webpack|sourceMappingURL/.test(text),
    )
  )
    return true;
  const lang = file.endsWith(".tsx")
    ? "tsx"
    : file.endsWith(".jsx")
      ? "jsx"
      : file.endsWith(".ts")
        ? "ts"
        : "js";
  const syntax = (text: string) =>
    JSON.stringify(parseAst(text, { lang }), (key, value: unknown) =>
      key === "start" || key === "end" ? undefined : value,
    );
  try {
    return syntax(before.stdout) !== syntax(after.stdout);
  } catch {
    return true;
  }
}

// The pipeline gives the files that can change a page. Runs in Node, whose image has Git.
if (import.meta.main) {
  const [, , pages] = process.argv;
  const output = process.env.RUNVO_OUTPUT;
  if (!pages || !output) throw Error("Give the list of files, and RUNVO_OUTPUT.");
  const list = (text: string) => text.split("\0").filter(Boolean);
  const changed = spawnSync("git", ["diff", "--name-only", "-z", "pr-base", "pr-head"], {
    encoding: "utf8",
  });
  if (changed.status) throw Error("Could not read the pull request files.");
  const map = readFileSync(new URL("./map.md", import.meta.url), "utf8");
  const affecting = list(readFileSync(pages, "utf8")).filter(canChangePage);
  writeFileSync(
    output,
    JSON.stringify(
      affecting.length
        ? {
            required: true,
            files: list(changed.stdout).join("\n").slice(0, 16_000),
            map: fittingMap(map, affecting),
          }
        : { required: false },
    ),
  );
}
