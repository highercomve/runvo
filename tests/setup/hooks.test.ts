import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("public hooks are off by default and use a second node through Funnel on port 443", () => {
  const root = mkdtempSync(join(tmpdir(), "runvo-funnel-"));
  try {
    const state = join(root, "state");
    mkdirSync(state);
    writeFileSync(join(state, "installation.json"), '{"ready":true}');
    const config = join(root, "runvo.env");
    writeFileSync(config, "RUNVO_PROJECT=runvo-test\nRUNVO_INSTALLATION=hooks-test\n");
    const calls = join(root, "calls");
    const bin = join(root, "bin");
    mkdirSync(bin);
    const script = (name: string, content: string) => {
      const path = join(bin, name);
      writeFileSync(path, `#!/bin/sh\n${content}`);
      chmodSync(path, 0o755);
    };
    script(
      "docker",
      `
printf '%s\n' "$*" >> "$FUNNEL_TEST_CALLS"
case "$*" in
  *"up -d --no-deps runvo-hooks") [ "$FUNNEL_TEST_MODE" != unavailable ] || exit 1;;
  *"up --hostname=runvo-hooks"*) echo "https://login.tailscale.com/a/test"; touch "$FUNNEL_TEST_ADDRESS.signed-in";;
  *"funnel --bg"*) [ -f "$RUNVO_STATE_DIR/hooks-on" ] || exit 1;;
  *"status --peers=false --json")
    if [ "$FUNNEL_TEST_MODE" = never-ready ]; then echo '{"BackendState":"Starting"}'; exit 0; fi
    if [ "$FUNNEL_TEST_MODE" = starting ] && ! [ -f "$FUNNEL_TEST_ADDRESS.starting" ]; then touch "$FUNNEL_TEST_ADDRESS.starting"; echo '{"BackendState": "NoState"}'; exit 0; fi
    if [ "$FUNNEL_TEST_MODE" = signed-out ] && ! [ -f "$FUNNEL_TEST_ADDRESS.signed-in" ]; then echo '{"BackendState":"NeedsLogin"}'; exit 0; fi
    printf '%s\n' '{"BackendState": "Running", "Self": {"DNSName": "runvo-hooks.example.ts.net."}}';;
  *"ps -q --status running server"|*"ps -q --status running runvo-hooks") echo running;;
  *"sh -c cat >"*"hooks-url") cat > "$FUNNEL_TEST_ADDRESS";;
  *"rm -f /var/lib/runvo-hooks/hooks-url"*) rm -f "$FUNNEL_TEST_ADDRESS";;
  *"rm runvo-hooks -f /var/lib/runvo-hooks/hooks-url"*) rm -f "$FUNNEL_TEST_ADDRESS";;
esac
`,
    );
    script(
      "curl",
      `
printf '%s\n' "$*" >> "$FUNNEL_TEST_CALLS"
case "$FUNNEL_TEST_MODE $*" in old-answer*cloudflare*) printf 000; exit 6;; esac
case "$*" in
  */hooks/x) if [ "$FUNNEL_TEST_MODE" = no-hook ]; then printf 503; else printf 401; fi;;
  */api) if [ "$FUNNEL_TEST_MODE" = exposed-api ]; then printf 200; else printf 404; fi;;
  */api/person.me) if [ "$FUNNEL_TEST_MODE" = asks-sign-in ]; then printf 405; else printf 404; fi;;
  *example.ts.net/) if [ "$FUNNEL_TEST_MODE" = exposed-once ] && [ "$(grep -c 'example.ts.net/$' "$FUNNEL_TEST_CALLS")" -eq 1 ]; then printf 200; else printf 404; fi;;
  *) printf 404;;
esac
`,
    );
    script("sleep", "exit 0");
    const address = join(root, "address");
    const run = (action: string, mode = "working") =>
      Bun.spawnSync(["bash", join(import.meta.dir, "../../hooks"), action], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNVO_ENV_FILE: config,
          RUNVO_STATE_DIR: state,
          FUNNEL_TEST_CALLS: calls,
          FUNNEL_TEST_MODE: mode,
          FUNNEL_TEST_ADDRESS: address,
        },
      });
    expect(run("resume").exitCode).toBe(0);
    expect(existsSync(calls)).toBe(false);

    for (const [mode, problem] of [
      ["exposed-once", "/ can be reached from outside"],
      ["exposed-api", "/api can be reached from outside"],
      ["asks-sign-in", "/api/person.me can be reached from outside"],
      ["no-hook", "did not answer in time"],
    ] as const) {
      const failed = run("on", mode);
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr.toString()).toContain(problem);
      expect(failed.stdout.toString()).not.toContain("Checked from outside");
      expect(existsSync(join(state, "hooks-on"))).toBe(false);
      expect(existsSync(address)).toBe(false);
      expect(readFileSync(calls, "utf8")).toContain("funnel reset");
    }
    // One name server still says that the new address doesn't exist.
    expect(run("on", "old-answer").exitCode).toBe(0);
    expect(run("off").exitCode).toBe(0);
    const on = run("on");
    expect(on.exitCode).toBe(0);
    expect(on.stdout.toString()).toContain("Checked from outside");
    expect(readFileSync(join(state, "hooks-on"), "utf8")).toBe("hooks-test\n");
    const enabled = readFileSync(calls, "utf8");
    expect(enabled).toContain("funnel --bg --yes --https=443 http://server:8082");
    for (const path of ["/hooks/x", "/", "/api", "/api/person.me"])
      expect(enabled).toContain(`https://runvo-hooks.example.ts.net${path}\n`);
    expect(enabled).not.toContain("up -d --no-deps tailscale");
    expect(enabled).not.toContain("up -d --no-deps server");

    expect(readFileSync(address, "utf8")).toBe("https://runvo-hooks.example.ts.net\n");
    const signedOut = run("resume", "signed-out");
    expect(signedOut.exitCode).toBe(1);
    expect(signedOut.stderr.toString()).toContain("Tailscale needs to sign in again");
    expect(existsSync(address)).toBe(false);
    const signedIn = run("on", "signed-out");
    expect(signedIn.exitCode).toBe(0);
    expect(signedIn.stdout.toString()).toContain("https://login.tailscale.com/a/test");
    expect(readFileSync(address, "utf8")).toBe("https://runvo-hooks.example.ts.net\n");
    // Tailscale was asked before it knew whether it is signed in.
    expect(run("resume", "starting").stdout.toString()).toContain("Checked from outside");
    const neverReady = run("resume", "never-ready");
    expect(neverReady.exitCode).toBe(1);
    expect(neverReady.stderr.toString()).toContain("Tailscale is still starting");
    const unavailable = run("resume", "unavailable");
    expect(unavailable.exitCode).toBe(1);
    expect(unavailable.stderr.toString()).toContain("Public hooks could not start");
    expect(readFileSync(join(state, "hooks-on"), "utf8")).toBe("hooks-test\n");
    expect(run("resume").stdout.toString()).toContain("Checked from outside");
    writeFileSync(config, "RUNVO_PROJECT=runvo-test\nRUNVO_INSTALLATION=restored\n");
    const previous = readFileSync(calls, "utf8");
    expect(run("resume").exitCode).toBe(0);
    expect(readFileSync(calls, "utf8")).toBe(previous);
    writeFileSync(config, "RUNVO_PROJECT=runvo-test\nRUNVO_INSTALLATION=hooks-test\n");
    expect(run("off").exitCode).toBe(0);
    expect(existsSync(join(state, "hooks-on"))).toBe(false);
    const disabled = readFileSync(calls, "utf8");
    expect(disabled).toContain("funnel reset");
    expect(disabled).toContain("logout");
    expect(disabled).toContain("rm -s -f runvo-hooks");
    expect(disabled).toContain("volume rm hooks-test-hooks-tailscale");
    expect(run("resume").exitCode).toBe(0);
    expect(readFileSync(calls, "utf8")).toBe(disabled);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
