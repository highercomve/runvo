import { ok, type Result, refuse } from "../types";

export type RepoUrl = { url: string; host: string };
export type SourceCheckResult = { commit: string; onBranch: boolean };

const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export function isCommitSha(value: string): boolean {
  return COMMIT_RE.test(value);
}

function hasSpaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return true;
  }
  return false;
}

/** Validates a Git ref name (branch, tag, full `refs/...`, or exact commit SHA). */
export function isValidGitRef(ref: string): boolean {
  if (!ref || ref.length > 255 || hasSpaceOrControl(ref)) return false;
  if (isCommitSha(ref)) return true;
  if (ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith("."))
    return false;
  if (ref.includes("..") || ref.includes("@{") || ref.includes("//") || ref.includes("\\"))
    return false;
  if (/[~^:?*[]/.test(ref)) return false;
  const parts = ref.split("/");
  return parts.every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * Validates a public HTTPS repository URL with no credentials, query or fragment. Pure string
 * parsing so it stays portable.
 */
export function parseRepoUrl(raw: string): Result<RepoUrl> {
  if (!raw || hasSpaceOrControl(raw)) return refuse("invalid", "The repository URL is invalid.");
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd === -1) return refuse("invalid", "The repository URL is invalid.");
  const scheme = raw.slice(0, schemeEnd).toLowerCase();
  if (scheme !== "https") return refuse("invalid", "Only public HTTPS repositories are supported.");
  const rest = raw.slice(schemeEnd + 3);
  if (rest.includes("?") || rest.includes("#"))
    return refuse("invalid", "The repository URL must not include a query or fragment.");
  const slash = rest.indexOf("/");
  if (slash === -1) return refuse("invalid", "The repository URL has no repository path.");
  const authority = rest.slice(0, slash);
  const path = rest.slice(slash);
  if (authority.includes("@"))
    return refuse("invalid", "Repository URLs must not contain credentials.");
  if (!authority) return refuse("invalid", "The repository URL has no host.");
  if (!path || path === "/") return refuse("invalid", "The repository URL has no repository path.");
  const host = authority.startsWith("[")
    ? authority.slice(0, authority.indexOf("]") + 1)
    : (authority.split(":")[0] ?? "");
  if (!host) return refuse("invalid", "The repository URL has no host.");
  return ok({ url: `https://${authority}${path}`, host });
}

/** Parses the JSON result line printed by `sourceCheckScript()`. */
export function parseSourceCheckResult(lines: string[]): SourceCheckResult | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i]?.trim();
    if (!text?.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "commit" in parsed &&
        typeof parsed.commit === "string" &&
        isCommitSha(parsed.commit) &&
        "onBranch" in parsed &&
        typeof parsed.onBranch === "boolean"
      ) {
        return { commit: parsed.commit, onBranch: parsed.onBranch };
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return undefined;
}
