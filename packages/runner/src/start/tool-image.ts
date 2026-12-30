import type { ExecutionId } from "@runvo/core";
import type { RunnerSettings } from "../interfaces";
import { closed, EXECUTION, locked, nameOf } from "./containers";
import { type Docker, labelsOf, Refused } from "./docker";

// Run from the helper image so the candidate's metadata, entrypoint and environment never apply.
const check = String.raw`
const { constants, openSync, readSync, closeSync } = require("node:fs");
function staticProgram(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(64);
    if (readSync(fd, header, 0, 64, 0) !== 64 || header.readUInt32LE(0) !== 0x464c457f || header[4] !== 2 || header[5] !== 1) return false;
    const machine = process.arch === "x64" ? 62 : process.arch === "arm64" ? 183 : 0;
    if (!machine || header.readUInt16LE(18) !== machine) return false;
    const start = Number(header.readBigUInt64LE(32));
    const size = header.readUInt16LE(54), count = header.readUInt16LE(56);
    if (start < 64 || start > 1048576 || size !== 56 || !count || count > 128) return false;
    const kind = Buffer.alloc(4);
    for (let i = 0; i < count; i++) {
      if (readSync(fd, kind, 0, 4, start + size * i) !== 4 || kind.readUInt32LE(0) === 3) return false;
    }
    return true;
  } finally { closeSync(fd); }
}
const { lstatSync, readdirSync } = require("node:fs");
const root = "/candidate";
const entries = readdirSync(root);
if (!entries.includes("tools") || !lstatSync(root + "/tools").isDirectory()) process.exit(120);
if (entries.length !== 1) process.exit(121);
const commands = process.argv.slice(1);
for (const [i, command] of commands.entries()) {
  const path = root + "/tools/" + command;
  try {
    if (!lstatSync(path).isFile()) process.exit(i + 1);
    if (!staticProgram(path)) process.exit(i + 40);
    const child = Bun.spawn([path], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const stop = setTimeout(() => child.kill("SIGKILL"), 150);
    await child.exited;
    clearTimeout(stop);
    if (child.signalCode && child.signalCode !== "SIGKILL") process.exit(i + 80);
    if (child.exitCode === 126 || child.exitCode === 127) process.exit(i + 80);
  } catch (error) {
    process.exit(i + (error.code === "ENOENT" ? 1 : 80));
  }
}
if (readdirSync(root + "/tools").some((entry) => !commands.includes(entry))) process.exit(122);
`;

export async function createToolImageCheck(
  docker: Docker,
  settings: RunnerSettings,
  execution: ExecutionId,
  digest: string,
  commands: string[],
) {
  if (!settings.helperImage) throw new Refused(503, "The runner's helper image is unavailable.");
  const body = {
    ...locked(["bun", "-e", check, "--", ...commands]),
    Image: settings.helperImage,
    Labels: { ...labelsOf(settings), [EXECUTION]: execution },
    HostConfig: {
      ...closed,
      NetworkMode: "none",
      Memory: 256 * 1024 * 1024,
      MemorySwap: 256 * 1024 * 1024,
      NanoCpus: 1_000_000_000,
      PidsLimit: 64,
      LogConfig: { Type: "none" },
      Mounts: [{ Type: "image", Source: digest, Target: "/candidate", ReadOnly: true }],
    },
  };
  return (
    await docker
      .ask<{ Id: string }>("POST", "/containers/create?name=" + nameOf(execution), body)
      .catch((error: unknown) => {
        if (error instanceof Refused && error.message.includes("subpath"))
          throw new Refused(400, "The image must contain a /tools folder.");
        throw error;
      })
  ).Id;
}

export function toolImageResult(status: number, commands: string[]) {
  if (status === 0) return;
  if (status === 122)
    throw new Refused(
      400,
      "List every program in /tools in Commands, and remove any other files from /tools.",
    );
  if (status === 120) throw new Refused(400, "The image must contain a /tools folder.");
  if (status === 121)
    throw new Refused(
      400,
      "Put only the /tools folder in the final image. Use FROM scratch for the last build stage.",
    );
  if (status >= 1 && status <= commands.length)
    throw new Refused(400, `Put the ${commands[status - 1]} program directly in /tools.`);
  if (status >= 40 && status < 40 + commands.length)
    throw new Refused(
      400,
      `Build ${commands[status - 40]} as a static Linux program for this runner's architecture.`,
    );
  if (status >= 80 && status < 80 + commands.length)
    throw new Refused(
      400,
      `The ${commands[status - 80]} program could not run. Check its executable permissions and build.`,
    );
  throw new Refused(400, "The image check failed. Check the programs in /tools.");
}
