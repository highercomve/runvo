import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id } from "@runvo/core";
import { explainerHosts, launchSpec } from "@runvo/protocol";
import { makeStepFiles } from "../files";
import { agentFiles, loginPath } from "./agent-files";
import { template } from "./containers";
import { openDocker, withContainer } from "./docker";

function helperCandidate(kind: "explainer" | "learner") {
  return {
    execution: Bun.randomUUIDv7(),
    owner: "explainer",
    epoch: 0,
    startKey: "start",
    generation: 1,
    kind,
    image: "agent",
    login: { id: Bun.randomUUIDv7(), folder: "login" },
    agent: {
      agent: "claude",
      explainer: true,
      ...(kind === "learner" && { learner: true }),
      permissions: "allow",
      callLimit: 50,
    },
    env: {},
    tools: [],
    hosts: explainerHosts("claude"),
    secrets: [],
    files: { from: kind === "learner" ? "none" : "empty", siblings: {} },
    limits: { seconds: 600, cpu: 1, memoryMb: 2048, diskMb: 2000, logMb: 1 },
  };
}

test.each(["explainer", "learner"] as const)(
  "the %s launch admits only isolated Claude or Codex with provider egress",
  (kind) => {
    const candidate = helperCandidate(kind);
    const spec = launchSpec.parse(candidate);
    expect(template(spec, "provider", [], {})).toMatchObject({
      User: "0:0",
      Entrypoint: null,
      HostConfig: { NetworkMode: "provider", ReadonlyRootfs: true },
    });
    for (const bad of [
      ...(kind === "learner"
        ? [
            { files: { from: "empty", siblings: {} } },
            { files: { from: Bun.randomUUIDv7(), siblings: {} } },
          ]
        : []),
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
  },
);

for (const insideDocker of [false, true]) {
  test.skipIf(insideDocker && process.env.RUNVO_DOCKER !== "1")(
    insideDocker
      ? "Docker gives the learner no project workspace"
      : "the learner prepares only an output mount for step files",
    async () => {
      const spec = launchSpec.parse(helperCandidate("learner"));
      const root = await mkdtemp(join(tmpdir(), "runvo-learner-mounts-"));
      const volume = `runvo-learner-${spec.execution}`;
      const labels = { "runvo.test": volume };
      try {
        const files = makeStepFiles(
          {
            installation: volume,
            dockerSocket: "",
            database: "",
            filesFolder: root,
            filesVolume: volume,
            proxySocket: "",
            proxyContainer: "",
            labels,
            graceSeconds: 0,
          },
          async () => {
            throw new Error("Learner file preparation shouldn't need a helper container.");
          },
        );
        const prepared = await files.prepare(spec, []);
        if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
        const body = template(
          { ...spec, image: "runvo-helper-test" },
          "none",
          prepared.value.mounts,
          labels,
        );
        if (!insideDocker) {
          expect(body.HostConfig.Mounts.map(({ Target }) => Target)).toEqual([
            "/runvo",
            "/tmp",
            "/home/agent",
          ]);
          expect(body.WorkingDir).toBeUndefined();
          return;
        }
        const docker = openDocker("/var/run/docker.sock");
        await docker.ask("POST", "/volumes/create", {
          Name: volume,
          Labels: labels,
          DriverOpts: { type: "none", o: "bind", device: root },
        });
        try {
          // Inspect the actual mount namespace using the normal learner container template.
          const probe =
            'awk \'$5 == "/workspace" || index($5, "/workspace/") == 1 || $5 == "/siblings" || index($5, "/siblings/") == 1 { bad = 1 } END { exit bad }\' /proc/self/mountinfo';
          await withContainer(
            docker,
            { ...body, Entrypoint: ["/bin/sh", "-ec"], Cmd: [probe], Labels: labels },
            async (id) => {
              await docker.ask("POST", `/containers/${id}/start`);
              const { StatusCode } = await docker.ask<{ StatusCode: number }>(
                "POST",
                `/containers/${id}/wait`,
              );
              expect(StatusCode).toBe(0);
            },
          );
        } finally {
          await docker.ask("DELETE", `/volumes/${volume}`);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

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
        agent: {
          homes: { [cli]: { image: "image", homeFolder: home } },
          runFolder: run,
          serverGroup: process.getgid?.() ?? 2000,
        },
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
        expect.objectContaining({
          subpath: `steps/private/${execution}`,
          at: `/home/agent/.${cli}`,
        }),
        expect.objectContaining({ subpath: `steps/${execution}`, at: "/run/runvo-shim" }),
      ]);
      expect((await readdir(join(home, "steps/private", execution))).sort()).toEqual(
        cli === "codex" ? [auth, "log"] : [auth],
      );
      const refreshed = JSON.stringify({ fixture: "updated" });
      await writeFile(join(home, "steps/private", execution, auth), refreshed);
      await agent.keepRenewedLogin(cli, execution, folder);
      expect(await readFile(join(home, folder, auth), "utf8")).toBe(refreshed);
      await writeFile(join(home, folder, auth), JSON.stringify({ fixture: "newer" }));
      await agent.keepRenewedLogin(cli, execution, folder);
      expect(JSON.parse(await readFile(join(home, folder, auth), "utf8"))).toEqual({
        fixture: "newer",
      });
      await agent.removeSession(cli, execution);
      expect(await readdir(join(home, "steps/private"))).toEqual([]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
