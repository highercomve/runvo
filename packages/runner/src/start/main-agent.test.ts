import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id } from "@runvo/core";
import { launchSpec, SHIM_FILES } from "@runvo/protocol";
import type { RunnerSettings } from "../interfaces";
import { agentFiles, loginPath } from "./agent-files";
import { template } from "./containers";

test("main agent mounts only its own login, private workspace and shim; its workspace survives relaunch", async () => {
  const base = await mkdtemp(join(tmpdir(), "runvo-main-"));
  try {
    const home = join(base, "home");
    const run = join(base, "run");
    await mkdir(home);
    await mkdir(run);
    const settings: RunnerSettings = {
      installation: "chat-test",
      dockerSocket: "",
      database: join(base, "runner.db"),
      filesFolder: base,
      filesVolume: "",
      proxySocket: "",
      proxyContainer: "",
      labels: {},
      graceSeconds: 0,
      agent: { homes: { claude: { image: "agent", homeFolder: home } }, runFolder: run, serverGroup: process.getgid?.() ?? 2000 },
    };
    const files = agentFiles(settings);
    if (!files) throw new Error("Agent files unavailable.");
    const conversation = id<"conversation">().parse(Bun.randomUUIDv7());
    const signIn = id<"execution">().parse(Bun.randomUUIDv7());
    const execution = id<"execution">().parse(Bun.randomUUIDv7());
    const login = { id: id<"login">().parse(Bun.randomUUIDv7()), folder: loginPath(signIn, true) };
    const spec = launchSpec.parse({
      conversation,
      execution,
      owner: `main/${conversation}`,
      startKey: execution,
      generation: 1,
      epoch: 0,
      kind: "main_agent",
      image: "agent",
      agent: { main: true, agent: "claude", permissions: "allow", callLimit: 500 },
      login,
      files: { from: "none", siblings: {} },
      env: {},
      secrets: [],
      tools: [],
      hosts: "any_public",
      limits: { seconds: 1800, cpu: 1, memoryMb: 1024, diskMb: 100, logMb: 10 },
    });
    const loginLaunch = launchSpec.parse({
      ...spec,
      conversation: undefined,
      execution: signIn,
      kind: "account_check",
      agent: undefined,
      ask: { agent: "claude", command: ["claude", "login"] },
    });
    await files.prepare("claude", loginLaunch, undefined, true);
    expect(login.folder).toBe(`main/login/${signIn}`);
    const mounts = await files.prepare("claude", spec, execution, false);
    expect(mounts.find(({ at }) => at === "/workspace")).toMatchObject({ subpath: `main/private/${conversation}/workspace`, readOnly: false });
    expect(mounts.find(({ at }) => at === "/workspace/attachments")).toMatchObject({ subpath: `main/private/${conversation}/attachments`, readOnly: true });
    expect(mounts.filter(({ volume }) => volume.endsWith("-agent-home-claude")).every(({ subpath }) => subpath?.startsWith("main/"))).toBe(true);
    expect(mounts.some(({ at }) => at.includes("docker") || at.includes("runvo/output"))).toBe(false);
    expect(template(spec, "isolated-network", mounts, {}, "http://192.0.2.1:3128")).toMatchObject({
      WorkingDir: "/workspace",
      User: "0:0",
      Env: expect.arrayContaining(["HTTPS_PROXY=http://192.0.2.1:3128"]),
      HostConfig: { CapDrop: ["ALL"], ReadonlyRootfs: true, NetworkMode: "isolated-network", SecurityOpt: ["no-new-privileges"] },
    });
    const shim = await readFile(join(run, "steps", execution, SHIM_FILES.start), "utf8");
    expect(JSON.parse(shim)).toMatchObject({ main: true, agent: "claude", seconds: 1800 });
    // Only what came after the last look is read again.
    const spool = join(run, "steps", execution, SHIM_FILES.spool);
    const event = (number: number) => `${JSON.stringify({ number, at: 1, is: "log_limit", text: "é" })}\n`;
    const numbers = async (from: number) => (await Array.fromAsync(files.spool(execution, from))).map(({ number }) => number);
    await writeFile(spool, event(1) + event(2) + event(3));
    expect(await numbers(0)).toEqual([1, 2, 3]);
    expect(await numbers(2)).toEqual([3]);
    await writeFile(spool, "x".repeat(Buffer.byteLength(event(1) + event(2)) - 1) + "\n" + event(3) + event(4));
    expect(await numbers(2)).toEqual([3, 4]);
    expect(await numbers(3)).toEqual([4]);
    await writeFile(spool, event(1) + event(2) + event(3) + event(4));
    expect(await numbers(1)).toEqual([2, 3, 4]);
    const workspace = join(run, "main", "private", conversation, "workspace");
    await writeFile(join(workspace, "keep"), "private");
    const next = id<"execution">().parse(Bun.randomUUIDv7());
    await files.removeRun(execution);
    await files.prepare("claude", { ...spec, execution: next }, next, false);
    expect(await readFile(join(workspace, "keep"), "utf8")).toBe("private");
    expect(launchSpec.safeParse({ ...spec, agent: { ...spec.agent, agent: "agy" } }).success).toBe(true);
    for (const change of [
      { files: { from: Bun.randomUUIDv7(), siblings: {} } },
      { login: { ...login, folder: loginPath(signIn) } },
      { env: { HOME: "/elsewhere" } },
      { agent: { ...spec.agent, agent: "unknown" } },
      { run: Bun.randomUUIDv7() },
      { tools: [{ tool: "gh", id: Bun.randomUUIDv7(), folder: `${Bun.randomUUIDv7()}/${Bun.randomUUIDv7()}` }] },
    ])
      expect(launchSpec.safeParse({ ...spec, ...change }).success).toBe(false);
    await files.removeConversation("claude", conversation);
    await expect(stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(join(home, login.folder))).isDirectory()).toBe(true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
