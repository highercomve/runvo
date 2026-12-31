import { ok, type ProjectId, type Result, refuse } from "../types";
import {
  builtInTool,
  type SavedTool,
  type ToolLoginRef,
  type ToolName,
  type ToolReference,
  type ToolSelection,
} from "../types/tools";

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
} as const satisfies Record<"gh" | "glab", { provider: string; host: string; device: boolean }>;

export { gitLabHost, httpsHostname } from "../types/hosts";

export const GITLAB_TOKEN_ONLY = "Paste a token to sign in to GitLab.";
export const GITLAB_RUNNER_UPDATE = "Update the Runvo runner to use the GitLab CLI.";

export const isBuiltInTool = (tool: ToolName): tool is keyof typeof TOOLS =>
  builtInTool.safeParse(tool).success;

export const toolLabel = (tool: ToolName) => (isBuiltInTool(tool) ? TOOLS[tool].provider : tool);

export const toolImageUnavailable = (tool: ToolName) =>
  `The ${toolLabel(tool)} CLI image is unavailable.`;

type Choice = ToolLoginRef & { projects: ProjectId[]; defaults: ProjectId[] };

export function resolveTools(
  refs: ToolReference[],
  project: ProjectId,
  choices: Choice[],
  step: string,
  definitions: SavedTool[] = [],
): Result<ToolSelection[]> {
  const found: ToolSelection[] = [];
  for (const ref of refs) {
    const { use, login } = typeof ref === "string" ? { use: ref, login: undefined } : ref;
    const at = { step, field: "tools" };
    const tool = use;
    const definition = definitions.find(({ id }) => id === tool);
    if (!isBuiltInTool(tool) && !definition)
      return refuse("invalid", `There is no tool named "${use}".`, at);
    if (found.some((row) => row.tool === tool))
      return refuse("invalid", `Name ${tool} only once in this step.`, at);
    if (definition && !definition.enabled)
      return refuse("invalid", `The tool "${tool}" is switched off.`, at);
    if (definition && !definition.login) {
      if (login) return refuse("invalid", `The tool "${tool}" does not use a login.`, at);
      found.push({ tool, name: "", definition });
      continue;
    }
    const row = choices.find(
      (row) => row.tool === tool && (login ? row.name === login : row.defaults.includes(project)),
    );
    if (!row)
      return refuse(
        "invalid",
        login
          ? `There is no ${tool} login named "${login}".`
          : `Choose a default ${tool} login for this project on the Tools page.`,
        at,
      );
    if (!row.projects.includes(project))
      return refuse("not_allowed", `This project may not use the ${tool} login "${row.name}".`, at);
    found.push({
      tool,
      ...(definition && { definition }),
      id: row.id,
      name: row.name,
      ...(row.host && { host: row.host }),
      account: row.account,
      accountId: row.accountId,
    });
  }
  const conflict = toolLoginConflict(found);
  return conflict ? refuse("invalid", conflict, { step, field: "tools" }) : ok(found);
}

export function toolLoginConflict(
  tools: { tool: ToolName; definition?: SavedTool }[],
): string | undefined {
  for (const builtin of builtInTool.options) {
    if (!tools.some(({ tool }) => tool === builtin)) continue;
    const folder = ".config/" + builtin;
    const other = tools.find(({ definition }) => {
      const location = definition?.login?.location;
      return (
        location &&
        "home" in location &&
        (location.home === folder || location.home.startsWith(folder + "/"))
      );
    });
    if (other)
      return (
        "Use " +
        other.tool +
        " and " +
        builtin +
        " in separate steps because their login settings overlap."
      );
  }
}

export function toolHosts(
  tools: { tool: ToolName; host?: string; definition?: SavedTool }[],
  signIn = false,
): string[] {
  return tools.flatMap(({ tool, host, definition }) =>
    definition
      ? signIn
        ? (definition.login?.hosts ?? [])
        : definition.hosts
      : tool === "gh"
        ? signIn
          ? GH.signInHosts
          : GH.hosts
        : tool === "glab"
          ? [host ?? TOOLS.glab.host]
          : [],
  );
}

export function readToolAccount(
  out: string,
  err: string,
  success: boolean,
  tool: ToolName = "gh",
): { account: string; accountId: string } | "signed_out" | "retry" {
  if (!isBuiltInTool(tool)) {
    const account = out.trim();
    return success && /^[A-Za-z0-9][A-Za-z0-9_.@ +:-]{0,127}$/.test(account)
      ? { account, accountId: account }
      : "retry";
  }
  const [, accountId, account] = /^(\d+)\t([a-zA-Z0-9_.-]+)$/.exec(out.trim()) ?? [];
  if (success && accountId && account) return { accountId, account };
  if (
    !success &&
    (/HTTP 401\b/i.test(err) ||
      (tool === "glab" && /^HTTP 403\s*$/m.test(err)) ||
      (tool === "gh" && /^To get started with GitHub CLI, please run: +gh auth login/m.test(err)))
  )
    return "signed_out";
  return "retry";
}

const githubPrefixes = ["gho_", "ghp_", "ghu_", "ghs_", "ghr_", "github_pat_"];

const gitlabPrefixes = [
  "glpat-",
  "gloas-",
  "gldt-",
  "glrt-",
  "glrtr-",
  "glcbt-",
  "gljsrt-",
  "glptt-",
  "glft-",
  "glimt-",
  "glagent-",
  "glwt-",
  "glsoat-",
  "glffct-",
  "glhcat-",
  "_gitlab_session=",
];

const prefixes = [...githubPrefixes, ...gitlabPrefixes];
const githubBody = "[a-zA-Z0-9_]";
const gitlabBody = "[a-zA-Z0-9_.-]";
const bodyStart = [new RegExp(`^${githubBody}+`), new RegExp(`^${gitlabBody}+`)];

const tokenPattern = (length: string) =>
  new RegExp(
    `((?:${githubPrefixes.join("|")})${githubBody}${length})|(?:${gitlabPrefixes.join("|")})${gitlabBody}${length}`,
    "g",
  );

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
        for (
          let size = Math.min(prefix.length - 1, combined.length - end);
          size > tail.length;
          size--
        ) {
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
          text +=
            piece.text.slice(at - piece.from, begin - piece.from) +
            "*".repeat(Math.min(range.to, to) - begin);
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
