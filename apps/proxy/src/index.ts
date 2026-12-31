import { lookup } from "node:dns/promises";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { BlockList, connect, createServer, isIP, isIPv4, type Socket } from "node:net";
import { gitLabHost, httpsHostname } from "@runvo/core";
import {
  PROXY_PORT,
  PROXY_SOCKET,
  type ProxyHosts,
  type ProxyRule,
  proxyRule,
  runningVersion,
} from "@runvo/protocol";
import { greeting, greetingLimit } from "./hello";

const blocked = new BlockList();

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
  blocked.addSubnet(address, prefix);

export function httpsDestination(authority: string, rules: ProxyHosts) {
  const [host, port, extra] = authority.toLowerCase().split(":");
  if (!host || !port || extra !== undefined || !httpsHostname.test(host)) return;
  const scoped = typeof rules === "object" && !Array.isArray(rules);
  const hosts = scoped ? rules.hosts : rules;
  if (
    port === "443" &&
    (hosts === "any_public" || hosts.some((entry) => entry.toLowerCase() === host))
  ) {
    return { host, port: 443, listed: hosts !== "any_public" };
  }
  const destination = `${host}:${port}`;
  if (scoped && gitLabHost(destination) === destination && rules.toolHosts.includes(destination))
    return { host, port: Number(port), listed: true };
}

const timeoutMs = 10_000;
const maxConnections = 50 * 256;

function connectionLimit(): number {
  const limit = /^Max open files\s+(\d+|unlimited)/m.exec(
    readFileSync("/proc/self/limits", "utf8"),
  )?.[1];
  if (!limit || limit === "unlimited") return maxConnections;
  const available = Math.max(0, Math.floor((Number(limit) - 64) / 2));
  if (available < maxConnections)
    console.warn(`Proxy open-file limit ${limit} lowers capacity to ${available} connections`);
  return Math.min(available, maxConnections);
}

const maxPerNetwork = 256;

function subnet(value: string): BlockList | undefined {
  const [address, length, extra] = value.split("/");
  if (
    !address ||
    !isIPv4(address) ||
    !length ||
    !/^([1-9]|[12][0-9]|3[0-2])$/.test(length) ||
    extra !== undefined
  )
    return;
  const range = new BlockList();
  range.addSubnet(address, Number(length));
  return range;
}

function proxyServers() {
  const rules = new Map<
    string,
    {
      rule: ProxyRule;
      range: BlockList;
      never: BlockList;
      clients: Map<Socket, string | undefined>;
    }
  >();
  const capacity = connectionLimit();
  const open = new Map<Socket, string | undefined>();
  const counts = new Map<string, number>();
  const lookups = new Map<string, number>();
  let lookingUp = 0;

  function caller(client: Socket) {
    const local = client.localAddress?.replace(/^::ffff:/, "") ?? "";
    const remote = client.remoteAddress?.replace(/^::ffff:/, "") ?? "";
    const matches =
      isIPv4(local) && isIPv4(remote)
        ? [...rules.values()].filter(({ range }) => range.check(local) && range.check(remote))
        : [];
    return matches.length === 1 ? matches[0] : undefined;
  }

  function remove(id: string) {
    const previous = rules.get(id);
    rules.delete(id);
    for (const client of previous?.clients.keys() ?? []) client.destroy();
  }
  // A proxy that was killed leaves its socket behind.
  rmSync(PROXY_SOCKET, { force: true });
  const build = runningVersion();
  const control = Bun.serve({
    unix: PROXY_SOCKET,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/rules") {
        if (request.method === "GET")
          return Response.json([...rules.values()].map(({ rule }) => rule));
        if (request.method === "PUT") {
          const parsed = proxyRule.safeParse(await request.json().catch(() => null));
          if (!parsed.success) return new Response("Invalid proxy rule", { status: 400 });
          const rule = parsed.data;
          const range = subnet(rule.subnet);
          if (!range || !rule.never.every(isIP))
            return new Response("Invalid proxy addresses", { status: 400 });
          const previous = rules.get(rule.network);
          const never = new BlockList();
          for (const address of rule.never)
            never.addAddress(address, isIPv4(address) ? "ipv4" : "ipv6");
          if (
            previous &&
            previous.rule.subnet === rule.subnet &&
            previous.rule.execution === rule.execution &&
            JSON.stringify(previous.rule.hosts) === JSON.stringify(rule.hosts)
          ) {
            previous.rule = rule;
            previous.never = never;
            for (const [client, address] of previous.clients) {
              if (address && never.check(address)) client.destroy();
            }
          } else {
            remove(rule.network);
            rules.set(rule.network, { rule, range, never, clients: new Map() });
          }
          return new Response(null, { status: 204 });
        }
      }
      if (request.method === "GET" && pathname === "/version") return Response.json(build);
      if (request.method === "DELETE" && /^\/rules\/[^/]+$/.test(pathname)) {
        const id = decodeURIComponent(pathname.slice(7));
        remove(id);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  });
  chmodSync(PROXY_SOCKET, 0o660);

  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    const network = caller(client)?.rule.network;
    // Each step subnet has one proxy address, even before its rule is restored.
    const group = client.localAddress ?? "";
    const count = counts.get(group) ?? 0;
    if (open.size >= capacity || count >= maxPerNetwork) {
      client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n", () =>
        client.destroy(),
      );
      return;
    }
    open.set(client, network);
    counts.set(group, count + 1);
    const headersTimeout = setTimeout(() => client.destroy(), timeoutMs);
    client.once("close", () => {
      clearTimeout(headersTimeout);
      open.delete(client);
      const remaining = (counts.get(group) ?? 1) - 1;
      if (remaining) counts.set(group, remaining);
      else counts.delete(group);
    });
    let headers = Buffer.alloc(0);
    function first(chunk: Buffer) {
      headers = Buffer.concat([headers, chunk]);
      const end = headers.indexOf("\r\n\r\n");
      if (end < 0 && headers.length <= 8192) return;
      clearTimeout(headersTimeout);
      client.off("data", first);
      const lineEnd = headers.indexOf("\r\n");
      const authority = /^CONNECT ([^\s]+) HTTP\/1\.[01]$/.exec(
        headers.toString("latin1", 0, lineEnd),
      )?.[1];
      if (end < 0 || end > 8192 || !authority) {
        const body = "Only HTTPS is allowed through this proxy.\n";
        client.end(
          `HTTP/1.1 405 Method Not Allowed\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          () => client.destroy(),
        );
        return;
      }
      void connectProxy(client, authority.toLowerCase(), headers.subarray(end + 4));
    }
    client.on("data", first);
  });
  async function connectProxy(client: Socket, authority: string, head: Buffer) {
    client.pause();
    const match = caller(client);
    const destination = match && httpsDestination(authority, match.rule.hosts);
    const name = destination?.host ?? "";
    function deny() {
      console.info(JSON.stringify({ host: name, bytes: 0, decision: "refused" }));
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => client.destroy());
    }
    if (
      !match ||
      open.get(client) !== match.rule.network ||
      !destination ||
      lookingUp >= capacity
    ) {
      return deny();
    }
    const network = match.rule.network;
    const pending = lookups.get(network) ?? 0;
    if (pending >= maxPerNetwork) return deny();
    match.clients.set(client, undefined);
    client.once("close", () => match.clients.delete(client));
    lookingUp++;
    lookups.set(network, pending + 1);
    const lookupName = lookup(name, { family: 4 }).finally(() => {
      lookingUp--;
      const remaining = (lookups.get(network) ?? 1) - 1;
      if (remaining) lookups.set(network, remaining);
      else lookups.delete(network);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { address } = await Promise.race([
        lookupName,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Proxy name lookup timed out")), timeoutMs);
        }),
      ]);
      if (
        client.destroyed ||
        !isIPv4(address) ||
        blocked.check(address) ||
        match.never.check(address) ||
        rules.get(match.rule.network) !== match
      )
        return deny();
      match.clients.set(client, address);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      tunnel(
        client,
        head,
        name,
        address,
        destination.port,
        destination.listed,
        () => rules.get(match.rule.network) === match && !match.never.check(address),
      );
    } catch {
      deny();
    } finally {
      clearTimeout(timer);
    }
  }
  return { server, control };
}

function tunnel(
  client: Socket,
  head: Buffer,
  host: string,
  address: string,
  port: number,
  listed: boolean,
  current: () => boolean,
): void {
  const input = Buffer.allocUnsafe(greetingLimit);
  const readGreeting = greeting(listed);
  let length = 0;
  const timeout = setTimeout(() => refuse(), timeoutMs);
  client.once("close", () => clearTimeout(timeout));
  function refuse() {
    console.info(JSON.stringify({ host, bytes: 0, decision: "refused" }));
    client.destroy();
  }

  function first(chunk: Buffer) {
    const copied = chunk.copy(input, length);
    length += copied;
    const name = readGreeting(input.subarray(0, length));
    if (name === null) {
      if (length === greetingLimit) refuse();
      return;
    }
    clearTimeout(timeout);
    client.off("data", first);
    if (name !== host || !current()) return refuse();
    client.pause();
    let connected = false;
    const upstream = connect({ host: address, port, family: 4 }, () => {
      clearTimeout(connectTimeout);
      if (!current()) {
        upstream.destroy();
        return;
      }
      connected = true;
      upstream.write(input.subarray(0, length));
      if (copied < chunk.length) upstream.write(chunk.subarray(copied));
      upstream.pipe(client);
      client.pipe(upstream);
    });
    const connectTimeout = setTimeout(() => upstream.destroy(), timeoutMs);
    client.once("close", () => upstream.destroy());
    upstream.once("error", () => client.destroy());
    upstream.once("close", () => {
      clearTimeout(connectTimeout);
      if (connected) {
        console.info(
          JSON.stringify({
            host,
            bytes: upstream.bytesRead + upstream.bytesWritten,
            decision: "allowed",
          }),
        );
        client.destroy();
      } else refuse();
    });
  }
  client.on("data", first);
  if (head.length) first(head);
  if (client.listenerCount("data") && !client.destroyed) client.resume();
}

if (import.meta.main) {
  const { server, control } = proxyServers();
  server.listen(PROXY_PORT, "0.0.0.0");
  const shutdown = (): void => {
    control.stop(true);
    server.close();
    process.exit(0);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
