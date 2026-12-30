import type { Origin, Trust, TrustRules } from "../types";

const TRUSTED_STARTERS: readonly Origin["starter"][] = [
  "owner",
  "trusted_author",
  "authenticated",
  "chat_rule",
];

function checkStarter(starter: Origin["starter"]): string | undefined {
  if (TRUSTED_STARTERS.includes(starter)) return undefined;
  if (starter === "stranger") return "A stranger started this run.";
  return "Who started this run can't be verified.";
}

function checkCode(code: Origin["code"]): string | undefined {
  if ("none" in code && code.none) return undefined;
  if ("none" in code) return "The code origin can't be verified.";
  if (code.repositoryListed !== true) return "The repository isn't on the project's trusted list.";
  if (code.sameRepository !== true) return "The code comes from another repository or a fork.";
  if (code.onBranch !== true) return "The commit isn't on any branch of the repository.";
  return undefined;
}

function checkText(text: Origin["text"]): string | undefined {
  if (!Array.isArray(text)) return "The text origin can't be verified.";
  for (const item of text) {
    if (item?.by === "stranger") return "The text includes content from a stranger.";
    if (item?.by !== "trusted") return "The author of the text can't be verified.";
  }
  return undefined;
}

function decide(origin: Origin): { trust: Trust; because: string } {
  const starterProblem = checkStarter(origin.starter);
  if (starterProblem) return { trust: "untrusted", because: starterProblem };
  const codeProblem = checkCode(origin.code);
  if (codeProblem) return { trust: "untrusted", because: codeProblem };
  const textProblem = checkText(origin.text);
  if (textProblem) return { trust: "untrusted", because: textProblem };
  return { trust: "trusted", because: "Trusted starter, code and text." };
}

export const trustRules: TrustRules = { of: decide };
export {
  isCommitSha,
  isValidGitRef,
  parseRepoUrl,
  parseSourceCheckResult,
  type RepoUrl,
  type SourceCheckResult,
} from "./repo";
