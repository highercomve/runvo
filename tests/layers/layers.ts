import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Package } from "../../plan/interfaces/layers";

const CLIENT = [
  "core",
  "api",
  "client",
  "screens",
  "apps/cli",
  "apps/web",
  "apps/desktop",
  "apps/mobile",
];

const SERVER = [
  "protocol",
  "ports",
  "services",
  "db",
  "backend",
  "connectors",
  "agents",
  "runner",
  "installation",
];

const RELEASE_FILES = [
  "apps/cli/cli.ts",
  "apps/cli/cli.test.ts",
  "apps/cli/mcp.ts",
  "apps/cli/mcp.test.ts",
  "apps/desktop/runvo.ts",
  "apps/desktop/index.test.ts",
  "protocol/build.ts",
  "protocol/build.test.ts",
];

const folderOf = (name: string) => (name.startsWith("apps/") ? name : `packages/${name}`);

/**
 * Compares the list of layers with the real folders and imports. An empty answer means that all is
 * well.
 */
export function problems(root: string, list: Record<string, Package>): string[] {
  const wrong: string[] = [];
  const visit = (name: string, path: string[]): string[] => {
    if (path.includes(name)) wrong.push(`loop: ${[...path, name].join(" > ")}`);
    else if (!list[name]) wrong.push(`${path.at(-1)} may use ${name}, which isn't in the list`);
    else return [name, ...list[name].may.flatMap((next) => visit(next, [...path, name]))];
    return [];
  };
  for (const name of Object.keys(list)) {
    const reached = visit(name, []);
    if (CLIENT.includes(name))
      for (const other of reached)
        if (SERVER.includes(other)) wrong.push(`${name} reaches ${other}`);
  }
  for (const top of ["packages", "apps"])
    for (const name of readdirSync(join(root, top))) {
      const key = top === "apps" ? `apps/${name}` : name;
      if (!list[key]) wrong.push(`${top}/${name} is in no layer`);
    }
  for (const [name, entry] of Object.entries(list)) {
    const folder = join(root, folderOf(name), "src");
    if (!existsSync(folder)) continue;
    const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((file) =>
      /\.tsx?$/.test(file),
    );
    const about = join(root, folderOf(name), "package.json");
    const named: Record<string, string> | undefined = existsSync(about)
      ? (JSON.parse(readFileSync(about, "utf8")).dependencies ?? {})
      : undefined;
    let all = "";
    for (const file of files) {
      const text = readFileSync(join(folder, file), "utf8");
      const isTest = /\.test\.tsx?$/.test(file);
      if (!isTest) all += text;
      for (const match of text.matchAll(
        /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*["']([^"']+)["']/g,
      )) {
        const from = match[1] ?? "";
        const depth = file.split("/").length - 1;
        // Runvo's version is written only there.
        const readsRelease =
          RELEASE_FILES.includes(`${name}/${file}`) &&
          join(folder, dirname(file), from) === join(root, "package.json");
        if (
          from.startsWith(".") &&
          !readsRelease &&
          (from.match(/\.\.(\/|$)/g)?.length ?? 0) > depth
        )
          wrong.push(`${name}/${file} leaves its package with ${from}`);
        if (!from.startsWith("@runvo/")) continue;
        // Without its name there, the package is missing in the finished images, although
        // everything works here.
        const needed = from.split("/", 2).join("/");
        if (!isTest && named && !named[needed] && needed !== `@runvo/${name}`)
          wrong.push(`${name}/${file} uses ${needed}, which its package.json doesn't name`);
        const target = from.slice(7).split("/")[0]?.replace(/^app-/, "apps/") ?? "";
        if (target === "fakes" ? !isTest : target !== name && !entry.may.includes(target))
          wrong.push(`${name}/${file} imports ${from}`);
      }
    }
    for (const [module] of entry.modules)
      if (!new RegExp(`export (interface|type) ${module}\\b`).test(all))
        wrong.push(`${name} has no interface ${module}`);
  }
  return wrong;
}
