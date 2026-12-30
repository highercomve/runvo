import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipelineText } from "@runvo/core";

test("Build a feature publishes the numeric PR input for Validate a pull request and logs its address", async () => {
  const feature = pipelineText.read(await Bun.file(join(import.meta.dir, "feature.yml")).text());
  const validate = pipelineText.read(await Bun.file(join(import.meta.dir, "validate.yml")).text());
  if (!feature.ok || !validate.ok) throw new Error("Invalid pipeline YAML");
  const step = feature.value.steps.at(-1);
  if (!step || !("type" in step) || step.type !== "script") throw new Error("Expected a final script");
  const js = /node -e '([^']+)' < \/tmp\/answer\.json\s*$/.exec(step.run)?.[1];
  if (!js) throw new Error("Expected the pull request output command");
  const folder = mkdtempSync(join(tmpdir(), "runvo-feature-"));
  try {
    const output = join(folder, "output");
    const url = "https://github.com/highercomve/runvo/pull/42";
    const answer = Bun.spawnSync([process.execPath, "-e", js], {
      stdin: Buffer.from(JSON.stringify({ html_url: url, number: 42 })),
      env: { ...process.env, RUNVO_OUTPUT: output },
    });
    expect(answer.stderr.toString()).toBe("");
    expect(answer.exitCode).toBe(0);
    expect(answer.stdout.toString().trim()).toBe(url);
    const fields = await Bun.file(output).json();
    expect(fields).toEqual({ url, number: 42 });
    expect(pipelineText.inputs(validate.value, { pull_request: fields.number })).toMatchObject({ ok: true, value: { pull_request: 42, merge: true, evidence_origin: "http://localhost:8080" } });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
