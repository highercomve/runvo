import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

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
      const address = words(entry.split("`")[1] ?? "");
      return name.length > 0 && name.every((word) => address.includes(word) || address.includes(`${word}s`));
    });
  });
  return (related.some((matches) => matches.length === 0) ? entries : [...new Set(related.flat())]).join("\n\n");
}

// The pipeline gives the files that can change a page. Runs in Node, whose image has Git.
if (import.meta.main) {
  const [, , pages] = process.argv;
  const output = process.env.RUNVO_OUTPUT;
  if (!pages || !output) throw Error("Give the list of files, and RUNVO_OUTPUT.");
  const list = (text: string) => text.split("\0").filter(Boolean);
  const changed = spawnSync("git", ["diff", "--name-only", "-z", "pr-base", "pr-head"], { encoding: "utf8" });
  if (changed.status) throw Error("Could not read the pull request files.");
  const map = readFileSync(new URL("./map.md", import.meta.url), "utf8");
  writeFileSync(output, JSON.stringify({ files: list(changed.stdout).join("\n").slice(0, 16_000), map: fittingMap(map, list(readFileSync(pages, "utf8"))) }));
}
