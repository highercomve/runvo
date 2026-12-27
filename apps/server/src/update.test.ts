import { expect, test } from "bun:test";
import { serveMaintenance } from "./update";

test("maintenance gives browsers a refreshing page and other callers a retryable 503", async () => {
  const maintenance = serveMaintenance({ port: 0, hostname: "127.0.0.1" });
  try {
    const page = await fetch(new URL("/run/one", maintenance.url), { headers: { accept: "text/html" } });
    expect(page.status).toBe(503);
    expect(await page.text()).toContain('http-equiv="refresh"');
    for (const path of ["/api/run.press", "/api/system.status", "/api/live", "/hooks/test", "/assets/app.js"]) {
      const response = await fetch(new URL(path, maintenance.url), { method: path.endsWith(".press") ? "POST" : "GET" });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(response.headers.get("x-runvo-maintenance")).toBe("1");
      expect(await response.json()).toMatchObject({ ok: false, problems: [{ text: "Runvo is being updated." }] });
    }
  } finally {
    maintenance.stop(true);
  }
});
