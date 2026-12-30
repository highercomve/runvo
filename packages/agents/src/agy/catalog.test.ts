import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentCatalog } from "../index";

test("models and the account come from the CLI; a level is no model of its own", () => {
  const home = mkdtempSync(join(tmpdir(), "runvo-models-"));
  const env = { ...process.env, PATH: `${home}:${process.env.PATH}`, HOME: home, TMPDIR: home };
  const login = join(home, ".gemini/antigravity-cli");
  const files = ["antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"];
  try {
    writeFileSync(
      join(home, "agy"),
      `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "fake-agy.ts")} "$@"\n`,
      { mode: 0o755 },
    );
    mkdirSync(login, { recursive: true });
    for (const file of files) writeFileSync(join(login, file), "");
    const asked = Bun.spawnSync([process.execPath, join(import.meta.dir, "models.ts")], { env });
    expect(agentCatalog.models("agy").read(asked.stdout.toString())).toEqual({
      ok: true,
      value: [
        {
          id: "gemini-fake",
          name: "Gemini Fake",
          efforts: ["low", "high"],
          default: true,
          defaultEffort: "high",
        },
        { id: "gemini-one", name: "Gemini One" },
      ],
    });
    const checked = Bun.spawnSync([process.execPath, join(import.meta.dir, "models.ts"), "usage"], {
      env,
    });
    expect(checked.exitCode).toBe(0);
    expect(agentCatalog.usage("agy").read(checked.stdout.toString())).toMatchObject({
      ok: true,
      value: [{ used: 62 }, { used: 100 }, { used: 100 }],
    });
    // Steps mount their own folders there. Anything that a question leaves could be in their way.
    expect(readdirSync(login).sort()).toEqual(files);
    const { command, read } = agentCatalog.account("agy");
    const who = () => read(Bun.spawnSync(command, { env }).stdout.toString());
    expect(who()).toEqual({ ok: true, value: { signedIn: true, account: "someone@example.com" } });
    writeFileSync(join(home, "signed-out"), "");
    expect(who()).toEqual({ ok: true, value: { signedIn: false } });
  } finally {
    rmSync(home, { recursive: true });
  }
  expect(agentCatalog.models("agy").read("")).toMatchObject({ ok: false });
  // As version 1.6.4 answers without a connection: that doesn't mean that nobody is signed in.
  expect(
    agentCatalog
      .account("agy")
      .read(
        'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": network is unreachable',
      ),
  ).toMatchObject({ ok: false });
});

test("only questions and sign-ins may reach Google's shared address, never an agent", () => {
  const { hosts } = agentCatalog.facts("agy");
  expect(hosts.signIn).toContain("www.googleapis.com");
  expect(hosts.run).not.toContain("www.googleapis.com");
});
