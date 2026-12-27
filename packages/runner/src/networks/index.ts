import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { type ExecutionId, reached } from "@runvo/core";
import { LABEL, type ProxyRule, type ProxyRules, proxyRule } from "@runvo/protocol";
import type { Networks, RunnerSettings } from "../interfaces";
import { addressInventory, hostAddressReader, readInterval } from "./addresses";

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

type Row = { execution: ExecutionId; name: string; subnet: string; absent: number | null; dockerId: string | null; hosts: string };
type DockerNetwork = { Name: string; Id: string; Labels: Record<string, string> };
type Endpoint = { NetworkID: string; IPAddress: string };
type ProxyContainer = { Id: string; Config: { Labels: Record<string, string> }; NetworkSettings: { Networks: Record<string, Endpoint> } };

function gateway(subnet: string, offset: number): string {
  const suffix = subnet.lastIndexOf(".") + 1;
  return subnet.slice(0, suffix) + (Number(subnet.slice(suffix, -3)) + offset);
}

export function makeNetworks(settings: RunnerSettings, proxy: ProxyRules, now: () => number = Date.now): Networks {
  const db = new Database(settings.database, { create: false, strict: true });
  db.exec(`PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS execution_networks (
      execution TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, subnet TEXT NOT NULL UNIQUE,
      absent INTEGER, dockerId TEXT, hosts TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS host_addresses (
      slot INTEGER PRIMARY KEY CHECK (slot = 1), addresses TEXT NOT NULL, readAt INTEGER NOT NULL
    )`);
  const rows = db.query<Row, []>("SELECT * FROM execution_networks");
  const find = db.query<Row, [ExecutionId]>("SELECT * FROM execution_networks WHERE execution = ?");
  const forget = db.query("DELETE FROM execution_networks WHERE execution = ?");
  const markAbsent = db.query("UPDATE execution_networks SET absent = ? WHERE execution = ?");
  const markPresent = db.query("UPDATE execution_networks SET dockerId = ?, absent = NULL WHERE execution = ?");
  const reserve = db.query("INSERT INTO execution_networks (execution, name, subnet, hosts) VALUES (?, ?, ?, ?)");
  const cached = db.query<{ addresses: string; readAt: number }, []>("SELECT addresses, readAt FROM host_addresses").get();
  const save = db.query("INSERT OR REPLACE INTO host_addresses (slot, addresses, readAt) VALUES (1, ?, ?)");
  const labels = { ...settings.labels, [LABEL.installation]: settings.installation, [LABEL.role]: "execution" };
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
    return networks.filter((network) => Object.entries(labels).every(([key, value]) => network.Labels[key] === value));
  }

  async function proxyContainer(): Promise<ProxyContainer> {
    const path = `/containers/${encodeURIComponent(settings.proxyContainer)}/json`;
    const response = await checked(await docker(path), "inspect the proxy");
    const container: ProxyContainer = await response.json();
    const required = { ...settings.labels, [LABEL.installation]: settings.installation, [LABEL.role]: "service" };
    if (!Object.entries(required).every(([key, value]) => container.Config.Labels?.[key] === value)) {
      throw new Error("Docker proxy is outside this installation");
    }
    return container;
  }

  function availableSubnet(): string {
    const used = new Set(rows.all().map((row) => row.subnet));
    for (let index = 0; index < 4096; index++) {
      const subnet = `10.213.${Math.floor(index / 16)}.${(index % 16) * 16}/28`;
      if (!used.has(subnet)) return subnet;
    }
    throw new Error("No execution network subnets available");
  }

  function rule(row: Row, id: string, addresses: string[] | undefined): ProxyRule {
    const hosts = addresses ? proxyRule.shape.hosts.parse(JSON.parse(row.hosts)) : [];
    const never = [...new Set([...(addresses ?? []), ...(settings.outsideAddresses ?? []), gateway(row.subnet, 1)])].sort();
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
        if (rows.all().some((row) => row.hosts !== "[]" && row.absent === null)) await updateRules();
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
    const address = gateway(row.subnet, 2);
    const endpoint = container.NetworkSettings.Networks[row.name];
    if (!endpoint) {
      await checked(await docker(`/networks/${id}/connect`, "POST", { Container: container.Id, EndpointConfig: { IPAMConfig: { IPv4Address: address } } }), "connect the proxy");
    } else if (endpoint.NetworkID !== id || endpoint.IPAddress !== address) {
      throw new Error("Docker proxy has an unexpected network address");
    }
    await proxy.set(rule(row, id, addresses));
  }

  async function removeNetwork(network: DockerNetwork): Promise<boolean> {
    await proxy.remove(network.Id);
    const inspection = await docker(`/networks/${network.Id}`);
    if (inspection.status === 404) return false;
    const { Containers }: { Containers: Record<string, unknown> | null } = await (await checked(inspection, "inspect an execution network")).json();
    if (Containers && Object.keys(Containers).length > 0) {
      const container = await proxyContainer();
      if (Object.hasOwn(Containers, container.Id)) {
        await checked(await docker(`/networks/${network.Id}/disconnect`, "POST", { Container: container.Id }), "disconnect the proxy");
      }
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
        let row = find.get(execution);
        const savedHosts = row?.hosts ?? JSON.stringify(hosts);
        const addresses = savedHosts !== "[]" || refresh ? await updateRules() : await inventory(false);
        if (savedHosts !== "[]" && !addresses) throw new Error("The host address list is missing or older than one day");
        if (!row) {
          const name = `runvo-net-${randomUUID()}`;
          const subnet = availableSubnet();
          reserve.run(execution, name, subnet, savedHosts);
          reached("runner.before_network");
          const response = await checked(
            await docker("/networks/create", "POST", {
              Name: name,
              Driver: "bridge",
              Internal: true,
              EnableIPv6: false,
              IPAM: { Config: [{ Subnet: subnet }] },
              Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
              Labels: labels,
            }),
            "create an execution network",
          );
          const { Id }: { Id: string } = await response.json();
          reached("runner.network_made");
          markPresent.run(Id, execution);
          row = { execution, name, subnet, absent: null, dockerId: Id, hosts: savedHosts };
        }
        const network = (await ownedNetworks()).find(({ Name }) => Name === row?.name);
        if (!network) throw new Error("The execution network is missing");
        markPresent.run(network.Id, execution);
        await attach(row, network.Id, addresses);
        if (savedHosts !== "[]") watchAddresses();
        return { name: row.name };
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
        await reader.sweep();
        const networks = new Map((await ownedNetworks()).map((network) => [network.Name, network]));
        const journal = rows.all();
        const running = new Set(alive);
        const needsAddresses = journal.some((row) => row.hosts !== "[]" && running.has(row.execution));
        const addresses = await inventory(needsAddresses);
        const liveRules = new Set(journal.filter((row) => running.has(row.execution)).map((row) => networks.get(row.name)?.Id));
        for (const rule of await proxy.list()) {
          if (!liveRules.has(rule.network)) await proxy.remove(rule.network);
        }
        const time = now();
        let missing = false;
        for (const row of journal) {
          const network = networks.get(row.name);
          networks.delete(row.name);
          if (!running.has(row.execution)) {
            await clean(row, network, time);
          } else if (network) {
            markPresent.run(network.Id, row.execution);
            await attach(row, network.Id, addresses);
          } else {
            missing = true;
          }
        }
        for (const network of networks.values()) await removeNetwork(network);
        if (needsAddresses) watchAddresses();
        if (missing) throw new Error("An active execution network is missing");
      });
    },
  };
}
