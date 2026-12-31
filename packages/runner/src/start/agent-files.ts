import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, chown, mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ATTACHMENTS, type ConversationId, type ExecutionId, id, MEMORY_FOLDER } from "@runvo/core";
import {
  AGENT_HOMES,
  AGENT_USER,
  explainerCredential,
  isolatedHelper,
  type LaunchSpec,
  type RunnerRequests,
  SHIM_ATTACHMENTS,
  SHIM_FILES,
  SHIM_FOLDER,
  type ShimEvent,
} from "@runvo/protocol";
import { stepEnvironment, stepWorkingDirectory } from "../files";
import { errorCode, removeTree, statIfPresent, syncDirectory } from "../files/tree";
import type { RunnerSettings } from "../interfaces";
import { attach, attachmentsPlace, tidyAttachments } from "./attachments";
import type { Mount } from "./containers";
import { Refused } from "./docker";
import { skillFiles } from "./skill-files";

const executionId = id<"execution">();

export const loginPath = (execution: ExecutionId, main?: true) =>
  (main ? "main/login/" : "steps/login-1/") + execution;

const loginRoot = (folder: string) =>
  folder.startsWith("main/login/") ? "main/login" : "steps/login-1";

export function loginExecution(folder: string) {
  const prefix = loginRoot(folder) + "/";
  return folder.startsWith(prefix)
    ? executionId.safeParse(folder.slice(prefix.length)).data
    : undefined;
}

export async function directory(path: string, mode: number, uid = 0, gid = 0) {
  try {
    await mkdir(path, { mode });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  const info = await statIfPresent(path);
  if (!info?.isDirectory()) throw new Error("An agent folder is unavailable.");
  if (process.getuid?.() === 0) await chown(path, uid, gid);
  await chmod(path, mode);
}

async function save(path: string, value: string, group: number) {
  const file = await open(path, "wx", 0o640);
  try {
    if (process.getuid?.() === 0) await file.chown(0, group);
    await file.chmod(0o640);
    await file.writeFile(value);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function readCredential(path: string) {
  const from = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => undefined);
  if (!from) throw new Refused(400, "The login is missing. Sign in again.");
  try {
    const info = await from.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024)
      throw new Refused(400, "The login file can't be used. Sign in again.");
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await from.read(data);
    if (bytesRead !== info.size) throw new Refused(400, "The login changed. Try again.");
    return data.subarray(0, bytesRead);
  } finally {
    await from.close();
  }
}

const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function writeCredential(path: string, data: Uint8Array) {
  const file = await open(path, "wx", 0o600);
  try {
    if (process.getuid?.() === 0) await file.chown(AGENT_USER, AGENT_USER);
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
}

export function agentFiles(settings: RunnerSettings) {
  const configured = settings.agent;
  if (!configured || !Object.keys(configured.homes).length) return undefined;
  const { homes, runFolder, serverGroup } = configured;
  const shared = settings.sharedFolder ? skillFiles(settings.sharedFolder) : undefined;
  const home = (cli: string) =>
    Object.hasOwn(AGENT_HOMES, cli) && Object.hasOwn(homes, cli) ? homes[cli] : undefined;
  const steps = join(runFolder, "steps");
  const runPath = (execution: ExecutionId) => join(steps, executionId.parse(execution));
  const privatePath = (execution: ExecutionId) => `steps/private/${executionId.parse(execution)}`;
  const mainPath = (conversation: ConversationId) =>
    `main/private/${id<"conversation">().parse(conversation)}`;

  async function forgetConversation(cli: string, conversation: ConversationId) {
    const homeFolder = home(cli)?.homeFolder;
    if (
      homeFolder &&
      (await safeDirectory(join(homeFolder, "main"))) &&
      (await safeDirectory(join(homeFolder, "main/private")))
    )
      await removeTree(join(homeFolder, mainPath(conversation)));
  }

  async function safeDirectory(path: string) {
    const info = await statIfPresent(path);
    return info?.isDirectory() === true;
  }

  async function checkRun(execution: ExecutionId) {
    const root = runPath(execution);
    return (await safeDirectory(steps)) && (await safeDirectory(root)) ? root : undefined;
  }
  /**
   * The last event that was read from each spool, and where the next one begins. A spool only
   * grows, so nobody reads the rest again.
   */
  const places = new Map<ExecutionId, { number: number; offset: number }>();
  async function* spool(execution: ExecutionId, from: number): AsyncGenerator<ShimEvent> {
    const root = await checkRun(execution);
    if (!root) throw new Error("The agent record is unavailable.");
    const file = await open(
      join(root, SHIM_FILES.spool),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error("The agent record is unavailable.");
      const decoder = new TextDecoder();
      const buffer = Buffer.alloc(65_536);
      let rest = "";
      const place = places.get(execution);
      const known =
        place && place.number <= from && place.offset <= info.size
          ? place
          : { number: 0, offset: 0 };
      let previous = known.number;
      let end = known.offset;
      for (let offset = end; offset < info.size; ) {
        const { bytesRead } = await file.read(
          buffer,
          0,
          Math.min(info.size - offset, buffer.length),
          offset,
        );
        if (!bytesRead) throw new Error("The agent record was cut short.");
        offset += bytesRead;
        const lines = (
          rest + decoder.decode(buffer.subarray(0, bytesRead), { stream: true })
        ).split("\n");
        rest = lines.pop() ?? "";
        if (rest.length > 4 * 1024 * 1024)
          throw new Error("The agent record has an oversized line.");
        for (const line of lines) {
          let event: ShimEvent;
          try {
            event = JSON.parse(line);
          } catch {
            throw new Error("The agent record has a broken line.");
          }
          if (event?.number !== previous + 1 || typeof event.is !== "string")
            throw new Error("The agent record has a gap.");
          previous = event.number;
          end += Buffer.byteLength(line) + 1;
          if (event.number > from) yield event;
          else places.set(execution, { number: previous, offset: end });
        }
      }
    } finally {
      await file.close();
    }
  }
  return {
    image: (cli: string) => home(cli)?.image,
    shared,
    async prepare(
      cli: string,
      spec: LaunchSpec,
      session: ExecutionId | undefined,
      signIn: boolean,
      toolEnv?: Record<string, string>,
    ): Promise<Mount[]> {
      const configured = home(cli);
      const layout = AGENT_HOMES[cli];
      if (!configured || !layout) throw new Refused(400, "This CLI image isn't available.");
      const { homeFolder } = configured;
      const mount = (subpath: string, at: string, readOnly = false): Mount => ({
        volume: `${settings.installation}-agent-home-${cli}`,
        subpath,
        at,
        readOnly,
      });
      const folder = spec.login?.folder;
      if (!folder || !loginExecution(folder))
        throw new Refused(400, "This login folder is invalid.");
      const login = join(homeFolder, folder);
      const rootOfLogin = loginRoot(folder);
      const branch = folder.startsWith("main/") ? "main" : "steps";
      if (signIn) {
        await directory(join(homeFolder, branch), 0o700);
        await directory(join(homeFolder, rootOfLogin), 0o700);
        await directory(login, 0o700, AGENT_USER, AGENT_USER);
      } else if (
        !(await safeDirectory(join(homeFolder, branch))) ||
        !(await safeDirectory(join(homeFolder, rootOfLogin))) ||
        !(await safeDirectory(login))
      ) {
        throw new Refused(400, "The login folder is missing.");
      }
      const isolatedLogin = isolatedHelper(spec.kind) && session ? privatePath(session) : undefined;
      if (isolatedLogin) {
        await directory(join(homeFolder, "steps/private"), 0o700);
        const isolated = join(homeFolder, isolatedLogin);
        const name = explainerCredential(cli);
        const data = await readCredential(join(login, name));
        await directory(isolated, 0o700, AGENT_USER, AGENT_USER);
        await writeCredential(join(isolated, name), data);
        if (cli === "codex") await directory(join(isolated, "log"), 0o700, AGENT_USER, AGENT_USER);
        await directory(steps, 0o2750, 0, serverGroup);
        const root = runPath(spec.execution);
        await directory(root, 0o2750, 0, serverGroup);
        await save(join(root, "login-digest"), digest(data), 0);
      }
      const mounts = [
        mount(
          isolatedLogin ?? folder,
          layout.config,
          !signIn && !spec.agent && !layout.renewsWhenAsked,
        ),
      ];
      async function checkTarget(name: string) {
        let path = login;
        for (const part of name.split("/")) {
          path = join(path, part);
          // Docker would make a missing one as root, and the CLI couldn't write beside it. Only
          // here nobody else has the folder yet.
          if (signIn) await directory(path, 0o700, AGENT_USER, AGENT_USER);
          const target = await statIfPresent(path);
          if (!target) break;
          if (!target.isDirectory())
            throw new Refused(400, "A mount folder in this login is invalid.");
        }
      }
      const useSkills = !signIn && spec.kind === "agent" && spec.skills;
      const nested = layout.skills.startsWith(`${layout.config}/`)
        ? layout.skills.slice(layout.config.length + 1)
        : undefined;
      if (useSkills && !shared) throw new Refused(400, "The shared skills volume is unavailable.");
      if (useSkills && nested) await checkTarget(nested);
      const set = useSkills && shared ? await shared.prepare(useSkills) : undefined;
      const sharedMount = (subpath: string, at: string): Mount => ({
        volume: `${settings.installation}-agent-shared`,
        subpath,
        at,
        readOnly: true,
      });
      if (!isolatedLogin && layout.empty?.length) {
        const empty = `${branch}/empty`;
        await directory(join(homeFolder, empty), 0o755);
        for (const name of layout.empty) {
          await checkTarget(name);
          const target = `${layout.config}/${name}`;
          mounts.push(
            set && nested?.startsWith(`${name}/`)
              ? sharedMount(`${set}/config`, target)
              : mount(empty, target, true),
          );
        }
      }
      if (set) mounts.push(sharedMount(`${set}/skills`, layout.skills));
      const memories = !signIn && spec.kind === "agent" ? spec.memories : undefined;
      if (memories) {
        if (!shared) throw new Refused(400, "The shared memories volume is unavailable.");
        const memorySet = await shared.prepareMemories(memories);
        const folders = new Set(
          memories.files.map(({ path }) => path.slice(0, path.lastIndexOf("/"))),
        );
        for (const folder of folders)
          mounts.push(sharedMount(`${memorySet}/memories/${folder}`, `${MEMORY_FOLDER}/${folder}`));
      }
      if (!spec.agent || !session) return mounts;
      const privateFolder = spec.conversation ? mainPath(spec.conversation) : privatePath(session);
      await directory(
        join(homeFolder, spec.conversation ? "main/private" : "steps/private"),
        0o700,
      );
      if (!isolatedLogin) await directory(join(homeFolder, privateFolder), 0o700);
      if (spec.conversation) {
        const workspace = `${privateFolder}/workspace`;
        await directory(join(runFolder, "main"), 0o700);
        await directory(join(runFolder, "main/private"), 0o700);
        await directory(join(runFolder, privateFolder), 0o700);
        await directory(join(runFolder, workspace), 0o700, AGENT_USER, AGENT_USER);
        mounts.push({
          volume: `${settings.installation}-run`,
          subpath: workspace,
          at: stepWorkingDirectory,
          readOnly: false,
        });
        await attachmentsPlace(
          join(runFolder, privateFolder),
          join(runFolder, workspace),
          spec.execution,
        );
        for (const at of [`${stepWorkingDirectory}/${ATTACHMENTS}`, SHIM_ATTACHMENTS])
          mounts.push({
            volume: `${settings.installation}-run`,
            subpath: `${privateFolder}/${ATTACHMENTS}`,
            at,
            readOnly: true,
          });
      }
      for (const name of isolatedLogin ? [] : layout.private) {
        // Docker must not resolve a symlink supplied by a sign-in CLI at a mount target.
        await checkTarget(name);
        const parts = name.split("/");
        const leaf = parts.pop();
        if (!leaf) throw new Error("A private folder has no name.");
        let path = join(homeFolder, privateFolder);
        for (const part of parts) {
          path = join(path, part);
          await directory(path, 0o700);
        }
        await directory(join(path, leaf), 0o700, AGENT_USER, AGENT_USER);
        mounts.push(mount(`${privateFolder}/${name}`, `${layout.config}/${name}`));
      }
      await directory(steps, 0o2750, 0, serverGroup);
      const root = runPath(spec.execution);
      await directory(root, 0o2750, 0, serverGroup);
      const env: Record<string, string> = {
        ...spec.env,
        ...stepEnvironment,
        ...Object.fromEntries(spec.secrets.map(({ as, value }) => [as, value])),
        ...toolEnv,
      };
      if (spec.tools.some(({ tool }) => tool === "glab")) delete env.NO_PROMPT;
      const toolPath = spec.tools.some(({ definition }) => definition) ? toolEnv?.PATH : undefined;
      await save(
        join(root, SHIM_FILES.start),
        JSON.stringify({
          ...spec.agent,
          execution: spec.execution,
          seconds: spec.limits.seconds,
          env,
          toolPath,
        }),
        serverGroup,
      );
      await save(join(root, SHIM_FILES.token), randomBytes(32).toString("hex"), serverGroup);
      await syncDirectory(root);
      await syncDirectory(steps);
      mounts.push({
        volume: `${settings.installation}-run`,
        subpath: `steps/${spec.execution}`,
        at: SHIM_FOLDER,
        readOnly: false,
      });
      return mounts;
    },
    async keepRenewedLogin(cli: string, session: ExecutionId, folder: string) {
      const homeFolder = home(cli)?.homeFolder;
      const root = await checkRun(session);
      if (!homeFolder || !root || !loginExecution(folder)) return;
      const login = join(homeFolder, folder);
      if (
        !(await safeDirectory(join(homeFolder, "steps"))) ||
        !(await safeDirectory(join(homeFolder, "steps/login-1"))) ||
        !(await safeDirectory(login))
      )
        return;
      const original = await readCredential(join(root, "login-digest")).catch(() => undefined);
      if (!original) return;
      const name = explainerCredential(cli);
      const active = join(login, name);
      const current = await readCredential(active).catch(() => undefined);
      if (!current || digest(current) !== original.toString()) return;
      const isolated = join(homeFolder, privatePath(session));
      if (!(await safeDirectory(isolated))) return;
      const renewed = await readCredential(join(isolated, name)).catch(() => undefined);
      if (!renewed || renewed.equals(current)) return;
      try {
        const value: unknown = JSON.parse(renewed.toString());
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
      } catch {
        return; // The CLI may have been stopped during a write.
      }
      const temp = join(login, `.runvo-renewed-${session}`);
      await unlink(temp).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
      await writeCredential(temp, renewed);
      await rename(temp, active);
      await syncDirectory(login);
    },
    async alive(execution: ExecutionId) {
      const root = await checkRun(execution);
      const info = root ? await statIfPresent(join(root, SHIM_FILES.alive)) : undefined;
      return info?.isFile() && info.nlink === 1 ? info.mtimeMs : undefined;
    },
    async removeStart(execution: ExecutionId) {
      const root = await checkRun(execution);
      if (!root) return;
      await unlink(join(root, SHIM_FILES.start)).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
      await syncDirectory(root);
    },
    spool,
    async spoolBytes(execution: ExecutionId) {
      const root = await checkRun(execution);
      const info = root ? await statIfPresent(join(root, SHIM_FILES.spool)) : undefined;
      return info?.isFile() && info.nlink === 1 ? info.size : 0;
    },
    async removeRun(execution: ExecutionId) {
      const root = await checkRun(execution);
      places.delete(execution);
      if (root) await removeTree(root);
    },
    async removeLogin(cli: string, folder: string) {
      const homeFolder = home(cli)?.homeFolder;
      if (!homeFolder) return;
      if (!loginExecution(folder)) throw new Error("This login folder is invalid.");
      const branch = folder.startsWith("main/") ? "main" : "steps";
      if (
        (await safeDirectory(join(homeFolder, branch))) &&
        (await safeDirectory(join(homeFolder, loginRoot(folder))))
      )
        await removeTree(join(homeFolder, folder));
    },
    attach: (...[what, piece]: Parameters<RunnerRequests["attach"]>) =>
      attach(join(runFolder, mainPath(what.conversation)), what, piece),
    tidyAttachments: (conversation: ConversationId, messages: string[]) =>
      tidyAttachments(join(runFolder, mainPath(conversation)), messages),
    /** What the CLI itself noted about the conversation. */
    forgetConversation,
    async removeConversation(cli: string, conversation: ConversationId) {
      const folder = mainPath(conversation);
      await forgetConversation(cli, conversation);
      if (
        (await safeDirectory(join(runFolder, "main"))) &&
        (await safeDirectory(join(runFolder, "main/private")))
      )
        await removeTree(join(runFolder, folder));
    },
    async removeSession(cli: string, session: ExecutionId) {
      const homeFolder = home(cli)?.homeFolder;
      if (!homeFolder) return;
      if (
        (await safeDirectory(join(homeFolder, "steps"))) &&
        (await safeDirectory(join(homeFolder, "steps/private")))
      )
        await removeTree(join(homeFolder, privatePath(session)));
    },
  };
}
