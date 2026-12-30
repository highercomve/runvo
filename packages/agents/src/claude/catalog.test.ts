import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCatalog } from "../index";

test("models come from the CLI, in its own words", async () => {
  const home = mkdtempSync(join(tmpdir(), "runvo-models-"));
  try {
    writeFileSync(
      join(home, "claude"),
      `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "fake-claude.ts")} "$@"\n`,
      { mode: 0o755 },
    );
    const asked = Bun.spawnSync([process.execPath, join(import.meta.dir, "models.ts")], {
      env: { ...process.env, PATH: `${home}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: home },
    });
    expect(agentCatalog.models("claude").read(asked.stdout.toString())).toEqual({
      ok: true,
      value: [{ id: "default", name: "Default" }],
    });
  } finally {
    rmSync(home, { recursive: true });
  }
  const real =
    '{"models":[{"value":"opus","resolvedModel":"claude-opus-5-6","displayName":"Opus","description":"For complex work","supportedEffortLevels":["low","high"]}]}';
  expect(agentCatalog.models("claude").read(`a warning\n${real}\n`)).toEqual({
    ok: true,
    value: [
      { id: "opus", name: "Opus", description: "For complex work", efforts: ["low", "high"] },
    ],
  });
  expect(agentCatalog.models("claude").read("")).toMatchObject({ ok: false });
});

test("the account is read, also when nobody is signed in", () => {
  const { read } = agentCatalog.account("claude");
  expect(read('{\n  "loggedIn": true,\n  "email": "someone@example.com"\n}')).toEqual({
    ok: true,
    value: { signedIn: true, account: "someone@example.com" },
  });
  // As version 2.1.358 answers without a login.
  expect(
    read('{\n  "loggedIn": false,\n  "authMethod": "none",\n  "loginExpiresAt": null\n}\n'),
  ).toEqual({ ok: true, value: { signedIn: false } });
  expect(read("command not found")).toMatchObject({ ok: false });
});
