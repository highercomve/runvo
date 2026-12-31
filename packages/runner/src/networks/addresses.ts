import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { BlockList, isIP, isIPv4 } from "node:net";

export const readInterval = 10 * 60 * 1000;
export const maxAge = 24 * 60 * 60 * 1000;

const nonPublic = new BlockList();

for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  nonPublic.addSubnet(address, prefix);

export function isPublicIPv4(address: string): boolean {
  return isIPv4(address) && !nonPublic.check(address, "ipv4");
}

/**
 * What a small ordinary file holds. The Tailscale container writes it and isn't trusted: no links,
 * no pipes, nothing big.
 */
function readSmallFile(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const buffer = Buffer.alloc(4097);
    if (!fstatSync(fd).isFile()) return undefined;
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    return size < buffer.length ? buffer.toString("utf8", 0, size) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Reads the outside-address snapshot written by Tailscale. Anything missing, stale, or non-public
 * returns undefined.
 */
export function readOutsideFile(file: string, now: () => number): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readSmallFile(file) ?? "");
  } catch {
    return undefined;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("addresses" in parsed) ||
    !("readAt" in parsed)
  )
    return undefined;
  const { addresses, readAt } = parsed as { addresses: unknown; readAt: unknown };
  if (typeof readAt !== "number" || !Number.isFinite(readAt)) return undefined;
  const age = now() - readAt;
  if (age < -readInterval || age > maxAge) return undefined;
  if (
    !Array.isArray(addresses) ||
    !addresses.every((address) => typeof address === "string" && isPublicIPv4(address))
  )
    return undefined;
  return [...new Set(addresses)].sort();
}

type Snapshot = { addresses: string[]; readAt: number };
type Docker = (path: string, method?: string, body?: object) => Promise<Response>;

export function addressInventory(
  now: () => number,
  read: () => Promise<string[]>,
  save: (snapshot: Snapshot) => void,
  snapshot?: Snapshot,
) {
  let attempted = -Infinity;
  return async (refresh = true) => {
    const time = now();
    if (refresh && time - attempted >= readInterval) {
      attempted = time;
      const addresses = await read().catch(() => undefined);
      if (
        Array.isArray(addresses) &&
        addresses.length &&
        addresses.every((address) => typeof address === "string" && isIP(address))
      ) {
        const ipv4 = [...new Set(addresses.filter(isIPv4))].sort();
        if (ipv4.length) {
          snapshot = { addresses: ipv4, readAt: now() };
          save(snapshot);
        }
      }
    }
    if (!snapshot || now() - snapshot.readAt > maxAge) return;
    const ipv4 = snapshot.addresses.filter(isIPv4);
    if (ipv4.length) return ipv4;
  };
}

// In the host network namespace proc exposes the host's IPv4 addresses.
const readProc = String.raw`
import { readFile } from "node:fs/promises";
const timeout = setTimeout(() => process.exit(1), 10000);
const fib = await readFile("/proc/net/fib_trie", "utf8");
const ipv4 = Array.from(fib.matchAll(/\|-- ([0-9.]+)\s+\/32 host LOCAL/g), ([, ip]) => ip);
console.log(JSON.stringify([...new Set(ipv4)]));
clearTimeout(timeout);
`;

export function hostAddressReader(docker: Docker, labels: Record<string, string>, image?: string) {
  const readerLabels = { ...labels, "runvo-address-reader": "true" };
  async function remove(container: string) {
    const reply = await docker(`/containers/${container}?force=true`, "DELETE");
    if (!reply.ok && reply.status !== 404)
      throw new Error("Docker could not remove the host address reader");
  }

  async function json<T>(reply: Response): Promise<T> {
    if (!reply.ok) throw new Error("Docker could not read host addresses");
    return reply.json();
  }

  async function sweep() {
    const label = Object.entries(readerLabels).map(([key, value]) => `${key}=${value}`);
    const filters = encodeURIComponent(JSON.stringify({ label }));
    const containers = await json<{ Id: string; Labels: Record<string, string> }[]>(
      await docker(`/containers/json?all=true&filters=${filters}`),
    );
    for (const container of containers) {
      if (Object.entries(readerLabels).every(([key, value]) => container.Labels[key] === value))
        await remove(container.Id);
    }
  }
  return {
    sweep,
    async read(): Promise<string[]> {
      await sweep();
      if (!image) throw new Error("The host address reader image is missing");
      const { Id: imageId, Config } = await json<{
        Id: string;
        Config: { Volumes?: Record<string, unknown> | null };
      }>(await docker(`/images/${encodeURIComponent(image)}/json`));
      if (Object.keys(Config.Volumes ?? {}).length)
        throw new Error("The host address reader image declares volumes");
      const { Id } = await json<{ Id: string }>(
        await docker("/containers/create", "POST", {
          Image: imageId,
          Entrypoint: ["bun", "-e", readProc],
          Cmd: [],
          User: "1000:1000",
          Labels: readerLabels,
          Tty: true,
          Healthcheck: { Test: ["NONE"] },
          HostConfig: {
            NetworkMode: "host",
            ReadonlyRootfs: true,
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges"],
            LogConfig: { Type: "local" },
          },
        }),
      );
      try {
        if (!(await docker(`/containers/${Id}/start`, "POST")).ok)
          throw new Error("Docker could not start the host address reader");
        const { StatusCode } = await json<{ StatusCode: number }>(
          await docker(`/containers/${Id}/wait`, "POST"),
        );
        if (StatusCode !== 0)
          throw new Error("The host address reader could not read the addresses");
        return await json<string[]>(await docker(`/containers/${Id}/logs?stdout=true`));
      } finally {
        await remove(Id);
      }
    },
  };
}
