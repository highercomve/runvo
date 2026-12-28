import { constants } from "node:fs";
import { chmod, open, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { id } from "@runvo/core";
import { ghDataHome, ghExtensions } from "../files";
import { removeTree, statIfPresent, syncDirectory } from "../files/tree";
import type { RunnerSettings } from "../interfaces";
import { directory } from "./agent-files";
import type { Mount } from "./containers";
import { Refused } from "./docker";

export const ghPath = "/opt/runvo/tools/gh";
const config = "/opt/runvo/tool-logins/gh";
const gh = `${ghPath}/gh`;

export const GH_CHECK = [gh, "api", "--hostname", "github.com", "user", "--jq", "[(.id | tostring), .login] | @tsv"];
const loginCommand = [gh, "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--skip-ssh-key", "--insecure-storage"];
export const GH_TOKEN_PROMPT = "Paste your token, press Enter, then press Ctrl-D.";
export function ghSignIn(method: "device" | "token") {
  return method === "device" ? [...loginCommand, "--web"] : ["/bin/sh", "-ec", `stty -echo; echo "${GH_TOKEN_PROMPT}"; exec "$@"`, "runvo", ...loginCommand, "--with-token"];
}

export function ghEnvironment(imagePath: string | undefined, agent: boolean) {
  const path = imagePath || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return {
    PATH: agent ? `${path}:${ghPath}` : `${ghPath}:${path}`,
    GH_CONFIG_DIR: config,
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
    GH_HOST: "github.com",
    XDG_DATA_HOME: ghDataHome,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
    GIT_CONFIG_VALUE_1: `!${gh} auth git-credential`,
  };
}

const loginId = id<"login">();
const executionId = id<"execution">();
export function toolLoginExecution(folder: string) {
  const parts = folder.split("/");
  if (parts.length !== 2 || !loginId.safeParse(parts[0]).success) return undefined;
  return executionId.safeParse(parts[1]).data;
}

export function toolFiles(settings: RunnerSettings) {
  const gh = settings.gh;
  if (!gh) return undefined;
  const volume = `${settings.installation}-tool-logins`;
  const parentOf = (folder: string) => join(gh.folder, loginId.parse(folder.split("/")[0]));
  async function pathOf(folder: string) {
    const parent = parentOf(folder);
    const path = join(parent, executionId.parse(toolLoginExecution(folder)));
    if (!(await statIfPresent(parent))?.isDirectory() || !(await statIfPresent(path))?.isDirectory()) return undefined;
    return path;
  }

  return {
    image: gh.image,
    async prepare(folder: string, signIn: boolean, candidate: boolean): Promise<Mount[]> {
      if (signIn) {
        await directory(parentOf(folder), 0o700);
        await directory(join(gh.folder, folder), 0o700, 1000, 1000);
      }
      const path = await pathOf(folder);
      if (!path) throw new Refused(400, "The GitHub login folder is missing.");
      if (candidate) {
        // The terminal has ended. Keep only gh's credential file and replace all command settings.
        for (const name of await readdir(path)) if (name !== "hosts.yml") await removeTree(join(path, name));
        const hosts = join(path, "hosts.yml");
        const info = await statIfPresent(hosts);
        if (!info?.isFile() || info.nlink !== 1) throw new Refused(400, "GitHub CLI did not save a login.");
        const fresh = join(path, "config.new");
        await writeFile(fresh, "version: '1'\ngit_protocol: https\naliases: {}\n", { flag: "wx", mode: 0o644 });
        await rename(fresh, join(path, "config.yml"));
        await chmod(hosts, 0o600);
        const handle = await open(hosts, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        await syncDirectory(path);
        await syncDirectory(parentOf(folder));
      }
      await directory(join(gh.folder, "empty"), 0o755);
      return [
        { volume, subpath: folder, at: config, readOnly: !signIn },
        { volume, subpath: "empty", at: ghExtensions, readOnly: true },
      ];
    },
    async remove(folder: string) {
      const path = await pathOf(folder);
      if (path) await removeTree(path);
    },
  };
}
