import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id } from "@runvo/core";
import { explainerHosts, launchSpec } from "@runvo/protocol";
import { agentFiles, loginPath } from "./agent-files";
import { template } from "./containers";

test.each(["explainer", "learner"] as const)("the %s launch admits only isolated Claude or Codex with provider egress", (kind) => {
  const candidate = {
    execution: Bun.randomUUIDv7(),
    owner: "explainer",
    epoch: 0,
    startKey: "start",
    generation: 1,
    kind,
    image: "agent",
    login: { id: Bun.randomUUIDv7(), folder: "login" },
    agent: { agent: "claude", explainer: true, ...(kind === "learner" && { learner: true }), permissions: "allow", callLimit: 50 },
    env: {},
    tools: [],
    hosts: explainerHosts("claude"),
    secrets: [],
    files: { from: kind === "learner" ? "none" : "empty", siblings: {} },
    limits: { seconds: 600, cpu: 1, memoryMb: 2048, diskMb: 2000, logMb: 1 },
  };
  const spec = launchSpec.parse(candidate);
  expect(template(spec, "provider", [], {})).toMatchObject({ User: "0:0", Entrypoint: null, HostConfig: { NetworkMode: "provider", ReadonlyRootfs: true } });
  for (const bad of [
    ...(kind === "learner" ? [{ files: { from: "empty", siblings: {} } }, { files: { from: Bun.randomUUIDv7(), siblings: {} } }] : []),
    { hosts: "any_public" },
    { hosts: ["api.anthropic.com", "example.org"] },
    { agent: { ...candidate.agent, agent: "agy" } },
    { agent: { ...candidate.agent, remember: true } },
    { files: { from: "empty", goOnWith: Bun.randomUUIDv7(), siblings: {} } },
    { limits: { ...candidate.limits, seconds: 601 } },
    { env: { MANUAL: "value" } },
  ]) {
    expect(launchSpec.safeParse({ ...candidate, ...bad }).success).toBe(false);
  }
});

test("the explainer CLI home has its own copy of the login and none of the previous CLI files", async () => {
  const root = await mkdtemp(join(tmpdir(), "runvo-explainer-"));
  try {
    for (const [cli, auth] of [
      ["claude", ".credentials.json"],
      ["codex", "auth.json"],
    ] as const) {
      const home = join(root, cli);
      const run = join(root, `run-${cli}`);
      const execution = id<"execution">().parse(Bun.randomUUIDv7());
      const folder = loginPath(id<"execution">().parse(Bun.randomUUIDv7()));
      await mkdir(join(home, folder), { recursive: true });
      await mkdir(run);
      await writeFile(join(home, folder, auth), "{}");
      await writeFile(join(home, folder, "config.toml"), "settings from a normal session");
      const settings = {
        installation: "test",
        dockerSocket: "",
        database: "",
        filesFolder: root,
        filesVolume: "",
        proxySocket: "",
        proxyContainer: "",
        labels: {},
        graceSeconds: 0,
        agent: { homes: { [cli]: { image: "image", homeFolder: home } }, runFolder: run, serverGroup: process.getgid?.() ?? 2000 },
      };
      const agent = agentFiles(settings);
      if (!agent) throw new Error("missing agent configuration");
      const spec = launchSpec.parse({
        execution,
        owner: "explainer",
        epoch: 0,
        startKey: "start",
        generation: 1,
        kind: "explainer",
        image: "agent",
        login: { id: Bun.randomUUIDv7(), folder },
        agent: { agent: cli, explainer: true, permissions: "allow", callLimit: 50 },
        env: {},
        tools: [],
        hosts: explainerHosts(cli),
        secrets: [],
        files: { from: "empty", siblings: {} },
        limits: { seconds: 600, cpu: 1, memoryMb: 2048, diskMb: 2000, logMb: 1 },
      });
      expect(await agent.prepare(cli, spec, execution, false)).toEqual([
        expect.objectContaining({ subpath: `steps/private/${execution}`, at: `/home/agent/.${cli}` }),
        expect.objectContaining({ subpath: `steps/${execution}`, at: "/run/runvo-shim" }),
      ]);
      expect((await readdir(join(home, "steps/private", execution))).sort()).toEqual(cli === "codex" ? [auth, "log"] : [auth]);
      const refreshed = JSON.stringify({ fixture: "updated" });
      await writeFile(join(home, "steps/private", execution, auth), refreshed);
      await agent.keepRenewedLogin(cli, execution, folder);
      expect(await readFile(join(home, folder, auth), "utf8")).toBe(refreshed);
      await writeFile(join(home, folder, auth), JSON.stringify({ fixture: "newer" }));
      await agent.keepRenewedLogin(cli, execution, folder);
      expect(JSON.parse(await readFile(join(home, folder, auth), "utf8"))).toEqual({ fixture: "newer" });
      await agent.removeSession(cli, execution);
      expect(await readdir(join(home, "steps/private"))).toEqual([]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
