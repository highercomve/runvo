// Docker's own ports go past the machine's firewall, so nothing may be published except on localhost.
import { expect, test } from "bun:test";
import { join } from "node:path";

test.each(["dev", "prod"])(
  "Runvo %s publishes app and hooks ports only on localhost",
  async (mode) => {
    const compose = await Bun.file(
      join(import.meta.dir, `../../docker/compose.${mode}.yml`),
    ).text();
    expect(compose).toContain('"127.0.0.1:${RUNVO_HOOKS_PORT:-8082}:8082"');
    const lists = compose.match(/^ +ports:.*\n(?: +- .*\n)*/gm) ?? [];
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(list).toMatch(/^ +ports:\n(?: +- "127\.0\.0\.1:.*"\n)+$/);
    expect(compose).not.toContain("network_mode: host");
  },
);
