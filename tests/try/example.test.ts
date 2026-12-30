import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipelineText } from "@runvo/core";
import { examples } from "../../packages/services/src/pipelines/examples";

test("the example drives a stand-in web app through real Playwright and keeps pictures when a check finds a fault", async () => {
  const example = examples({ agent: "codex" }, "public", () => false).find(({ name }) => name === "Try to break it");
  const parsed = pipelineText.read(example?.yaml ?? "");
  if (!parsed.ok) throw Error("The example could not be read.");
  const browser = parsed.value.steps.find(({ id }) => id === "browser-proof");
  const gate = parsed.value.steps.find(({ id }) => id === "browser-result");
  if (!browser || !("type" in browser) || browser.type !== "script" || !gate || !("type" in gate) || gate.type !== "script") throw Error("Missing the browser proof steps.");
  const work = await mkdtemp(join(tmpdir(), "try-example-"));
  const output = join(work, "result.json");
  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("<button onclick=\"this.textContent = 'Proof ready'\">Try the proof</button>", { headers: { "content-type": "text/html" } }),
  });
  try {
    const require = createRequire(createRequire(import.meta.url).resolve("@playwright/test"));
    const npm = join(work, "npm");
    // Use the same installed Playwright package without a registry request.
    await Bun.write(npm, '#!/bin/sh\nset -eu\nwhile [ "$1" != --prefix ]; do shift; done\nmkdir -p "$2/node_modules"\nln -s "$TRY_PLAYWRIGHT" "$2/node_modules/playwright"\n');
    await chmod(npm, 0o755);
    for (const succeeds of [true, false]) {
      const child = Bun.spawn(["sh", "-ec", browser.run], {
        cwd: work,
        env: {
          ...process.env,
          PATH: `${work}:${process.env.PATH}`,
          TRY_PLAYWRIGHT: dirname(require.resolve("playwright/package.json")),
          START: 'test -n "$ADDRESS"',
          ADDRESS: app.url.href,
          WALK: JSON.stringify({ actions: [{ button: "Try the proof", expect: succeeds ? "Proof ready" : "Missing proof" }] }),
          RUNVO_ARTIFACTS: work,
          RUNVO_OUTPUT: output,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [status, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ status, errors }).toMatchObject({ status: 0 });
      const result = await Bun.file(output).json();
      expect(result).toMatchObject({ fine: succeeds, faults: succeeds ? [] : expect.arrayContaining([expect.stringContaining('390px, action 1 (click "Try the proof", expect "Missing proof")')]) });
      const checked = Bun.spawnSync(["sh", "-ec", gate.run], { env: { STATUS: "succeeded", FINE: String(result.fine) } });
      expect(checked.exitCode).toBe(succeeds ? 0 : 1);
      expect(await Bun.file(join(work, "390-1.png")).exists()).toBe(true);
      expect(await Bun.file(join(work, "1280-1.png")).exists()).toBe(true);
      expect(result).toMatchObject({ did: [expect.any(String)], pictures: ["390-1.png", "1280-1.png"] });
    }
    // A start command that fails says so at once instead of using up the minutes for a slow start.
    const failed = Bun.spawnSync(["sh", "-ec", browser.run], {
      cwd: work,
      env: {
        ...process.env,
        PATH: `${work}:${process.env.PATH}`,
        TRY_PLAYWRIGHT: dirname(require.resolve("playwright/package.json")),
        START: "exit 3",
        ADDRESS: "http://127.0.0.1:9",
        WALK: JSON.stringify({ actions: [{ expect: "Anything" }] }),
        RUNVO_ARTIFACTS: work,
        RUNVO_OUTPUT: output,
      },
    });
    expect(failed.exitCode).toBe(0);
    expect(await Bun.file(output).json()).toMatchObject({ fine: false, faults: [expect.stringContaining("failed with 3")] });
  } finally {
    await app.stop(true);
    await rm(work, { recursive: true, force: true });
  }
}, 35_000);
