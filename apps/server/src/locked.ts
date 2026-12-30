import { statusOf } from "@runvo/api";
import { refuse } from "@runvo/core";
import type { At } from "./web";

/**
 * Stands in for the server when its volumes don't belong to this installation (CONTRACTS 11.2): it
 * says why, and nothing else works.
 */
export function serveLocked(why: string, { port, hostname }: Pick<At, "port" | "hostname">) {
  const locked = refuse("locked", why);
  const safe = why.replace(/[&<>"]/g, (sign) => `&#${sign.charCodeAt(0)};`);
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Runvo is locked</title>
<body style="font:16px/1.5 system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem"><h1>Runvo is locked</h1><p>${safe}</p><p>Nothing was changed. The parts of this installation don't belong together. Set up a new one with <code>./setup</code> in a new folder.</p>`;
  return Bun.serve({
    port,
    hostname,
    fetch: (request) =>
      new URL(request.url).pathname.startsWith("/hooks/")
        ? new Response("Not found.", { status: 404 })
        : new URL(request.url).pathname.startsWith("/api/")
          ? Response.json(locked, { status: statusOf(locked) })
          : new Response(page, {
              status: 423,
              headers: {
                "content-type": "text/html; charset=utf-8",
                "content-security-policy":
                  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
              },
            }),
  });
}
