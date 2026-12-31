import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGES, type Package } from "../../plan/interfaces/layers";
import { problems } from "./layers";

const entry = (may: string[], modules: Package["modules"] = []): Package => ({
  layer: "",
  may,
  runs: "",
  about: "",
  modules,
});

const made: string[] = [];
afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true });
});

/** A small repository with one file for each package. */
function small(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "runvo-layers-"));
  made.push(root);
  mkdirSync(join(root, "apps"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, "packages", name, "src"), { recursive: true });
    writeFileSync(join(root, "packages", name, "src/index.ts"), text);
  }
  return root;
}

test(
  "the real packages keep to the layers",
  () => expect(problems(join(import.meta.dir, "../.."), PACKAGES)).toEqual([]),
  60_000,
);

test("an import that isn't allowed is found", () => {
  const root = small({
    core: 'import "@runvo/db";',
    db: 'export { x } from "@runvo/core";',
    client: 'const a = await import("@runvo/fakes");',
  });
  expect(problems(root, { core: entry([]), db: entry(["core"]), client: entry(["core"]) })).toEqual(
    ["core/index.ts imports @runvo/db", "client/index.ts imports @runvo/fakes"],
  );
});

test("a way around through folders is found", () => {
  expect(
    problems(small({ core: 'import "../../db/src";', db: "" }), { core: entry([]), db: entry([]) }),
  ).toEqual(["core/index.ts leaves its package with ../../db/src"]);
});

test("a client that reaches the server side, a loop, an unknown package and a missing interface are found", () => {
  expect(
    problems(small({ core: "" }), { core: entry([]), client: entry(["db"]), db: entry([]) }),
  ).toEqual(["client reaches db"]);
  expect(problems(small({ core: "" }), { core: entry(["api"]), api: entry(["core"]) })).toContain(
    "loop: core > api > core",
  );
  expect(
    problems(small({ core: "", more: "" }), { core: entry([], [["Rules", "M1a", ""]]) }),
  ).toEqual(["packages/more is in no layer", "core has no interface Rules"]);
});

test("a package that is used without being named as a dependency is found", () => {
  const root = small({ core: "", db: 'import "@runvo/core";' });
  writeFileSync(
    join(root, "packages/db/package.json"),
    JSON.stringify({ dependencies: { "@runvo/api": "workspace:*" } }),
  );
  expect(problems(root, { core: entry([]), db: entry(["core"]) })).toEqual([
    "db/index.ts uses @runvo/core, which its package.json doesn't name",
  ]);
});

test("portable packages and browser code cannot import the release manifest", () => {
  const root = small({ core: 'import "../../package.json";' });
  mkdirSync(join(root, "apps/web/src"), { recursive: true });
  writeFileSync(join(root, "apps/web/src/index.ts"), 'import "../../../package.json";');
  expect(problems(root, { core: entry([]), "apps/web": entry([]) })).toEqual([
    "core/index.ts leaves its package with ../../package.json",
    "apps/web/index.ts leaves its package with ../../../package.json",
  ]);
});
