import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { id, WEBHOOK_BODY_LIMIT } from "@runvo/core";
import type { Clock } from "@runvo/ports";
import type { Services } from "@runvo/services";

const MINUTE = 60_000;
const SENDER = { rate: 120, open: 24 };
const TRIGGER = { rate: 240, open: 48 };
const triggerId = id<"trigger">();
const unknown = triggerId.parse("00000000-0000-0000-0000-000000000000");
const refused = "Web call not authorized.";

function reply(out: ServerResponse, status: number, text: string, type = "text/plain") {
  out.writeHead(status, { "content-type": type, connection: "close", "cache-control": "no-store" });
  out.end(text);
}

function readBody(req: IncomingMessage, out: ServerResponse): Promise<Buffer | undefined> {
  return new Promise((done) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    const cutOff = () => {
      req.off("data", take);
      req.pause();
      // Flush the refusal and close without taking the rest of the upload.
      out.once("finish", () => req.destroy());
      reply(out, 413, "The body is too large.");
      done(undefined);
    };

    const take = (part: Buffer) => {
      bytes += part.length;
      if (bytes > WEBHOOK_BODY_LIMIT) cutOff();
      else parts.push(part);
    };
    if (Number(req.headers["content-length"]) > WEBHOOK_BODY_LIMIT) return cutOff();
    req.on("data", take);
    req.once("end", () => done(Buffer.concat(parts)));
    req.once("error", () => done(undefined));
    req.once("close", () => done(undefined));
  });
}

const proofBytes = (text: string | undefined) =>
  text && /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.alloc(32);

export async function serveHooks(
  triggers: Pick<Services["triggers"], "hasHttp" | "http"> &
    Partial<Pick<Services["triggers"], "repositoryHook" | "repository">>,
  clock: Clock,
  {
    hostname,
    port,
    funnelPeer,
  }: { hostname: string; port: number; funnelPeer?: (peer: string) => boolean },
) {
  type Bucket = { until: number; count: number; open: number };
  const senders = new Map<string, Bucket>();
  const hooks = new Map<string, Bucket>();
  const sockets = new Map<string, number>();
  const bucket = (map: Map<string, Bucket>, key: string, now: number) => {
    const existing = map.get(key) ?? { until: 0, count: 0, open: 0 };
    if (existing.until <= now) {
      existing.count = 0;
      existing.until = (Math.floor(now / MINUTE) + 1) * MINUTE;
    }
    map.set(key, existing);
    return existing;
  };
  const sweep = setInterval(() => {
    for (const map of [senders, hooks]) {
      for (const [key, use] of map) if (!use.open && use.until <= clock.now()) map.delete(key);
    }
  }, MINUTE);
  sweep.unref();

  async function handle(req: IncomingMessage, out: ServerResponse) {
    const match =
      req.method === "POST" ? /^\/hooks\/([^/?]{1,100})(?:\?.*)?$/.exec(req.url ?? "") : null;
    if (!match?.[1]) return reply(out, 404, "Not found.");
    const now = clock.now();
    const peer = req.socket.remoteAddress ?? "";
    // Tailscale replaces X-Forwarded-For with a single address. An unexpected chain is ambiguous.
    const forwarded = req.headers["x-forwarded-for"];
    const fromFunnel = req.headers["tailscale-funnel-request"] === "?1" && funnelPeer?.(peer);
    const sender = bucket(
      senders,
      fromFunnel && typeof forwarded === "string" && isIP(forwarded) ? forwarded : peer,
      now,
    );
    if (sender.open >= SENDER.open || sender.count >= SENDER.rate)
      return reply(out, 429, "Too many web calls.");
    const path = match[1].toLowerCase();
    const target = triggerId.safeParse(path);
    // Unknown paths share a fixed set of buckets, separate from saved triggers.
    const hookKey =
      target.success && triggers.hasHttp(target.data)
        ? path
        : createHash("sha256").update(path).digest("hex").slice(0, 2);
    const hook = bucket(hooks, hookKey, now);
    if (hook.open >= TRIGGER.open || hook.count >= TRIGGER.rate)
      return reply(out, 429, "Too many web calls.");
    sender.count++;
    hook.count++;
    sender.open++;
    hook.open++;
    try {
      const raw = await readBody(req, out);
      if (raw === undefined) return;
      const kind = target.success ? triggers.repositoryHook?.(target.data) : undefined;
      if (target.success && kind) {
        const signature = req.headers["x-hub-signature-256"];
        const signed =
          typeof signature === "string"
            ? /^sha256=([0-9a-f]{64})$/i.exec(signature)?.[1]
            : undefined;
        const header = req.headers["x-gitlab-token"];
        const token =
          typeof header === "string" && /^[0-9a-f]{64}$/.test(header) ? header : undefined;
        const start = await triggers.repository?.(kind, target.data, req.headers, raw, (secret) =>
          kind === "gitlab"
            ? timingSafeEqual(token ? Buffer.from(token) : Buffer.alloc(64), Buffer.from(secret)) &&
              token !== undefined
            : timingSafeEqual(
                proofBytes(signed),
                createHmac("sha256", secret).update(raw).digest(),
              ) && signed !== undefined,
        );
        if (!start) return reply(out, 401, refused);
        return reply(out, 202, JSON.stringify({ id: start }), "application/json");
      }
      const authorization = req.headers.authorization;
      const signature = req.headers["x-runvo-signature"];
      const token = /^Bearer ([0-9a-f]{64})$/i.exec(authorization ?? "")?.[1];
      const signed =
        typeof signature === "string" ? /^sha256=([0-9a-f]{64})$/i.exec(signature)?.[1] : undefined;
      const key = req.headers["idempotency-key"];
      const delivery =
        typeof key === "string" && key.trim()
          ? createHash("sha256").update(key).digest("hex")
          : undefined;
      const start = triggers.http(
        target.data ?? unknown,
        delivery,
        raw,
        (mode, secret) => {
          const expected = createHmac("sha256", secret).update(raw).digest();
          const hmac = timingSafeEqual(proofBytes(signed), expected) && signed !== undefined;
          const bearer =
            timingSafeEqual(token ? Buffer.from(token) : Buffer.alloc(64), Buffer.from(secret)) &&
            token !== undefined;
          return target.success && (mode === "hmac" ? hmac : bearer);
        },
        [
          authorization,
          token,
          typeof signature === "string" ? signature : undefined,
          signed,
        ].filter((value): value is string => Boolean(value)),
      );
      if (!start) return reply(out, 401, refused);
      reply(out, 202, JSON.stringify({ id: start }), "application/json");
    } finally {
      sender.open--;
      hook.open--;
    }
  }

  const server = createServer(
    { headersTimeout: 15_000, requestTimeout: 60_000, connectionsCheckingInterval: 1000 },
    (req, out) =>
      void handle(req, out).catch(() => {
        // Neither a request nor an exception can be logged here.
        if (!out.headersSent && !out.destroyed) reply(out, 503, "The web call could not be saved.");
        else out.destroy();
      }),
  );
  server.on("connection", (socket) => {
    const sender = socket.remoteAddress ?? "";
    const open = sockets.get(sender) ?? 0;
    if (open >= (funnelPeer?.(sender) ? TRIGGER.open * 8 : SENDER.open))
      return void socket.destroy();
    sockets.set(sender, open + 1);
    socket.once("close", () => {
      const remaining = (sockets.get(sender) ?? 1) - 1;
      if (remaining) sockets.set(sender, remaining);
      else sockets.delete(sender);
    });
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("upgrade", (_req, socket) =>
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"),
  );
  await new Promise<void>((ready, fail) => {
    server.once("error", fail);
    server.listen(port, hostname, () => {
      server.off("error", fail);
      ready();
    });
  }).catch((error: unknown) => {
    clearInterval(sweep);
    throw error;
  });
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : port,
    stop() {
      clearInterval(sweep);
      server.close();
      server.closeAllConnections();
    },
  };
}
