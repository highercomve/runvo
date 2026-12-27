import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { id } from "@runvo/core";
import type { ProxyRule } from "@runvo/protocol";
import { greeting } from "./hello";

function record(body: Buffer): Buffer {
  const header = Buffer.from([22, 3, 3, 0, 0]);
  header.writeUInt16BE(body.length, 3);
  return Buffer.concat([header, body]);
}

function hello(name: string, encrypted = false): Buffer {
  const host = Buffer.from(name);
  const sni = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0]);
  sni.writeUInt16BE(host.length + 5, 2);
  sni.writeUInt16BE(host.length + 3, 4);
  sni.writeUInt16BE(host.length, 7);
  const extensions = Buffer.concat([sni, host, encrypted ? Buffer.from([0xfe, 0x0d, 0, 0]) : Buffer.alloc(0)]);
  const header = Buffer.alloc(4 + 2 + 32 + 7 + 2);
  header[0] = 1;
  header.writeUIntBE(header.length + extensions.length - 4, 1, 3);
  header.set([0, 0, 2, 0x13, 1, 1, 0], 38);
  header.writeUInt16BE(extensions.length, 45);
  return Buffer.concat([header, extensions]);
}

test("reads a TLS hostname across records and refuses an encrypted listed greeting", () => {
  const body = hello("Allowed.Test");
  const first = record(body.subarray(0, 15));
  const second = record(body.subarray(15));
  expect(greeting(first, true)).toBeNull();
  expect(greeting(Buffer.concat([first, second]), true)).toBe("allowed.test");
  expect(greeting(record(hello("allowed.test", true)), true)).toBe("");
  expect(greeting(Buffer.from("GET / HTTP/1.1\r\n"), true)).toBe("");
});

const dockerTest = process.env.RUNVO_DOCKER === "1" ? test : test.skip;

async function docker(...args: string[]): Promise<string> {
  const job = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(30_000) });
  const [code, out, error] = await Promise.all([job.exited, new Response(job.stdout).text(), new Response(job.stderr).text()]);
  if (code !== 0) throw new Error(`Docker ${args[0]} failed (${code}) ${error.trim()}`);
  return out.trim();
}

dockerTest(
  "a step cannot reach the gateway, a neighbour, a private address, or a different TLS name",
  async () => {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
    if (!lan) throw new Error("A LAN address is required for this Docker test");
    const lanService = Bun.serve({ hostname: lan, port: 0, fetch: () => new Response("LAN service") });
    const folder = mkdtempSync(join(tmpdir(), "runvo-r7-proxy-"));
    const holders = join(folder, "holders");
    const socket = join(folder, "proxy.sock");
    const root = resolve(import.meta.dir, "../../..");
    const run = `runvo-r7-${Bun.randomUUIDv7()}`;
    const label = ["--label", "runvo-test=R7", "--label", `runvo-test-run=${run}`];
    const containers: string[] = [];
    const networks: string[] = [];
    const sandbox = ["--pull=never", "--user=1000:1000", "--cap-drop=ALL", "--security-opt=no-new-privileges", ...label];
    try {
      for (let index = 0; index < 2; index++) {
        networks.push(await docker("network", "create", ...label, "--internal", "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated", "--subnet", `10.214.${index}.0/28`, `${run}-${index}`));
      }
      const [stepNetwork, neighborNetwork] = networks;
      if (!stepNetwork || !neighborNetwork) throw new Error("Missing test network");
      const proxy = await docker(
        "run",
        "-d",
        ...sandbox,
        "--network",
        stepNetwork,
        "--ip=10.214.0.2",
        "--add-host=private.test:127.0.0.1",
        "--add-host=gate.test:1.0.0.1",
        "--add-host=public.test:1.1.1.1",
        `--add-host=lan.test:${lan}`,
        "-v",
        `${root}:/work:ro`,
        "-v",
        `${folder}:/run/runvo-proxy`,
        "--entrypoint=bun",
        "harnessnitor-m0",
        "/work/apps/proxy/src/index.ts",
      );
      containers.push(proxy);
      await docker("network", "connect", "--ip", "10.214.1.2", neighborNetwork, proxy);
      const neighbor = await docker(
        "run",
        "-d",
        ...sandbox,
        "--network",
        neighborNetwork,
        "--ip=10.214.1.3",
        "--entrypoint=bun",
        "harnessnitor-m0",
        "-e",
        'Bun.serve({hostname:"0.0.0.0",port:8099,fetch:()=>new Response("ready")})',
      );
      containers.push(neighbor);
      const client = await docker("run", "-d", ...sandbox, "--network", stepNetwork, "-v", `${folder}:/test`, "--entrypoint=bun", "harnessnitor-m0", "-e", "setInterval(() => {}, 1000)");
      containers.push(client);
      for (let retry = 0; retry < 100 && !existsSync(socket); retry++) await Bun.sleep(20);

      const request = (method: string, path = "", rule?: ProxyRule) =>
        fetch(`http://localhost/rules${path}`, {
          unix: socket,
          method,
          headers: { "Content-Type": "application/json" },
          body: rule && JSON.stringify(rule),
          signal: AbortSignal.timeout(3000),
        });
      const clientCode = `
      import { connect } from "node:net";
      const [ip, port, authority, greeting] = process.argv.slice(-4);
      const c = connect(Number(port), ip);
      let replied = false;
      let result = "closed";
      c.setTimeout(1500, () => c.destroy());
      c.on("error", () => {});
      c.on("connect", () => {
        if (authority) c.write("CONNECT " + authority + " HTTP/1.1\\r\\nHost: " + authority + "\\r\\n\\r\\n");
        else { result = "connected"; c.destroy(); }
      });
      c.on("data", (data) => {
        const status = data.toString().split(" ")[1];
        if (!replied && status === "200" && greeting) {
          replied = true;
          result = "greeting closed";
          c.write(Buffer.from(greeting, "hex"));
        } else { result = replied ? "relayed" : status; c.destroy(); }
      });
      c.on("close", () => console.log(result));
    `;
      const probe = (ip: string, port: number, host = "", tls = "", from = client) => docker("exec", from, "bun", "-e", clientCode, "--", ip, String(port), host, tls);

      expect(await probe("10.214.0.2", 3128, "public.test:443")).toBe("403");
      const rule: ProxyRule = {
        network: stepNetwork,
        subnet: "10.214.0.0/28",
        execution: id<"execution">().parse(Bun.randomUUIDv7()),
        hosts: ["private.test", "gate.test", "public.test"],
        never: ["1.0.0.1", lan],
      };
      expect((await request("PUT", "", rule)).status).toBe(204);
      expect(await (await request("GET")).json()).toEqual([rule]);
      expect(await probe("10.214.0.2", 3128, "other.test:443")).toBe("403");
      expect(await probe("10.214.0.2", 3128, "private.test:443")).toBe("403");
      expect(await probe("10.214.0.2", 3128, "gate.test:443")).toBe("403");
      expect(await probe("10.214.0.2", 3128, "public.test:443", record(hello("other.test")).toString("hex"))).toBe("greeting closed");
      expect(await docker("logs", proxy)).toContain('{"host":"public.test","bytes":0,"decision":"refused"}');
      expect(await docker("exec", proxy, "bun", "-e", 'console.log(await fetch("http://10.214.1.3:8099").then(r=>r.text()))')).toBe("ready");
      expect(await probe("10.214.0.1", 3128)).toBe("closed");
      expect(await probe("10.214.1.3", 8099)).toBe("closed");
      expect(await probe("10.214.1.2", 3128)).toBe("closed");
      expect((await request("DELETE", `/${stepNetwork}`)).status).toBe(204);
      expect(await probe("10.214.0.2", 3128, "public.test:443")).toBe("403");
      expect((await request("PUT", "", rule)).status).toBe(204);
      await docker("restart", "-t", "0", proxy);
      let restarted: Response | undefined;
      for (let retry = 0; retry < 100 && !restarted; retry++) {
        restarted = await request("GET").catch(() => undefined);
        if (!restarted) await Bun.sleep(20);
      }
      expect(await restarted?.json()).toEqual([]);
      expect(await probe("10.214.0.2", 3128, "public.test:443")).toBe("403");
      expect((await request("PUT", "", rule)).status).toBe(204);
      expect(await probe("10.214.0.2", 3128, "public.test:443")).toBe("200");
      expect(await (await fetch(lanService.url, { proxy: "", signal: AbortSignal.timeout(3000) })).text()).toBe("LAN service");
      expect((await request("PUT", "", { ...rule, hosts: "any_public" })).status).toBe(204);
      expect(await probe("10.214.0.2", 3128, "lan.test:443")).toBe("403");
      expect(await probe("10.214.0.2", 3128, `lan.test:${lanService.port}`)).toBe("403");
      expect((await request("PUT", "", { ...rule, network: neighborNetwork, subnet: "10.214.1.0/28" })).status).toBe(204);
      await docker(
        "exec",
        "-d",
        client,
        "bun",
        "-e",
        `
        import { connect } from "node:net";
        import { writeFileSync } from "node:fs";
        const sockets = Array.from({ length: 256 }, () => connect(3128, "10.214.0.2"));
        try {
          await Promise.all(sockets.map(c => new Promise((ok, fail) => { c.once("connect", ok); c.once("error", fail); })));
          writeFileSync("/test/holders", "ready");
          await Bun.sleep(8000);
        } finally {
          for (const c of sockets) c.destroy();
        }
      `,
      );
      for (let retry = 0; retry < 100 && !existsSync(holders); retry++) await Bun.sleep(20);
      expect(existsSync(holders)).toBe(true);
      expect(await probe("10.214.0.2", 3128, "public.test:443")).toBe("503");
      expect(await probe("10.214.1.2", 3128, "public.test:443", "", neighbor)).toBe("200");
    } finally {
      lanService.stop(true);
      try {
        if (containers.length) await docker("rm", "-f", ...containers);
        if (networks.length) await docker("network", "rm", ...networks);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }
  },
  150_000,
);
