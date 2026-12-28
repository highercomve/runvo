import { ok, type ProjectId, type Result, refuse } from "../types";
import { type ToolLoginRef, type ToolName, type ToolReference, toolName } from "../types/tools";

export const GH = {
  signInHosts: ["github.com", "api.github.com"],
  hosts: [
    "github.com",
    "api.github.com",
    "uploads.github.com",
    "gist.github.com",
    "codeload.github.com",
    "raw.githubusercontent.com",
    "media.githubusercontent.com",
    "avatars.githubusercontent.com",
    "user-images.githubusercontent.com",
    "github-cloud.s3.amazonaws.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "github-production-release-asset-2e65be.s3.amazonaws.com",
  ],
  revoke: ["https://github.com/settings/applications", "https://github.com/settings/tokens"],
};

export const TOOLS = {
  gh: { provider: "GitHub", host: "github.com", device: true },
  glab: { provider: "GitLab", host: "gitlab.com", device: false },
} as const satisfies Record<ToolName, { provider: string; host: string; device: boolean }>;

export const httpsHostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function gitLabHost(input: string): string | undefined {
  if (input !== input.trim()) return;
  const [name, port, ...extra] = input.toLowerCase().split(":");
  if (!name || !httpsHostname.test(name) || !name.includes(".") || extra.length) return;
  if (/\.(?:localhost|local|localdomain|internal|lan|home|test|invalid|onion|[0-9]+|0x[0-9a-f]+)$/.test(name) || name.endsWith(".home.arpa")) return;
  if (port !== undefined && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)) return;
  return port && port !== "443" ? `${name}:${port}` : name;
}

export const GITLAB_TOKEN_ONLY = "Paste a token to sign in to GitLab.";
export const GITLAB_RUNNER_UPDATE = "Update the Runvo runner to use the GitLab CLI.";
export const toolImageUnavailable = (tool: ToolName) => `The ${TOOLS[tool].provider} CLI image is unavailable.`;

type Choice = ToolLoginRef & { projects: ProjectId[]; defaults: ProjectId[] };

export function resolveTools(refs: ToolReference[], project: ProjectId, choices: Choice[], step: string): Result<ToolLoginRef[]> {
  const found: ToolLoginRef[] = [];
  for (const ref of refs) {
    const { use, login } = typeof ref === "string" ? { use: ref, login: undefined } : ref;
    const at = { step, field: "tools" };
    const tool = toolName.safeParse(use).data;
    if (!tool) return refuse("invalid", `There is no tool named "${use}".`, at);
    if (found.some((row) => row.tool === tool)) return refuse("invalid", `Name ${tool} only once in this step.`, at);
    const row = choices.find((row) => row.tool === tool && (login ? row.name === login : row.defaults.includes(project)));
    if (!row) return refuse("invalid", login ? `There is no ${tool} login named "${login}".` : `Choose a default ${tool} login for this project on the Tools page.`, at);
    if (!row.projects.includes(project)) return refuse("not_allowed", `This project may not use the ${tool} login "${row.name}".`, at);
    found.push({ tool, id: row.id, name: row.name, ...(row.host && { host: row.host }), account: row.account, accountId: row.accountId });
  }
  return ok(found);
}

export function toolHosts(tools: { tool: ToolName; host?: string }[], signIn = false): string[] {
  return tools.flatMap(({ tool, host }) => (tool === "gh" ? (signIn ? GH.signInHosts : GH.hosts) : [host ?? TOOLS.glab.host]));
}

export function readToolAccount(out: string, err: string, success: boolean, tool: ToolName = "gh"): { account: string; accountId: string } | "signed_out" | "retry" {
  const [, accountId, account] = /^(\d+)\t([a-zA-Z0-9_.-]+)$/.exec(out.trim()) ?? [];
  if (success && accountId && account) return { accountId, account };
  if (!success && (/HTTP 401\b/i.test(err) || (tool === "glab" && /^HTTP 403\s*$/m.test(err)) || (tool === "gh" && /^To get started with GitHub CLI, please run: +gh auth login/m.test(err))))
    return "signed_out";
  return "retry";
}

const githubPrefixes = ["gho_", "ghp_", "ghu_", "ghs_", "ghr_", "github_pat_"];
const gitlabPrefixes = ["glpat-", "gloas-", "gldt-", "glrt-", "glrtr-", "glcbt-", "gljsrt-", "glptt-", "glft-", "glimt-", "glagent-", "glwt-", "glsoat-", "glffct-", "glhcat-", "_gitlab_session="];
const prefixes = [...githubPrefixes, ...gitlabPrefixes];
const githubBody = "[a-zA-Z0-9_]";
const gitlabBody = "[a-zA-Z0-9_.-]";
const bodyStart = [new RegExp(`^${githubBody}+`), new RegExp(`^${gitlabBody}+`)];
const tokenPattern = (length: string) => new RegExp(`((?:${githubPrefixes.join("|")})${githubBody}${length})|(?:${gitlabPrefixes.join("|")})${gitlabBody}${length}`, "g");
const tokenShape = tokenPattern("+");

export function maskToolTokens(text: string): string {
  return text.replace(tokenShape, (token) => "*".repeat(token.length));
}

/** Keep a partial prefix and mask the entire body, even across chunks. */
export function toolTokenStream() {
  const tokens = tokenPattern("*");
  let pieces: { text: string; from: number }[] = [];
  let ranges: { from: number; to: number }[] = [];
  let taken = 0;
  let covered = 0;
  let offset = 0;
  let through = 0;
  let tail = "";
  let inBody: RegExp | undefined;
  return {
    add(text: string, lineEnd?: boolean) {
      pieces.push({ text, from: offset });
      if (lineEnd) text += "\n";
      const continuation = inBody?.exec(text)?.[0].length ?? 0;
      if (continuation) ranges.push({ from: offset, to: offset + continuation });
      if (inBody && continuation === text.length) {
        offset += text.length;
        through = offset;
        return;
      }
      const combined = tail + text.slice(continuation);
      const start = offset + continuation - tail.length;
      tokens.lastIndex = 0;
      let end = 0;
      inBody = undefined;
      for (let match = tokens.exec(combined); match; match = tokens.exec(combined)) {
        end = match.index + match[0].length;
        if (end === combined.length) inBody = bodyStart[match[1] ? 0 : 1];
        ranges.push({ from: Math.max(through, start + match.index), to: start + end });
      }
      tail = "";
      for (const prefix of prefixes) {
        for (let size = Math.min(prefix.length - 1, combined.length - end); size > tail.length; size--) {
          const suffix = combined.slice(-size);
          if (prefix.startsWith(suffix)) tail = suffix;
        }
      }
      offset += text.length;
      through = Math.max(through, offset - tail.length);
    },
    take() {
      const piece = pieces[taken];
      if (!piece) return undefined;
      const to = piece.from + piece.text.length;
      if (to > through) return undefined;
      if (++taken > 1000 && taken * 2 >= pieces.length) {
        pieces = pieces.slice(taken);
        taken = 0;
      }
      let text = "";
      let at = piece.from;
      for (let i = covered; i < ranges.length; i++) {
        const range = ranges[i];
        if (!range || range.from >= to) break;
        const begin = Math.max(range.from, at);
        if (range.to > begin) {
          text += piece.text.slice(at - piece.from, begin - piece.from) + "*".repeat(Math.min(range.to, to) - begin);
          at = Math.min(range.to, to);
        }
        if (range.to <= to) covered++;
      }
      if (covered > 1000 && covered * 2 >= ranges.length) {
        ranges = ranges.slice(covered);
        covered = 0;
      }
      return text + piece.text.slice(at - piece.from);
    },
    hide() {
      if (through < offset) ranges.push({ from: through, to: offset });
      through = offset;
    },
    end() {
      through = offset;
    },
  };
}
