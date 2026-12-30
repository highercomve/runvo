import { constants } from "node:fs";
import { chmod, open, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { id, isBuiltInTool, type SavedTool, TOOLS, type ToolName, toolLabel } from "@runvo/core";
import type { LaunchSpec } from "@runvo/protocol";
import { ghDataHome, ghExtensions } from "../files";
import { removeTree, statIfPresent, syncDirectory, syncTree } from "../files/tree";
import type { RunnerSettings } from "../interfaces";
import { directory } from "./agent-files";
import type { Mount } from "./containers";
import { Refused } from "./docker";

export const toolPath = (tool: ToolName) => `/opt/runvo/tools/${tool}`;
const config = (tool: ToolName) => `/opt/runvo/tool-logins/${tool}`;
const binary = (tool: ToolName) => `${toolPath(tool)}/${tool}`;
export type Tool = Pick<LaunchSpec["tools"][number], "tool" | "host" | "definition">;
type BuiltIn = { tool: keyof typeof TOOLS; host?: string };
const hostOf = ({ tool, host }: BuiltIn) => host ?? TOOLS[tool].host;
const builtIn = ({ tool, host }: Tool): BuiltIn[] => (isBuiltInTool(tool) ? [{ tool, host }] : []);
export const CUSTOM_TOOL_PROMPT = "The tool sign-in terminal is ready.";
export const TOKEN_PROMPT = "Paste your token, press Enter, then press Ctrl-D.";

const gitLabAccount = String.raw`
const { openSync, closeSync, fsyncSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [candidateHost, ...command] = process.argv.slice(1);
const result = Bun.spawnSync(command, {stderr: "ignore"});
const response = result.stdout.toString();
const status = /^HTTP\/\d+(?:\.\d+)? (\d{3})\b/.exec(response)?.[1];
if (status === "401" || status === "403") console.error("HTTP " + status);
if (status !== "200" || result.exitCode !== 0) process.exit(1);
try {
  const at = /\r?\n\r?\n/.exec(response);
  if (!at) process.exit(1);
  const {id, username} = JSON.parse(response.slice(at.index + at[0].length));
  if (!Number.isSafeInteger(id) || id < 0 || typeof username !== "string" || !/^[a-zA-Z0-9_.-]+$/.test(username)) process.exit(1);
  if (candidateHost) {
    const dir = process.env.GLAB_CONFIG_DIR;
    const path = join(dir, "config.yml");
    const settings = JSON.parse(readFileSync(path, "utf8"));
    settings.hosts[candidateHost].user = username;
    const fresh = join(dir, "config.checked");
    const fd = openSync(fresh, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(settings));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(fresh, path);
    const folder = openSync(dir, "r");
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  }
  console.log(id + "\t" + username);
  process.exit(0);
} catch {}
process.exit(1);
`;

const cli = {
  gh: {
    check: (host: string) => [
      binary("gh"),
      "api",
      "--hostname",
      host,
      "user",
      "--jq",
      "[(.id | tostring), .login] | @tsv",
    ],
    login: (host: string, method: "device" | "token") => [
      binary("gh"),
      "auth",
      "login",
      "--hostname",
      host,
      "--git-protocol",
      "https",
      "--skip-ssh-key",
      "--insecure-storage",
      method === "device" ? "--web" : "--with-token",
    ],
    env: (host: string) => ({
      GH_CONFIG_DIR: config("gh"),
      GH_BROWSER: "/bin/true",
      GH_PAGER: "cat",
      GH_EDITOR: "false",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
      GH_PROMPT_DISABLED: "1",
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
      GH_ENTERPRISE_TOKEN: "",
      GITHUB_ENTERPRISE_TOKEN: "",
      GH_HOST: host,
      XDG_DATA_HOME: ghDataHome,
    }),
    credentials: "hosts.yml",
  },
  glab: {
    // GITLAB_HOST preserves the port, which the api command rejects in --hostname.
    check: (host: string, candidate: boolean) => [
      "bun",
      "-e",
      gitLabAccount,
      "--",
      candidate ? host : "",
      binary("glab"),
      "api",
      "--include",
      "user",
    ],
    login: (host: string) => [
      binary("glab"),
      "auth",
      "login",
      "--hostname",
      host,
      "--api-host",
      host,
      "--api-protocol",
      "https",
      "--git-protocol",
      "https",
      "--stdin",
    ],
    env: (host: string) => ({
      GLAB_CONFIG_DIR: config("glab"),
      BROWSER: "/bin/false",
      GLAB_EDITOR: "/bin/false",
      GLAB_PAGER: "cat",
      GLAB_NO_PROMPT: "true",
      GLAB_CHECK_UPDATE: "false",
      GLAB_SHOW_WHATS_NEW: "false",
      GLAB_SEND_TELEMETRY: "false",
      GLAB_NO_MINDER_PROMPT: "true",
      GLAB_ENABLE_CI_AUTOLOGIN: "false",
      GLAB_DEBUG: "false",
      GLAB_DEBUG_HTTP: "false",
      DEBUG: "false",
      GITLAB_TOKEN: "",
      GITLAB_ACCESS_TOKEN: "",
      OAUTH_TOKEN: "",
      GITLAB_HOST: `https://${host}`,
      GITLAB_URI: "",
      GL_HOST: "",
      GITLAB_API_HOST: "",
      GITLAB_SUBFOLDER: "",
      GITLAB_REPO: "",
      GIT_TERMINAL_PROMPT: "0",
    }),
    credentials: "config.yml",
  },
};

const accountCheck = `const child = Bun.spawn(process.argv.slice(1), { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
const reader = child.stdout.getReader();
let text = "";
try {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (text.length + value.length > 256) process.exit(1);
    text += Buffer.from(value).toString("utf8");
  }
  const account = text.trim();
  if ((await child.exited) === 0 && /^[a-zA-Z0-9][a-zA-Z0-9_.@ +:-]{0,127}$/.test(account)) console.log(account);
  else process.exitCode = 1;
} finally { child.kill(); }`;

const customCommand = (tool: ToolName, [command, ...args]: [string, ...string[]]) => [
  `${toolPath(tool)}/${command}`,
  ...args,
];

export function toolCheck(input: Tool, candidate: boolean) {
  if (input.definition?.login)
    return [
      "/usr/local/bin/bun",
      "-e",
      accountCheck,
      "--",
      ...customCommand(input.tool, input.definition.login.account),
    ];
  const { tool, host } = input;
  if (!isBuiltInTool(tool)) throw new Refused(400, "This tool does not have an account command.");
  return cli[tool].check(hostOf({ tool, host }), candidate);
}

export function customLoginPath(definition: SavedTool) {
  const location = definition.login?.location;
  return location && ("home" in location ? `/home/agent/${location.home}` : config(definition.id));
}

export function toolSignIn(input: Tool, method: "device" | "token") {
  if (input.definition?.login)
    return [
      "/bin/sh",
      "-ec",
      `${input.definition.login.echoInput ? "" : "/usr/bin/stty -echo; "}echo "${CUSTOM_TOOL_PROMPT}"; exec "$@"`,
      "runvo",
      ...customCommand(input.tool, input.definition.login.command),
    ];
  const { tool, host } = input;
  if (!isBuiltInTool(tool)) throw new Refused(400, "This tool does not have a sign-in command.");
  const command = cli[tool].login(hostOf({ tool, host }), method);
  if (method === "device") return command;
  // GitLab errors can include the response from the remote server.
  const run =
    tool === "glab"
      ? 'if "$@" >/dev/null 2>&1; then echo "GitLab sign-in finished."; else echo "GitLab sign-in failed. Check the host and token."; exit 1; fi'
      : 'exec "$@"';
  return ["/bin/sh", "-ec", `stty -echo; echo "${TOKEN_PROMPT}"; ${run}`, "runvo", ...command];
}

export function toolEnvironment(
  tools: Tool[],
  imagePath: string | undefined,
  agent: boolean,
  footer?: LaunchSpec["footer"],
) {
  const path = imagePath || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const paths = [
    ...tools.filter(({ tool }) => isBuiltInTool(tool)),
    ...tools.filter(({ tool }) => !isBuiltInTool(tool)),
  ].map(({ tool }) => toolPath(tool) + (footer && isBuiltInTool(tool) ? "/footer" : ""));
  const builtIns = tools.flatMap(builtIn);
  const settings = builtIns.flatMap((tool) => Object.entries(cli[tool.tool].env(hostOf(tool))));
  const variables = tools.flatMap(({ definition }) => {
    const location = definition?.login?.location;
    return definition && location && "variable" in location
      ? [[location.variable, config(definition.id)]]
      : [];
  });
  const helpers = builtIns.flatMap((tool) => {
    const key = `credential.https://${hostOf(tool)}.helper`;
    return [
      [key, ""],
      [key, `!${binary(tool.tool)} auth git-credential`],
    ];
  });
  return Object.fromEntries([
    ...settings,
    ...variables,
    ["PATH", (agent ? [path, ...paths] : [...paths, path]).join(":")],
    ...(footer
      ? [
          ["RUNVO_TOOL_FOOTER", footer.line],
          ["RUNVO_TOOL_FOOTER_COMMENTS", footer.comments ? "1" : ""],
          ["RUNVO_TOOL_FOOTER_DESCRIPTIONS", footer.descriptions ? "1" : ""],
        ]
      : []),
    ...(builtIns.length ? [["GIT_CONFIG_COUNT", String(helpers.length)]] : []),
    ...helpers.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ]);
}

const loginId = id<"login">();
const executionId = id<"execution">();

export function toolLoginExecution(folder: string) {
  const parts = folder.split("/");
  if (parts.length !== 2 || !loginId.safeParse(parts[0]).success) return undefined;
  return executionId.safeParse(parts[1]).data;
}

function atKey(value: unknown, key: string): unknown {
  return value && typeof value === "object" && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

async function saveConfig(path: string, contents: string, mode: number) {
  const fresh = join(path, "config.new");
  const handle = await open(fresh, "wx", mode);
  try {
    await handle.writeFile(contents);
    if (process.getuid?.() === 0) await handle.chown(1000, 1000);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(fresh, join(path, "config.yml"));
}

async function keepCredentials(tool: BuiltIn, path: string) {
  const file = cli[tool.tool].credentials;
  for (const name of await readdir(path)) if (name !== file) await removeTree(join(path, name));
  const saved = join(path, file);
  const error = () => new Refused(400, `${TOOLS[tool.tool].provider} CLI did not save a login.`);
  const info = await statIfPresent(saved);
  if (!info?.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw error();
  const handle = await open(saved, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (tool.tool === "gh") {
      await chmod(saved, 0o600);
      await handle.sync();
      await saveConfig(path, "version: '1'\ngit_protocol: https\naliases: {}\n", 0o644);
    } else {
      const host = hostOf(tool);
      let stored: unknown;
      try {
        stored = atKey(atKey(Bun.YAML.parse(await handle.readFile("utf8")), "hosts"), host);
      } catch {
        throw error();
      }
      const token = atKey(stored, "token");
      if (typeof token !== "string" || !token || /\s/.test(token)) throw error();
      await saveConfig(
        path,
        JSON.stringify({
          host,
          git_protocol: "https",
          api_protocol: "https",
          aliases: {},
          hosts: {
            [host]: { token, api_host: host, api_protocol: "https", git_protocol: "https" },
          },
        }),
        0o600,
      );
    }
  } finally {
    await handle.close();
  }
}

export function toolFiles(settings: RunnerSettings) {
  return (name: ToolName, definition?: SavedTool) => {
    const builtin = isBuiltInTool(name);
    const files = builtin ? settings[name] : undefined;
    const root =
      files?.folder ??
      (!builtin
        ? (settings.toolLoginsFolder ?? settings.gh?.folder ?? settings.glab?.folder)
        : undefined);
    if (!root) return undefined;
    const volume = `${settings.installation}-tool-logins`;
    const parentOf = (folder: string) => join(root, loginId.parse(folder.split("/")[0]));
    async function pathOf(folder: string) {
      const parent = parentOf(folder);
      const path = join(parent, executionId.parse(toolLoginExecution(folder)));
      if (
        !(await statIfPresent(parent))?.isDirectory() ||
        !(await statIfPresent(path))?.isDirectory()
      )
        return undefined;
      return path;
    }
    return {
      image: definition?.digest ?? files?.image,
      async prepare(
        tool: Tool & { folder: string },
        signIn: boolean,
        candidate: boolean,
      ): Promise<Mount[]> {
        const { folder } = tool;
        if (signIn) {
          await directory(parentOf(folder), 0o700);
          await directory(join(root, folder), 0o700, 1000, 1000);
        }
        const path = await pathOf(folder);
        if (!path) throw new Refused(400, `The ${toolLabel(name)} login folder is missing.`);
        if (candidate && isBuiltInTool(tool.tool)) {
          await keepCredentials({ tool: tool.tool, host: tool.host }, path);
          await syncDirectory(path);
          await syncDirectory(parentOf(folder));
        }
        if (definition) {
          const at = customLoginPath(definition);
          if (!at) throw new Refused(400, "This tool does not use a login.");
          return [{ volume, subpath: folder, at, readOnly: !signIn && !definition.login?.renews }];
        }
        // Only the sign-in and the GitLab check that saves its verified username can write.
        const login = {
          volume,
          subpath: folder,
          at: config(name),
          readOnly: !signIn && !(name === "glab" && candidate),
        };
        if (name === "glab") return [login];
        await directory(join(root, "empty"), 0o755);
        return [login, { volume, subpath: "empty", at: ghExtensions, readOnly: true }];
      },
      async sync(folder: string) {
        const path = await pathOf(folder);
        if (!path) throw new Error("The tool login folder is missing.");
        await syncTree(path);
        await syncDirectory(parentOf(folder));
      },
      async remove(folder: string) {
        const path = await pathOf(folder);
        if (path) await removeTree(path);
      },
    };
  };
}
