import { expect, test } from "bun:test";
import { id } from "../types";
import { maskToolTokens, readGitHubAccount, resolveTools, toolTokenStream } from "./tools";

const project = id<"project">().parse("01900000-0000-7000-8000-000000000001");
const other = id<"project">().parse("01900000-0000-7000-8000-000000000002");
const work = { id: id<"login">().parse("01900000-0000-7000-8000-000000000003"), tool: "gh" as const, name: "work", projects: [project], defaults: [project] };

test("a project can use only its authorized named and default tool logins", () => {
  const expected = { ok: true, value: [{ id: work.id, tool: "gh", name: "work" }] };
  expect(resolveTools(["gh"], project, [work], "test")).toMatchObject(expected);
  expect(resolveTools([{ use: "gh", login: "work" }], project, [work], "test")).toMatchObject(expected);
  expect(resolveTools([{ use: "gh", login: "work" }], other, [work], "test")).toMatchObject({ ok: false, problems: [{ code: "not_allowed", at: { step: "test", field: "tools" } }] });
  for (const refs of [["unknown"], ["gh", "gh"], [{ use: "gh", login: "absent" }]])
    expect(resolveTools(refs, project, [work], "test")).toMatchObject({ ok: false, problems: [{ at: { step: "test", field: "tools" } }] });
  expect(resolveTools(["gh"], other, [work], "test").ok).toBe(false);
});

test("an authentication failure differs from an unavailable GitHub API", () => {
  expect(readGitHubAccount("42\tjane_acme\n", "", true)).toEqual({ account: "jane_acme", accountId: "42" });
  expect(readGitHubAccount("", "gh: Bad credentials (HTTP 401)", false)).toBe("signed_out");
  for (const status of [407, 408, 429, 502]) expect(readGitHubAccount("", `gh: HTTP ${status}`, false)).toBe("retry");
  expect(readGitHubAccount("", "To get started with GitHub CLI, please run:  gh auth login", false)).toBe("signed_out");
  expect(readGitHubAccount("unexpected output", "", true)).toBe("retry");
  expect(readGitHubAccount("", "remote error: TLS handshake timeout", false)).toBe("retry");
});

test("GitHub token shapes stay hidden across collected chunks", () => {
  for (const shape of ["gho_", "ghp_", "ghu_", "ghs_", "github_pat_"]) {
    const specimen = shape + "x".repeat(200);
    expect(maskToolTokens(`before ${specimen} after`)).toBe(`before ${"*".repeat(specimen.length)} after`);
    const stream = toolTokenStream();
    stream.add(`before ${specimen.slice(0, 3)}`);
    expect(stream.take()).toBeUndefined();
    stream.add(specimen.slice(3, 18));
    stream.add(`${specimen.slice(18)} after`);
    stream.end();
    expect([stream.take(), stream.take(), stream.take()]).toEqual(["before ***", "*".repeat(15), `${"*".repeat(specimen.length - 18)} after`]);
  }
});

test("masking a large output keeps real line breaks", () => {
  const repeat = 150_000;
  expect(maskToolTokens("gho_a\n".repeat(repeat))).toBe("*****\n".repeat(repeat));
  expect(maskToolTokens("github_pat_\r\nnext line")).toBe("github_pat_\r\nnext line");
  const stream = toolTokenStream();
  stream.add("gho_example", true);
  stream.add("next line");
  expect([stream.take(), stream.take()]).toEqual(["***********", "next line"]);
});
