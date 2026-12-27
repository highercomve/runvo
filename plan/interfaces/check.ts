// Checks the layers: bun check.ts [folder of typescript]. In the app the same test reads the real packages and fails the build.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { PACKAGES, PORTABLE } from "./layers";
const wrong: string[] = [], here = import.meta.dir;
// 1. "may" has no loop.
const visit = (p: string, path: string[]): void => {
  if (path.includes(p)) wrong.push(`loop: ${[...path, p].join(" > ")}`);
  else if (!PACKAGES[p]) wrong.push(`${path.at(-1)} may use ${p}, which doesn't exist`);
  else for (const q of PACKAGES[p]!.may) visit(q, [...path, p]);
};
Object.keys(PACKAGES).forEach(p => visit(p, []));
if (wrong.length) { console.log(wrong.join("\n")); process.exit(1); }
// 2. No client side package reaches the server side, not even through others.
const reach = (p: string): string[] => [p, ...(PACKAGES[p]?.may ?? []).flatMap(reach)];
for (const p of [...PORTABLE, "apps/cli", "apps/web", "apps/desktop", "apps/mobile"]) for (const q of reach(p)) if (["protocol", "ports", "services", "db", "backend", "connectors", "agents", "runner"].includes(q)) wrong.push(`${p} reaches ${q}`);
// 3. Every module has an interface in its package's file, and every file imports only what it may.
for (const [name, p] of Object.entries(PACKAGES)) {
  const file = `${here}/${name}.ts`; if (!existsSync(file)) { if (p.modules.length) wrong.push(`${name}: modules but no file`); continue; }
  const text = readFileSync(file, "utf8");
  for (const [m] of p.modules) if (!new RegExp(`export (interface|type) ${m}\\b`).test(text)) wrong.push(`${name}: no interface ${m}`);
  for (const [, from] of text.matchAll(/(?:from|import\()\s*"([^"]+)"/g)) if (!p.may.includes(from!.replace("./", ""))) wrong.push(`${name} imports ${from}`);
  for (const part of (p.implements ?? "").split(", ").filter(Boolean)) if (!p.may.some(q => existsSync(`${here}/${q}.ts`) && new RegExp(`export (interface|type) ${part}\\b`).test(readFileSync(`${here}/${q}.ts`, "utf8")))) wrong.push(`${name} implements ${part}, which none of its packages has`);
}
for (const f of readdirSync(here)) if (f.endsWith(".ts") && !["layers.ts", "check.ts", "page.ts"].includes(f) && !PACKAGES[f.slice(0, -3)]) wrong.push(`${f} is in no layer`);
// 4. The types fit together. No browser, Bun or Node types are given, so nothing can depend on them.
const tsc = process.argv[2];
if (tsc) { const r = Bun.spawnSync(["bun", `${tsc}/bin/tsc`, "-p", here]); if (r.exitCode) wrong.push(r.stdout.toString()); }
const count = Object.values(PACKAGES).reduce((n, p) => n + p.modules.length, 0);
console.log(wrong.length ? wrong.join("\n") : `${Object.keys(PACKAGES).length} packages, ${count} modules: imports and interfaces fit${tsc ? ", types checked" : " (types not checked: give the folder of typescript)"}`);
process.exit(wrong.length ? 1 : 0);
