import { expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { id, onPoint } from "@runvo/core";
import { fakeProxy } from "@runvo/fakes";
import { maxAge, readInterval } from "./addresses";
import { connectProxy, makeNetworks } from "./index";

const dockerTest = process.env.RUNVO_DOCKER === "1" ? test : test.skip;
const executionId = id<"execution">();

async function docker(...args: string[]): Promise<string> {
  const job = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(30_000) });
  const [code, out, error] = await Promise.all([job.exited, new Response(job.stdout).text(), new Response(job.stderr).text()]);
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
    const labels = ["--filter", "label=runvo-test=R7", "--filter", `label=runvo.installation=${installation}`];
    const listing = (...filters: string[]) => docker("network", "ls", "-q", "--no-trunc", ...labels, ...filters);
    const executions = () => listing("--filter", "label=runvo.role=execution");
    const name = `runvo-r7-proxy-${installation}`;
    let proxyContainer: string | undefined;
    try {
      const serviceNetwork = await docker("network", "create", "--internal", "--label=runvo-test=R7", `--label=runvo.installation=${installation}`, "--label=runvo.role=service", name);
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
        "harnessnitor-m0",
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
        helperImage: "harnessnitor-m0",
        outsideAddresses: ["192.0.2.55"],
      };
      const proxy = fakeProxy();
      let time = 0;
      const now = () => time;
      const networks = makeNetworks(settings, proxy, now);
      const lost = executionId.parse(Bun.randomUUIDv7());
      onPoint((point) => {
        if (point === "runner.network_made") throw new Error("reply lost");
      });
      await expect(networks.make(lost, [])).rejects.toThrow("reply lost");
      onPoint(() => {});
      expect((await executions()).split("\n")).toHaveLength(1);
      const alive = Array.from({ length: 49 }, () => executionId.parse(Bun.randomUUIDv7()));
      const [publicStep, listedStep, ...closed] = alive;
      if (!publicStep || !listedStep) throw new Error("Missing test executions");
      await networks.make(publicStep, "any_public");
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
      const restored = makeNetworks(settings, replacement, now);
      await restored.restore(alive);
      const restoredRules = await replacement.list();
      expect(restoredRules).toHaveLength(49);
      const publicRule = restoredRules.find((rule) => rule.execution === publicStep);
      expect(publicRule?.hosts).toBe("any_public");
      expect(publicRule?.never).toContain("192.0.2.55");
      const local = Object.values(networkInterfaces())
        .flat()
        .find((entry) => entry?.family === "IPv4" && !entry.internal);
      if (local) expect(publicRule?.never).toContain(local.address);
      expect(restoredRules.find((rule) => rule.execution === listedStep)?.hosts).toEqual(["example.test"]);
      const failingReader = makeNetworks({ ...settings, helperImage: undefined }, replacement, now);
      time = readInterval;
      await failingReader.make(publicStep, "any_public");
      expect((await replacement.list()).find((rule) => rule.execution === publicStep)?.hosts).toBe("any_public");
      time = maxAge + 1;
      await expect(failingReader.make(publicStep, "any_public")).rejects.toThrow("older than one day");
      expect((await replacement.list()).find((rule) => rule.execution === publicStep)?.hosts).toEqual([]);
      const closedStep = closed[0];
      if (!closedStep) throw new Error("Missing closed execution");
      await expect(failingReader.make(closedStep, [])).resolves.toHaveProperty("name");
      for (const execution of alive) await restored.remove(execution);
      expect(await replacement.list()).toEqual([]);
      expect(await executions()).toBe("");
    } finally {
      onPoint(() => {});
      try {
        if (proxyContainer) await docker("rm", "-f", proxyContainer);
        const remaining = (await listing()).split("\n").filter(Boolean);
        if (remaining.length) await docker("network", "rm", ...remaining);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }
  },
  150_000,
);
