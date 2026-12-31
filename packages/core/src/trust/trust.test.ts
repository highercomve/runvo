import { describe, expect, test } from "bun:test";
import type { Origin } from "../types";
import {
  isCommitSha,
  isValidGitRef,
  parseRepoUrl,
  parseSourceCheckResult,
  trustRules,
} from "./index";

const clean: Origin = { starter: "owner", code: { none: true }, text: [] };

describe("trustRules", () => {
  test("trusted when starter, code and text are all trusted", () => {
    for (const starter of ["owner", "trusted_author", "authenticated", "chat_rule"] as const) {
      expect(trustRules.of({ ...clean, starter })).toMatchObject({ trust: "trusted" });
    }
    expect(
      trustRules.of({
        starter: "owner",
        code: { repositoryListed: true, sameRepository: true, onBranch: true },
        text: [{ by: "trusted" }, { by: "trusted" }],
      }),
    ).toMatchObject({ trust: "trusted" });
  });

  test("untrusted when started by a stranger", () => {
    const result = trustRules.of({ ...clean, starter: "stranger" });
    expect(result.trust).toBe("untrusted");
    expect(result.because.toLowerCase()).toContain("stranger");
  });

  test("untrusted when repository is not listed", () => {
    const result = trustRules.of({
      ...clean,
      code: { repositoryListed: false, sameRepository: true, onBranch: true },
    });
    expect(result.trust).toBe("untrusted");
    expect(result.because.toLowerCase()).toContain("trusted list");
  });

  test("untrusted when code comes from another repository or fork", () => {
    const result = trustRules.of({
      ...clean,
      code: { repositoryListed: true, sameRepository: false, onBranch: true },
    });
    expect(result.trust).toBe("untrusted");
    expect(result.because.toLowerCase()).toContain("fork");
  });

  test("untrusted when commit is not on any branch", () => {
    const result = trustRules.of({
      ...clean,
      code: { repositoryListed: true, sameRepository: true, onBranch: false },
    });
    expect(result.trust).toBe("untrusted");
    expect(result.because.toLowerCase()).toContain("branch");
  });

  test("untrusted when any text is from a stranger or unknown", () => {
    const stranger = trustRules.of({ ...clean, text: [{ by: "trusted" }, { by: "stranger" }] });
    expect(stranger.trust).toBe("untrusted");
    expect(stranger.because.toLowerCase()).toContain("stranger");

    const unknown = trustRules.of({ ...clean, text: [{ by: "trusted" }, { by: "unknown" }] });
    expect(unknown.trust).toBe("untrusted");
    expect(unknown.because.toLowerCase()).toContain("verified");
  });

  test("lowest wins across starter, code and text", () => {
    expect(
      trustRules.of({
        starter: "stranger",
        code: { repositoryListed: true, sameRepository: true, onBranch: true },
        text: [{ by: "trusted" }],
      }).trust,
    ).toBe("untrusted");
    expect(
      trustRules.of({
        starter: "owner",
        code: { repositoryListed: true, sameRepository: true, onBranch: false },
        text: [{ by: "trusted" }],
      }).trust,
    ).toBe("untrusted");
    expect(
      trustRules.of({
        starter: "owner",
        code: { repositoryListed: true, sameRepository: true, onBranch: true },
        text: [{ by: "unknown" }],
      }).trust,
    ).toBe("untrusted");
  });
});

describe("repo helpers", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  test("isValidGitRef accepts valid refs and rejects dangerous ones", () => {
    expect(isValidGitRef("main")).toBe(true);
    expect(isValidGitRef("refs/heads/main")).toBe(true);
    expect(isValidGitRef("refs/tags/v1.0")).toBe(true);
    expect(isValidGitRef(sha)).toBe(true);
    expect(isValidGitRef("")).toBe(false);
    expect(isValidGitRef("-bad")).toBe(false);
    expect(isValidGitRef("a..b")).toBe(false);
    expect(isValidGitRef("refs/heads/a.lock")).toBe(false);
    expect(isValidGitRef("main\nother")).toBe(false);
    expect(isValidGitRef("foo~1")).toBe(false);
  });

  test("parseRepoUrl and isCommitSha", () => {
    expect(parseRepoUrl("https://github.com/org/repo")).toEqual({
      ok: true,
      value: { url: "https://github.com/org/repo", host: "github.com" },
    });
    expect(parseRepoUrl("http://github.com/org/repo").ok).toBe(false);
    expect(parseRepoUrl("https://u:p@github.com/org/repo").ok).toBe(false);
    expect(isCommitSha(sha)).toBe(true);
    expect(isCommitSha("main")).toBe(false);
  });

  test("parseSourceCheckResult extracts the last valid JSON result", () => {
    expect(parseSourceCheckResult(["log", `{"commit":"${sha}","onBranch":true}`])).toEqual({
      commit: sha,
      onBranch: true,
    });
    expect(parseSourceCheckResult([`{"commit":"${sha}","onBranch":false}`])).toEqual({
      commit: sha,
      onBranch: false,
    });
    expect(parseSourceCheckResult(["noise", '{"commit":"nope","onBranch":true}'])).toBeUndefined();
  });
});
