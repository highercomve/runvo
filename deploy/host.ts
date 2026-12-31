import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PipelineId } from "@runvo/core";
import type { About, Operations } from "../packages/api/src";
import { bunPlatform } from "../packages/client/src/bun";
import { makeClient } from "../packages/client/src/client";

export const repo = "highercomve/runvo";
export const github = `https://github.com/${repo}`;
export const isSha = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
export const short = (commit: string) => commit.slice(0, 12);

export function envOf(root: string) {
  return Object.fromEntries(
    readFileSync(`${root}/.runvo.env`, "utf8")
      .split("\n")
      .flatMap((line) => {
        const entry = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
        return entry ? [[entry[1], entry[2]]] : [];
      }),
  );
}

export function address(root: string) {
  const port = envOf(root).RUNVO_PORT;
  if (!port || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw Error("Run ./setup to configure a local Runvo port.");
  return `http://localhost:${port}`;
}

export type Settings = { key: string; pipeline: PipelineId };

export function clientAt(
  server: string,
  options: { key?: string; localSession?: boolean; signal?: AbortSignal },
) {
  const client = makeClient(server, bunPlatform({ server, ...options }));
  return async <A extends keyof Operations>(name: A, input: Operations[A]["in"]) => {
    const answer = await client.call(name, input);
    if (!answer.ok) throw Error(`Runvo did not answer ${name} successfully.`);
    return answer.value;
  };
}

export async function reader(root: string, settings: Settings) {
  const call = clientAt(address(root), { key: settings.key, signal: AbortSignal.timeout(90_000) });
  const me = await call("person.me", {});
  if (me.keyMay !== "read" || me.keyPropose || !me.id)
    throw Error('Use a Runvo key with may: "read" and pipeline proposals off.');
  return { call };
}

export function sameBuild(parts: About["parts"], commit: string) {
  return [parts.server, parts.runner, parts.proxy].every(
    (part) => "commit" in part && part.commit === commit && !part.modified,
  );
}

export async function command(
  root: string,
  args: string[],
  options: { show?: boolean; env?: Record<string, string | undefined>; signal?: AbortSignal } = {},
) {
  const { signal } = options;
  signal?.throwIfAborted();
  const child = Bun.spawn(args, {
    detached: signal !== undefined,
    cwd: root,
    env: options.env,
    stdin: "ignore",
    stdout: options.show ? "inherit" : "pipe",
    stderr: options.show ? "inherit" : "ignore",
  });
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The command already exited.
    }
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const [code, out] = await Promise.all([
      child.exited,
      options.show ? "" : new Response(child.stdout).text(),
    ]);
    signal?.throwIfAborted();
    return { code, out: out.trim() };
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

export async function run(
  root: string,
  args: string[],
  problem: string,
  options?: Parameters<typeof command>[2],
) {
  const done = await command(root, args, options);
  if (done.code !== 0) throw Error(problem);
  return done.out;
}

export function sync(file: string) {
  const fd = openSync(file, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function save(file: string, value: unknown) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  sync(tmp);
  renameSync(tmp, file);
  sync(dirname(file));
}

export function updateEnv(root: string) {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("RUNVO_")),
    ),
    RUNVO_ENV_FILE: `${root}/.runvo.env`,
    RUNVO_STATE_DIR: `${root}/.runvo`,
  };
}
