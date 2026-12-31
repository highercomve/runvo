import { expect, test } from "bun:test";
import { versionText } from "@runvo/core";
import { type About, aboutText, differingParts } from "./about";

const commit = "abcdef0123".padEnd(40, "0");
const build = { version: "0.1.0", commit, date: "2027-01-04T23:30:00-03:00", after: 12 };

const about: About = {
  updatedAt: Date.UTC(2027, 0, 6),
  parts: {
    server: { ...build, updatedAt: Date.UTC(2027, 0, 6) },
    runner: build,
    proxy: { ...build, updatedAt: Date.UTC(2027, 0, 7) },
  },
  schema: 38,
  agents: [{ name: "Codex", version: { version: "0.180.0" } }],
  tools: [{ name: "gh", version: { unknown: "Docker didn't answer" } }],
  added: [
    {
      name: "acme-tool",
      image: "registry.acme.example/tools/acme:1",
      version: { unknown: "this image has no verified version" },
    },
  ],
  underneath: [{ name: "Bun", version: { version: "1.5.0" } }],
};

const withParts = (parts: Partial<About["parts"]>) => ({
  ...about,
  parts: { ...about.parts, ...parts },
});

test("only the tagged commit is called by the bare version", () => {
  expect(versionText({ ...build, after: 0 })).toBe("0.1.0");
  expect(versionText({ ...build, after: 1 })).toBe("0.1.0, 1 commit later");
  expect(versionText(build)).toBe("0.1.0, 12 commits later");
  expect(versionText({ version: "0.1.0", commit })).toBe("0.1.0, commit abcdef0");
  expect(versionText({ version: "0.1.0" })).toBe("0.1.0, commit unknown");
});

test("the part that runs another version than the rest is named", () => {
  const old = { ...build, version: "0.0.9" };
  const other = { ...build, commit: "b".repeat(40) };
  const gone = { unknown: "the proxy didn't answer" };
  expect(differingParts(about)).toEqual([]);
  expect(differingParts(withParts({ proxy: old }))).toEqual(["proxy"]);
  expect(differingParts(withParts({ server: { ...build, modified: true } }))).toEqual(["server"]);
  expect(differingParts(withParts({ runner: other, proxy: gone })).sort()).toEqual([
    "runner",
    "server",
  ]);
  expect(differingParts(withParts({ runner: other, proxy: old })).sort()).toEqual([
    "proxy",
    "runner",
    "server",
  ]);
  expect(differingParts(withParts({ runner: gone, proxy: gone }))).toEqual([]);
});

test("the text for a bug report has all versions, and nothing about the owner", () => {
  const seen = withParts({ runner: { version: "0.1.0", commit, modified: true } });
  expect(aboutText(seen, { shareable: true, desktop: "0.1.0" })).toEqual([
    "Runvo: 0.1.0, 12 commits later, commit abcdef0, from 2027-01-05, updated 2027-01-06",
    "server: 0.1.0, 12 commits later, commit abcdef0, from 2027-01-05, updated 2027-01-06",
    "runner: 0.1.0, commit abcdef0, commit date unknown: the build didn't record a commit date, modified, runs another version than the rest, updated unknown: it wasn't noted yet",
    "proxy: 0.1.0, 12 commits later, commit abcdef0, from 2027-01-05, updated 2027-01-07",
    "Desktop app: 0.1.0",
    "Database schema: 38",
    "Codex: 0.180.0",
    "gh: unknown: Docker didn't answer",
    "Added tools: 1",
    "Bun: 1.5.0",
  ]);
  expect(aboutText(about)).toContain(
    "acme-tool: unknown: this image has no verified version (image registry.acme.example/tools/acme:1)",
  );
});
