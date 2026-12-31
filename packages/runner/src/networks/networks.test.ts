import { expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { id, onPoint } from "@runvo/core";
import { fakeProxy } from "@runvo/fakes";
import { connectProxy, makeNetworks } from "./index";

const dockerTest = process.env.RUNVO_DOCKER === "1" ? test : test.skip;
const executionId = id<"execution">();

test("an unknown outside address refuses egress before touching Docker", async () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-r7-"));
  try {
    const networks = makeNetworks(
      {
        installation: Bun.randomUUIDv7(),
        database: join(folder, "runner.db"),
        dockerSocket: join(folder, "no-docker.sock"),
        proxySocket: join(folder, "proxy.sock"),
        proxyContainer: "none",
        filesFolder: folder,
        filesVolume: "",
        labels: {},
        graceSeconds: 1,
      },
      fakeProxy(),
    );
    await expect(
      networks.make(executionId.parse(Bun.randomUUIDv7()), "any_public"),
    ).rejects.toThrow(
      "Runvo doesn't know this computer's outside address yet. Run ./start again or enter it.",
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

async function docker(...args: string[]): Promise<string> {
  const job = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(args.includes("rm") ? 60_000 : 30_000),
  });
  const [code, out, error] = await Promise.all([
    job.exited,
    new Response(job.stdout).text(),
    new Response(job.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`Docker ${args[0]} failed (${code}) ${error.trim()}`);
  return out.trim();
}

dockerTest(
  "restores rules and cleans 50 isolated networks, including one with a lost create reply",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "runvo-r7-"));
    const installation = Bun.randomUUIDv7();
    const database = join(folder, "runner.db");
    const controlFolder = join(folder, "proxy");
    const socket = join(controlFolder, "proxy.sock");
    const root = resolve(import.meta.dir, "../../../..");
    mkdirSync(controlFolder);
    closeSync(openSync(database, "wx"));
    const labels = [
      "--filter",
      "label=runvo-test=R7",
      "--filter",
      `label=runvo.installation=${installation}`,
    ];
    const listing = (...filters: string[]) =>
      docker("network", "ls", "-q", "--no-trunc", ...labels, ...filters);
    const executions = () => listing("--filter", "label=runvo.role=execution");
    const name = `runvo-r7-proxy-${installation}`;
    let proxyContainer: string | undefined;
    let foreignNetwork: string | undefined;
    const errors: unknown[] = [];
    try {
      // Another installation on this computer may have networks in one part of the range.
      // Runs that are active hold small networks anywhere in it, so smaller and smaller parts are
      // tried.
      const parts = [17, 18, 19, 20, 21, 22, 23, 24].flatMap((bits) =>
        Array.from(
          { length: 2 ** (bits - 16) },
          (_, part) => `10.213.${part * 2 ** (24 - bits)}.0/${bits}`,
        ).reverse(),
      );
      for (const subnet of parts) {
        const theirs = [
          "--label=runvo-test=R7",
          `--label=runvo.installation=${Bun.randomUUIDv7()}`,
          "--label=runvo.role=execution",
        ];
        foreignNetwork = await docker(
          "network",
          "create",
          "--internal",
          "--subnet",
          subnet,
          ...theirs,
          `${name}-foreign`,
        ).catch(() => undefined);
        if (foreignNetwork) break;
      }
      if (!foreignNetwork) throw new Error("No part of the range is free.");
      const serviceNetwork = await docker(
        "network",
        "create",
        "--internal",
        "--label=runvo-test=R7",
        `--label=runvo.installation=${installation}`,
        "--label=runvo.role=service",
        name,
      );
      proxyContainer = await docker(
        "run",
        "-d",
        "--pull=never",
        "--network",
        serviceNetwork,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--label=runvo-test=R7",
        `--label=runvo.installation=${installation}`,
        "--label=runvo.role=service",
        "--user=1000:1000",
        "--name",
        name,
        "--entrypoint",
        "bun",
        "-v",
        `${controlFolder}:/run/runvo-proxy`,
        "-v",
        `${root}:/work:ro`,
        "runvo-helper-test",
        "/work/apps/proxy/src/index.ts",
      );
      const settings = {
        installation,
        database,
        proxyContainer,
        dockerSocket: "/var/run/docker.sock",
        proxySocket: socket,
        filesFolder: folder,
        filesVolume: "",
        labels: { "runvo-test": "R7" },
        graceSeconds: 1,
        helperImage: "runvo-helper-test",
        outsideAddresses: ["192.0.2.55"],
      };
      const proxy = fakeProxy();
      const networks = makeNetworks(settings, proxy);
      const lost = executionId.parse(Bun.randomUUIDv7());
      onPoint((point) => {
        if (point === "runner.network_made") throw new Error("reply lost");
      });
      await expect(networks.make(lost, [])).rejects.toThrow("reply lost");
      onPoint(() => {});
      const lostNetwork = await executions();
      expect(lostNetwork.split("\n")).toHaveLength(1);
      const alive = Array.from({ length: 49 }, () => executionId.parse(Bun.randomUUIDv7()));
      const [publicStep, listedStep, ...closed] = alive;
      if (!publicStep || !listedStep) throw new Error("Missing test executions");
      const first = await networks.make(publicStep, "any_public");
      // A step that may reach something is told where its way out is.
      expect(first.proxy).toMatch(/^http:\/\/10\.213\.\d+\.\d+:3128$/);
      const inspection = JSON.parse(
        await docker("network", "inspect", "--format", "{{json .}}", first.name),
      );
      expect(inspection.Internal).toBe(true);
      expect(inspection.Options["com.docker.network.bridge.gateway_mode_ipv4"]).toBe("isolated");
      await networks.make(listedStep, ["example.test"]);
      for (const execution of closed) await networks.make(execution, []);
      expect((await executions()).split("\n")).toHaveLength(50);
      expect(proxy.rules.size).toBe(49);
      const replacement = connectProxy(socket);
      for (const rule of proxy.rules.values()) await replacement.set(rule);
      await docker("restart", "-t", "0", proxyContainer);
      let restarted: Awaited<ReturnType<typeof replacement.list>> | undefined;
      for (let retry = 0; retry < 100 && !restarted; retry++) {
        restarted = await replacement.list().catch(() => undefined);
        if (!restarted) await Bun.sleep(20);
      }
      expect(restarted).toEqual([]);
      Object.assign(proxy, replacement, {
        async remove(network: string) {
          if (network === lostNetwork) throw new Error("Cleanup unavailable");
          await replacement.remove(network);
        },
      });
      const restored = networks;
      await expect(restored.restore(alive)).rejects.toThrow(
        "Could not restore all execution networks",
      );
      const restoredRules = await replacement.list();
      expect(restoredRules).toHaveLength(49);
      Object.assign(proxy, replacement);
      await restored.restore(alive);
      const publicRule = restoredRules.find((rule) => rule.execution === publicStep);
      expect(publicRule?.hosts).toBe("any_public");
      expect(publicRule?.never).toContain("192.0.2.55");
      const local = Object.values(networkInterfaces())
        .flat()
        .find((entry) => entry?.family === "IPv4" && !entry.internal);
      if (local) expect(publicRule?.never).toContain(local.address);
      expect(restoredRules.find((rule) => rule.execution === listedStep)?.hosts).toEqual([
        "example.test",
      ]);
      const last = alive.at(-1);
      if (!last) throw new Error("Missing last execution");
      for (const execution of alive.slice(0, -1)) await restored.remove(execution);
      await docker("stop", "-t", "0", proxyContainer);
      await restored.remove(last);
      await docker("start", proxyContainer);
      expect(await executions()).toBe("");
      expect(await docker("network", "inspect", "--format", "{{.Id}}", foreignNetwork)).toBe(
        foreignNetwork,
      );
    } catch (error) {
      errors.push(error);
    } finally {
      onPoint(() => {});
      try {
        if (proxyContainer)
          await docker("rm", "-f", proxyContainer).catch((error) => errors.push(error));
        const remaining = (await listing()).split("\n").filter(Boolean);
        if (remaining.length)
          await docker("network", "rm", ...remaining).catch((error) => errors.push(error));
      } catch (error) {
        errors.push(error);
      }
      if (foreignNetwork)
        await docker("network", "rm", foreignNetwork).catch((error) => errors.push(error));
      try {
        rmSync(folder, { recursive: true, force: true });
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  },
  180_000,
);
