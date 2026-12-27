import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { Services } from "@runvo/services";

export type BackupSocketHandle = { stop(): void };

/**
 * Starts a local Unix domain socket (mode 0600, owned by user 2000) so `./backup` can trigger
 * backups without a password. Only root and user 2000 can reach it. Works while the app is locked.
 */
export function serveBackupSocket(socketPath: string, services: Services, update?: (action: string) => Promise<string[]>): BackupSocketHandle {
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath);
    } catch {
      // ignore
    }
  }
  const server = Bun.serve({
    unix: socketPath,
    async fetch(req) {
      const url = new URL(req.url);
      const action = url.pathname.slice("/update/".length);
      if (update && req.method === "POST" && ["/update/drain", "/update/stop", "/update/finish"].includes(url.pathname)) return Response.json(await update(action));
      if (req.method !== "POST" || url.pathname !== "/backup") {
        return Response.json({ ok: false, problems: [{ code: "not_found", text: "Not found." }] }, { status: 404 });
      }
      const res = await services.system["system.backup"]({ actor: { service: "app", id: "backup-cli" }, entry: "service" }, {}, `backup-${Date.now()}` as never);
      if (!res.ok) return Response.json(res, { status: 503 });
      return Response.json(res, { status: 200 });
    },
  });
  try {
    chmodSync(socketPath, 0o600);
  } catch {
    // ignore on filesystems that don't support chmod
  }
  return {
    stop() {
      server.stop(true);
      try {
        unlinkSync(socketPath);
      } catch {
        // ignore
      }
    },
  };
}
