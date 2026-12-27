import { isIP } from "node:net";

export const readInterval = 10 * 60 * 1000;
export const maxAge = 24 * 60 * 60 * 1000;

type Snapshot = { addresses: string[]; readAt: number };
type Docker = (path: string, method?: string, body?: object) => Promise<Response>;

export function addressInventory(now: () => number, read: () => Promise<string[]>, save: (snapshot: Snapshot) => void, snapshot?: Snapshot) {
  let attempted = -Infinity;
  return async (refresh = true) => {
    const time = now();
    if (refresh && time - attempted >= readInterval) {
      attempted = time;
      const addresses = await read().catch(() => undefined);
      if (Array.isArray(addresses) && addresses.length && addresses.every((address) => typeof address === "string" && isIP(address))) {
        snapshot = { addresses: [...new Set(addresses)].sort(), readAt: now() };
        save(snapshot);
      }
    }
    return snapshot && now() - snapshot.readAt <= maxAge ? snapshot.addresses : undefined;
  };
}

// In the host network namespace both proc files expose the host's interface addresses.
const readProc = String.raw`
import { readFile } from "node:fs/promises";
const timeout = setTimeout(() => process.exit(1), 10000);
const fib = await readFile("/proc/net/fib_trie", "utf8");
const ipv4 = Array.from(fib.matchAll(/\|-- ([0-9.]+)\s+\/32 host LOCAL/g), ([, ip]) => ip);
let ipv6 = [];
try {
  ipv6 = (await readFile("/proc/net/if_inet6", "utf8")).split("\n").filter(Boolean)
    .map(line => line.slice(0, 32).match(/.{4}/g).join(":"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
console.log(JSON.stringify([...new Set([...ipv4, ...ipv6])]));
clearTimeout(timeout);
`;

export function hostAddressReader(docker: Docker, labels: Record<string, string>, image?: string) {
  const readerLabels = { ...labels, "runvo-address-reader": "true" };
  async function remove(container: string) {
    const reply = await docker(`/containers/${container}?force=true`, "DELETE");
    if (!reply.ok && reply.status !== 404) throw new Error("Docker could not remove the host address reader");
  }
  async function json<T>(reply: Response): Promise<T> {
    if (!reply.ok) throw new Error("Docker could not read host addresses");
    return reply.json();
  }
  async function sweep() {
    const label = Object.entries(readerLabels).map(([key, value]) => `${key}=${value}`);
    const filters = encodeURIComponent(JSON.stringify({ label }));
    const containers = await json<{ Id: string; Labels: Record<string, string> }[]>(await docker(`/containers/json?all=true&filters=${filters}`));
    for (const container of containers) {
      if (Object.entries(readerLabels).every(([key, value]) => container.Labels[key] === value)) await remove(container.Id);
    }
  }
  return {
    sweep,
    async read(): Promise<string[]> {
      await sweep();
      if (!image) throw new Error("The host address reader image is missing");
      const { Id: imageId, Config } = await json<{ Id: string; Config: { Volumes?: Record<string, unknown> | null } }>(await docker(`/images/${encodeURIComponent(image)}/json`));
      if (Object.keys(Config.Volumes ?? {}).length) throw new Error("The host address reader image declares volumes");
      const { Id } = await json<{ Id: string }>(
        await docker("/containers/create", "POST", {
          Image: imageId,
          Entrypoint: ["bun", "-e", readProc],
          Cmd: [],
          User: "1000:1000",
          Labels: readerLabels,
          Tty: true,
          Healthcheck: { Test: ["NONE"] },
          HostConfig: { NetworkMode: "host", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], LogConfig: { Type: "local" } },
        }),
      );
      try {
        if (!(await docker(`/containers/${Id}/start`, "POST")).ok) throw new Error("Docker could not start the host address reader");
        const { StatusCode } = await json<{ StatusCode: number }>(await docker(`/containers/${Id}/wait`, "POST"));
        if (StatusCode !== 0) throw new Error("The host address reader could not read the addresses");
        return await json<string[]>(await docker(`/containers/${Id}/logs?stdout=true`));
      } finally {
        await remove(Id);
      }
    },
  };
}
