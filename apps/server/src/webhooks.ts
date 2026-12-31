import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { Webhooks } from "@runvo/ports";
import type { At } from "./web";

const ownNetwork = new BlockList();

for (const [ip, bits] of [
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  ownNetwork.addSubnet(ip, bits);
}
ownNetwork.addAddress("::1", "ipv6");
ownNetwork.addSubnet("fc00::", 7, "ipv6");
ownNetwork.addSubnet("fe80::", 10, "ipv6");

const reserved = new BlockList();

for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  reserved.addSubnet(ip, bits);
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$|\.$/g, "");
const portOf = (url: URL) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

function ipOf(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const normal = hostOf(new URL(`http://[${ip}]`));
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(normal);
  if (!mapped?.[1] || !mapped[2]) return normal;
  const left = Number.parseInt(mapped[1], 16);
  const right = Number.parseInt(mapped[2], 16);
  return [left >> 8, left & 255, right >> 8, right & 255].join(".");
}

async function resolve(host: string) {
  return isIP(host)
    ? [ipOf(host)]
    : (await lookup(host, { all: true })).map(({ address }) => ipOf(address));
}

function allowedIp(ip: string, privateAllowed: boolean, tls: boolean) {
  const version = isIP(ip);
  if (!version) return false;
  const family = version === 6 ? "ipv6" : "ipv4";
  if (ownNetwork.check(ip, family)) return privateAllowed;
  return tls && !reserved.check(ip, family) && (version === 4 || globalV6.check(ip, "ipv6"));
}

export function runWebhooks(listeners: At[], resolveHost = resolve): Webhooks {
  const addresses = listeners.flatMap(({ address }) => {
    const url = URL.parse(address);
    return url ? [url] : [];
  });
  const base =
    listeners.find(({ listener }) => listener === "private")?.address ??
    listeners.find(({ listener }) => listener === "local")?.address;
  const isLocal = (ip: string) =>
    ip === "::1" ||
    ip.startsWith("127.") ||
    Object.values(networkInterfaces()).some((list) =>
      list?.some(({ address }) => ipOf(address) === ip),
    );

  async function target(url: URL, privateAllowed: boolean) {
    const tls = url.protocol === "https:";
    if (!tls && (url.protocol !== "http:" || !privateAllowed)) return;
    const host = hostOf(url);
    const port = portOf(url);
    if (port === 0) return;
    const own = addresses.filter((address) => portOf(address) === port);
    if (own.some((address) => hostOf(address) === host)) return;
    const ips = await resolveHost(host);
    if (
      !ips.length ||
      ips.some((ip) => !allowedIp(ip, privateAllowed, tls) && (tls || !isLocal(ip)))
    )
      return;
    if ((listeners.some((at) => at.port === port) || own.length) && ips.some(isLocal)) return;
    const samePort = await Promise.all(
      own.map((address) => resolveHost(hostOf(address)).catch((): string[] => [])),
    );
    if (ips.some((ip) => samePort.some((list) => list.includes(ip)))) return;
    return [...new Set(ips)].sort((a, b) => isIP(a) - isIP(b) || a.localeCompare(b));
  }

  // DNS and the request share an overall deadline. An expired lookup can never start a connection.
  function attempt<T>(work: (signal: AbortSignal) => Promise<T>, failed: T): Promise<T> {
    const signal = AbortSignal.timeout(10_000);
    return new Promise((done) => {
      signal.addEventListener("abort", () => done(failed), { once: true });
      void work(signal).then(done, () => done(failed));
    });
  }

  return {
    valid: (url, privateAllowed) =>
      attempt(async () => Boolean(await target(url, privateAllowed)), false),
    send(url, privateAllowed, message, project, secret, allowed, failures = 0) {
      return attempt<Awaited<ReturnType<Webhooks["send"]>>>(async (signal) => {
        const ips = await target(url, privateAllowed);
        const ip = ips?.[failures % ips.length];
        if (signal.aborted) return "no_answer";
        if (!allowed()) return "cancelled";
        if (!ip || !base) return "blocked";
        const link =
          message.event === "chat_needs_secret"
            ? message.path
            : message.run
              ? `/runs/${message.run}`
              : `/projects/${project}`;
        const body = JSON.stringify({ ...message, url: new URL(link, base).href });
        const hostname = hostOf(url);
        const request = url.protocol === "https:" ? https : http;
        return new Promise((done) => {
          // Connect to the checked IP. Use the original name for HTTP and TLS.
          const req = request(
            {
              hostname: ip,
              port: portOf(url),
              servername: isIP(hostname) ? undefined : hostname,
              method: "POST",
              path: url.pathname + url.search,
              signal,
              agent: false,
              headers: {
                host: url.host,
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
                ...(secret && {
                  "X-Runvo-Signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
                }),
              },
            },
            (response) => {
              done(response.statusCode ?? "no_answer");
              response.destroy();
            },
          );
          req.once("error", () => done("no_answer"));
          req.end(body);
        });
      }, "no_answer");
    },
  };
}
