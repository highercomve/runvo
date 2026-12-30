import { Database } from "bun:sqlite";
import { randomInt, randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { dirname, join } from "node:path";
import { type ExecutionId, reached } from "@runvo/core";
import { LABEL, PROXY_PORT, type ProxyRule, type ProxyRules, proxyRule } from "@runvo/protocol";
import type { Networks, RunnerSettings } from "../interfaces";
import { addressInventory, hostAddressReader, readInterval, readOutsideFile } from "./addresses";

export function connectProxy(socket: string): ProxyRules {
  async function request(path: string, method: string, rule?: ProxyRule) {
    const response = await fetch(`http://localhost/rules${path}`, {
      unix: socket,
      method,
      headers: { "Content-Type": "application/json" },
      body: rule && JSON.stringify(rule),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Proxy rules request failed (${response.status})`);
    return response;
  }

  return {
    async set(rule) {
      await request("", "PUT", rule);
    },
    async remove(id) {
      await request(`/${encodeURIComponent(id)}`, "DELETE");
    },
    async list() {
      return proxyRule.array().parse(await (await request("", "GET")).json());
    },
  };
}

type Row = {
  execution: ExecutionId;
  name: string;
  subnet: string;
  absent: number | null;
  dockerId: string | null;
  hosts: string;
};

type DockerNetwork = { Name: string; Id: string; Labels: Record<string, string> };
type Endpoint = { NetworkID: string; IPAddress: string };

type ProxyContainer = {
  Id: string;
  State: { Running: boolean };
  Config: { Labels: Record<string, string> };
  NetworkSettings: { Networks: Record<string, Endpoint> };
};

function gateway(subnet: string, offset: number): string {
  const suffix = subnet.lastIndexOf(".") + 1;
  return subnet.slice(0, suffix) + (Number(subnet.slice(suffix, -3)) + offset);
}

export function makeNetworks(
  settings: RunnerSettings,
  proxy: ProxyRules,
  now: () => number = Date.now,
  outsideFile?: string,
): Networks {
  const db = new Database(join(dirname(settings.database), "networks.db"), { strict: true });
  db.exec(`PRAGMA locking_mode = EXCLUSIVE;
    PRAGMA synchronous = FULL;
    BEGIN EXCLUSIVE;
    CREATE TABLE IF NOT EXISTS execution_networks (
      execution TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, subnet TEXT NOT NULL UNIQUE,
      absent INTEGER, dockerId TEXT, hosts TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS host_addresses (
      slot INTEGER PRIMARY KEY CHECK (slot = 1), addresses TEXT NOT NULL, readAt INTEGER NOT NULL
    );
    COMMIT`);
  const rows = db.query<Row, []>("SELECT * FROM execution_networks");
  const find = db.query<Row, [ExecutionId]>("SELECT * FROM execution_networks WHERE execution = ?");
  const forget = db.query("DELETE FROM execution_networks WHERE execution = ?");
  const markAbsent = db.query("UPDATE execution_networks SET absent = ? WHERE execution = ?");
  const markPresent = db.query(
    "UPDATE execution_networks SET dockerId = ?, absent = NULL WHERE execution = ?",
  );
  const reserve = db.query(
    "INSERT INTO execution_networks (execution, name, subnet, hosts) VALUES (?, ?, ?, ?)",
  );
  const changeSubnet = db.query("UPDATE execution_networks SET subnet = ? WHERE execution = ?");
  const cached = db
    .query<{ addresses: string; readAt: number }, []>(
      "SELECT addresses, readAt FROM host_addresses",
    )
    .get();
  const save = db.query(
    "INSERT OR REPLACE INTO host_addresses (slot, addresses, readAt) VALUES (1, ?, ?)",
  );
  const labels = {
    ...settings.labels,
    [LABEL.installation]: settings.installation,
    [LABEL.role]: "execution",
  };
  const reader = hostAddressReader(docker, labels, settings.helperImage);
  const inventory = addressInventory(
    now,
    reader.read,
    ({ addresses, readAt }) => save.run(JSON.stringify(addresses), readAt),
    cached ? { addresses: JSON.parse(cached.addresses), readAt: cached.readAt } : undefined,
  );
  let pending = Promise.resolve();
  let refresh: ReturnType<typeof setInterval> | undefined;

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const result = pending.then(work);
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function docker(path: string, method = "GET", body?: object): Promise<Response> {
    return fetch(`http://localhost${path}`, {
      unix: settings.dockerSocket,
      method,
      headers: { "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  }

  async function checked(response: Response, operation: string): Promise<Response> {
    if (!response.ok) throw new Error(`Docker could not ${operation} (${response.status})`);
    return response;
  }

  async function ownedNetworks(): Promise<DockerNetwork[]> {
    const label = Object.entries(labels).map(([key, value]) => `${key}=${value}`);
    const filters = encodeURIComponent(JSON.stringify({ label }));
    const response = await checked(await docker(`/networks?filters=${filters}`), "list networks");
    const networks: DockerNetwork[] = await response.json();
    return networks.filter((network) =>
      Object.entries(labels).every(([key, value]) => network.Labels[key] === value),
    );
  }

  async function proxyContainer(): Promise<ProxyContainer | undefined> {
    const path = `/containers/${encodeURIComponent(settings.proxyContainer)}/json`;
    const response = await docker(path);
    if (response.status === 404) return;
    const container: ProxyContainer = await (await checked(response, "inspect the proxy")).json();
    const required = {
      ...settings.labels,
      [LABEL.installation]: settings.installation,
      [LABEL.role]: "service",
    };
    if (
      !Object.entries(required).every(([key, value]) => container.Config.Labels?.[key] === value)
    ) {
      throw new Error("Docker proxy is outside this installation");
    }
    return container;
  }

  function subnetPool() {
    const used = new Set(rows.all().map((row) => row.subnet));
    return Array.from({ length: 4096 }, (_, index) => {
      return `10.213.${Math.floor(index / 16)}.${(index % 16) * 16}/28`;
    }).filter((subnet) => !used.has(subnet));
  }

  async function createNetwork(execution: ExecutionId, hosts: string): Promise<Row> {
    const name = `runvo-net-${randomUUID()}`;
    let reserved = false;
    const pool = subnetPool();
    while (pool.length) {
      const [subnet] = pool.splice(randomInt(pool.length), 1);
      if (!subnet) break;
      if (reserved) changeSubnet.run(subnet, execution);
      else reserve.run(execution, name, subnet, hosts);
      reserved = true;
      reached("runner.before_network");
      const response = await docker("/networks/create", "POST", {
        Name: name,
        Driver: "bridge",
        Internal: true,
        EnableIPv6: false,
        IPAM: { Config: [{ Subnet: subnet }] },
        Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
        Labels: labels,
      });
      if (!response.ok && (await response.text()).includes("Pool overlaps with other one"))
        continue;
      const { Id }: { Id: string } = await (
        await checked(response, "create an execution network")
      ).json();
      reached("runner.network_made");
      markPresent.run(Id, execution);
      return { execution, name, subnet, absent: null, dockerId: Id, hosts };
    }
    throw new Error("No execution network subnets available");
  }

  function currentOutside(): string[] | undefined {
    const manual = settings.outsideAddresses;
    const detected = outsideFile ? readOutsideFile(outsideFile, now) : undefined;
    if (manual === undefined && detected === undefined) return undefined;
    return [...new Set([...(manual ?? []), ...(detected ?? [])].filter(isIPv4))].sort();
  }

  function rule(row: Row, id: string, addresses: string[] | undefined): ProxyRule {
    const outside = currentOutside();
    const hosts =
      addresses && outside !== undefined ? proxyRule.shape.hosts.parse(JSON.parse(row.hosts)) : [];
    const never = [
      ...new Set([...(addresses ?? []), ...(outside ?? []), gateway(row.subnet, 1)].filter(isIPv4)),
    ].sort();
    return { network: id, subnet: row.subnet, execution: row.execution, hosts, never };
  }

  async function updateRules(): Promise<string[] | undefined> {
    const addresses = await inventory();
    const current = new Map((await proxy.list()).map((entry) => [entry.network, entry]));
    for (const row of rows.all()) {
      if (!row.dockerId || row.absent !== null || !current.has(row.dockerId)) continue;
      const next = rule(row, row.dockerId, addresses);
      if (JSON.stringify(current.get(row.dockerId)) !== JSON.stringify(next)) await proxy.set(next);
    }
    return addresses;
  }

  function watchAddresses() {
    if (refresh) return;
    refresh = setInterval(() => {
      void serial(async () => {
        if (rows.all().some((row) => row.hosts !== "[]" && row.absent === null))
          await updateRules();
        else {
          clearInterval(refresh);
          refresh = undefined;
        }
      }).catch(() => console.error("Could not refresh the proxy address rules"));
    }, readInterval);
    refresh.unref();
  }

  async function attach(row: Row, id: string, addresses: string[] | undefined) {
    const container = await proxyContainer();
    if (!container) throw new Error("The Docker proxy is missing");
    const address = gateway(row.subnet, 2);
    const endpoint = container.NetworkSettings.Networks[row.name];
    if (!endpoint) {
      await checked(
        await docker(`/networks/${id}/connect`, "POST", {
          Container: container.Id,
          EndpointConfig: { IPAMConfig: { IPv4Address: address } },
        }),
        "connect the proxy",
      );
    } else if (endpoint.NetworkID !== id || endpoint.IPAddress !== address) {
      throw new Error("Docker proxy has an unexpected network address");
    }
    await proxy.set(rule(row, id, addresses));
  }

  async function removeNetwork(network: DockerNetwork, orphan = false): Promise<boolean> {
    const container = await proxyContainer();
    if (orphan) {
      const inspection = await docker(`/networks/${network.Id}`);
      if (inspection.status === 404) return false;
      const { Containers }: { Containers: Record<string, unknown> | null } = await (
        await checked(inspection, "inspect a leftover network")
      ).json();
      if (Object.keys(Containers ?? {}).some((id) => id !== container?.Id)) {
        throw new Error("A network outside the journal is still in use");
      }
    }
    if (container?.State.Running) await proxy.remove(network.Id);
    if (container?.NetworkSettings.Networks[network.Name]?.NetworkID === network.Id) {
      await checked(
        await docker(`/networks/${network.Id}/disconnect`, "POST", {
          Container: container.Id,
          Force: true,
        }),
        "disconnect the proxy",
      );
    }
    const response = await docker(`/networks/${network.Id}`, "DELETE");
    if (response.status === 404) return false;
    await checked(response, "remove an execution network");
    return true;
  }

  async function clean(row: Row, network: DockerNetwork | undefined, now: number) {
    if (network) {
      markPresent.run(network.Id, row.execution);
      if (await removeNetwork(network)) forget.run(row.execution);
      else markAbsent.run(now, row.execution);
      return;
    }
    if (row.dockerId) await proxy.remove(row.dockerId);
    if (row.absent === null) markAbsent.run(now, row.execution);
    else if (now - row.absent >= readInterval) forget.run(row.execution);
  }

  return {
    make(execution, hosts) {
      return serial(async () => {
        const previous = find.get(execution);
        const savedHosts = previous?.hosts ?? JSON.stringify(hosts);
        if (savedHosts !== "[]" && currentOutside() === undefined) {
          throw new Error(
            "Runvo doesn't know this computer's outside address yet. Run ./start again or enter it.",
          );
        }
        const addresses =
          savedHosts !== "[]" || refresh ? await updateRules() : await inventory(false);
        if (savedHosts !== "[]" && !addresses)
          throw new Error("The host address list is missing or older than one day");
        const row = previous ?? (await createNetwork(execution, savedHosts));
        const id = previous
          ? (await ownedNetworks()).find(({ Name }) => Name === row.name)?.Id
          : row.dockerId;
        if (!id) throw new Error("The execution network is missing");
        markPresent.run(id, execution);
        await attach(row, id, addresses);
        if (savedHosts !== "[]") watchAddresses();
        return {
          name: row.name,
          ...(savedHosts !== "[]" && { proxy: `http://${gateway(row.subnet, 2)}:${PROXY_PORT}` }),
        };
      });
    },
    remove(execution) {
      return serial(async () => {
        const row = find.get(execution);
        if (!row) return;
        await clean(
          row,
          (await ownedNetworks()).find(({ Name }) => Name === row.name),
          now(),
        );
      });
    },
    restore(alive) {
      return serial(async () => {
        const errors: unknown[] = [];
        async function attempt(work: () => Promise<void>) {
          try {
            await work();
          } catch (error) {
            errors.push(error);
          }
        }
        const networks = new Map((await ownedNetworks()).map((network) => [network.Name, network]));
        const journal = rows.all();
        const running = new Set(alive);
        const live = journal.filter((row) => running.has(row.execution));
        if (live.length !== running.size)
          errors.push(new Error("An active execution is missing from the network journal"));
        const needsAddresses = live.some(
          (row) => row.hosts !== "[]" && currentOutside() !== undefined,
        );
        const addresses = await inventory(needsAddresses);
        const liveRules = new Set<string>();
        for (const row of live) {
          const network = networks.get(row.name);
          networks.delete(row.name);
          await attempt(async () => {
            if (!network) throw new Error("An active execution network is missing");
            liveRules.add(network.Id);
            markPresent.run(network.Id, row.execution);
            await attach(row, network.Id, addresses);
          });
        }
        if (needsAddresses) watchAddresses();
        const time = now();
        for (const row of journal) {
          if (running.has(row.execution)) continue;
          const network = networks.get(row.name);
          networks.delete(row.name);
          await attempt(() => clean(row, network, time));
        }
        for (const network of networks.values())
          await attempt(async () => {
            await removeNetwork(network, true);
          });
        await attempt(async () => {
          for (const rule of await proxy.list()) {
            if (!liveRules.has(rule.network)) await attempt(() => proxy.remove(rule.network));
          }
        });
        await attempt(reader.sweep);
        if (errors.length)
          throw new AggregateError(errors, "Could not restore all execution networks");
      });
    },
  };
}
