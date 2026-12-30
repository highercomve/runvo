// Real setup & start end-to-end test (item 16).
// Always runs fast unit checks (refusing uid 0/1000, copied folder refusal).
// Full Docker lifecycle test runs only when RUNVO_DOCKER=1.
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");

function parseEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

describe("setup and start guards", () => {
  test("first setup keeps the server running when the private address appears", () => {
    const base = mkdtempSync(join(tmpdir(), "runvo first setup "));
    try {
      cpSync(join(REPO, "start"), join(base, "start"));
      cpSync(join(REPO, "setup"), join(base, "setup"));
      cpSync(join(REPO, "docker/agent-home.sh"), join(base, "docker/agent-home.sh"));
      cpSync(join(REPO, "docker/backup-folder.sh"), join(base, "docker/backup-folder.sh"));
      chmodSync(join(base, "start"), 0o755);
      chmodSync(join(base, "setup"), 0o755);
      expect(
        Bun.spawnSync([join(base, "setup")], { env: { ...process.env, RUNVO_SKIP_DOCKER: "1" } })
          .exitCode,
      ).toBe(0);
      mkdirSync(join(base, ".runvo"), { recursive: true });
      writeFileSync(join(base, ".runvo/installation.json"), '{"ready":true}');
      const bin = join(base, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "docker"),
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$RUNVO_TEST_CALLS"\ncase "$*" in *"logs --no-color tailscale"*) echo "Tailscale ready: https://runvo.example.ts.net";; "volume inspect -f"*) name="${5%-agent-home-claude}"; echo "$name/agent-home-claude";; esac\n',
      );
      writeFileSync(join(bin, "curl"), "#!/bin/sh\necho '{\"needsSetUp\":true}'\n");
      chmodSync(join(bin, "docker"), 0o755);
      chmodSync(join(bin, "curl"), 0o755);
      const calls = join(base, "calls");
      const result = Bun.spawnSync([join(base, "start")], {
        cwd: base,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNVO_TEST_CALLS: calls,
          RUNVO_TS_WAIT_SECONDS: "2",
        },
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("your setup code stays the same");
      expect(readFileSync(calls, "utf8")).not.toContain("up -d --wait --wait-timeout 60 server");
      expect(parseEnv(join(base, ".runvo.env")).RUNVO_PRIVATE_ADDRESS).toBe(
        "https://runvo.example.ts.net",
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("server refuses to start as user 1000", async () => {
    // Only asserts uid refusal when invoked as uid 0 or 1000.
    const uid = process.getuid?.();
    if (uid !== 0 && uid !== 1000) return;
    const proc = Bun.spawn(["bun", "apps/server/src/main.ts"], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(1);
    expect(err).toContain("Refusing to start the server as user");
  });

  test("setup and start refuse a copied folder whose RUNVO_HOME does not match (row 39)", () => {
    const base = mkdtempSync(join(tmpdir(), "runvo copy test "));
    try {
      const first = join(base, "first install");
      const copied = join(base, "copied install");
      mkdirSync(first, { recursive: true });
      mkdirSync(copied, { recursive: true });
      cpSync(join(REPO, "setup"), join(first, "setup"));
      cpSync(join(REPO, "docker/agent-home.sh"), join(first, "docker/agent-home.sh"));
      cpSync(join(REPO, "docker/backup-folder.sh"), join(first, "docker/backup-folder.sh"));
      cpSync(join(REPO, "start"), join(first, "start"));
      chmodSync(join(first, "setup"), 0o755);
      chmodSync(join(first, "start"), 0o755);

      const s1 = Bun.spawnSync([join(first, "setup")], {
        env: { ...process.env, RUNVO_SKIP_DOCKER: "1" },
      });
      expect(s1.exitCode).toBe(0);
      const env1 = parseEnv(join(first, ".runvo.env"));
      expect(env1.RUNVO_HOME).toBe(first);
      expect(env1.RUNVO_PRIVATE_PORT).toBeUndefined();

      cpSync(join(first, "setup"), join(copied, "setup"));
      cpSync(join(first, "docker/agent-home.sh"), join(copied, "docker/agent-home.sh"));
      cpSync(join(first, "docker/backup-folder.sh"), join(copied, "docker/backup-folder.sh"));
      cpSync(join(first, "start"), join(copied, "start"));
      cpSync(join(first, ".runvo.env"), join(copied, ".runvo.env"));
      mkdirSync(join(copied, ".runvo"), { recursive: true });
      writeFileSync(
        join(copied, ".runvo/installation.json"),
        JSON.stringify({ id: env1.RUNVO_INSTALLATION, ready: true }),
      );

      const s2 = Bun.spawnSync([join(copied, "setup")], {
        env: { ...process.env, RUNVO_SKIP_DOCKER: "1" },
      });
      expect(s2.exitCode).toBe(1);
      expect(s2.stderr.toString()).toContain("RUNVO_HOME");

      const st = Bun.spawnSync([join(copied, "start")], { env: { ...process.env } });
      expect(st.exitCode).toBe(1);
      expect(st.stderr.toString()).toContain("RUNVO_HOME");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

const runDocker = process.env.RUNVO_DOCKER === "1";

describe.skipIf(!runDocker)("real Docker setup and start", () => {
  test("sets up and starts in a folder with spaces, verifies status, signs up, restarts, and adds a second installation", async () => {
    const base = mkdtempSync(join(tmpdir(), "runvo e2e "));
    const install1 = join(base, "install one");
    const install2 = join(base, "install two");
    const testId = randomBytes(6).toString("hex");
    const label = `runvo.test=setup-${testId}`;
    const createdIds: string[] = [];
    const createdImages: string[] = [];
    const createdProjects: string[] = [];

    const copyRepo = (dest: string) => {
      cpSync(REPO, dest, {
        recursive: true,
        filter: (src) => {
          const rel = src.slice(REPO.length);
          if (!rel) return true;
          if (
            rel.startsWith("/.git") ||
            rel.startsWith("/node_modules") ||
            rel.includes("/node_modules/")
          )
            return false;
          if (rel.startsWith("/.runvo")) return false;
          return true;
        },
      });
    };

    const cleanupInstall = (dir: string) => {
      const envFile = join(dir, ".runvo.env");
      if (!existsSync(envFile)) return;
      const env = parseEnv(envFile);
      const composeFile = join(dir, "docker/compose.prod.yml");
      if (env.RUNVO_PROJECT) {
        Bun.spawnSync([
          "docker",
          "compose",
          "-p",
          env.RUNVO_PROJECT,
          "-f",
          composeFile,
          "--env-file",
          envFile,
          "down",
        ]);
        createdProjects.push(env.RUNVO_PROJECT);
      }
      if (env.RUNVO_INSTALLATION) {
        createdIds.push(env.RUNVO_INSTALLATION);
        const claims = Bun.spawnSync([
          "docker",
          "ps",
          "-aq",
          "--filter",
          `label=runvo.installation=${env.RUNVO_INSTALLATION}`,
          "--filter",
          "label=runvo.role=live_claim",
        ])
          .stdout.toString()
          .trim()
          .split("\n")
          .filter(Boolean);
        if (claims.length) Bun.spawnSync(["docker", "rm", "-f", ...claims]);
        const volumes = Bun.spawnSync([
          "docker",
          "volume",
          "ls",
          "-q",
          "--filter",
          `label=${label}`,
          "--filter",
          `label=runvo.installation=${env.RUNVO_INSTALLATION}`,
        ])
          .stdout.toString()
          .trim()
          .split("\n")
          .filter(Boolean);
        if (volumes.length) Bun.spawnSync(["docker", "volume", "rm", ...volumes]);
      }
      for (const key of [
        "RUNVO_SERVER_IMAGE",
        "RUNVO_RUNNER_IMAGE",
        "RUNVO_PROXY_IMAGE",
        "RUNVO_SETUP_IMAGE",
        "RUNVO_TOOL_GH_IMAGE",
        "RUNVO_TOOL_GLAB_IMAGE",
      ]) {
        if (env[key]) createdImages.push(env[key]);
      }
      if (env.RUNVO_INSTALLATION) {
        createdImages.push(`runvo-${env.RUNVO_INSTALLATION.slice(0, 12)}-helper:local`);
        for (const tool of ["gh", "glab"])
          createdImages.push(`runvo-${env.RUNVO_INSTALLATION.slice(0, 12)}-tool-${tool}:local`);
        for (const key of Object.keys(env).filter(
          (key) => /^RUNVO_AGENT_[A-Z]+_IMAGE$/.test(key) && env[key],
        )) {
          const cli = key.slice("RUNVO_AGENT_".length, -"_IMAGE".length).toLowerCase();
          createdImages.push(`runvo-${env.RUNVO_INSTALLATION.slice(0, 12)}-agent-${cli}:local`);
        }
      }
    };

    // Replace tailscale image with a local stand-in (no outside requests).
    const standinTag = `runvo-setup-${testId}-ts-standin:local`;
    const standinDir = join(base, "ts standin");
    mkdirSync(standinDir, { recursive: true });
    writeFileSync(
      join(standinDir, "Dockerfile"),
      [
        "FROM runvo-helper-test",
        "USER 0:0",
        // Returns 1.2.3.4 on first netcheck, then 5.6.7.8 on subsequent calls (no outside request,
        // nothing printed).
        'RUN printf \'#!/bin/sh\\nif [ "$1" = "--socket=/tmp/ts.sock" ]; then shift; fi\\nif [ "$1" = "netcheck" ]; then c=/tmp/nc.count; n=$(cat "$c" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$c"; if [ "$n" -eq 1 ]; then echo "{\\"GlobalV4\\":\\"1.2.3.4:1234\\"}"; else echo "{\\"GlobalV4\\":\\"5.6.7.8:1234\\"}"; fi; exit 0; fi\\nif [ "$1" = "status" ]; then echo "{\\"BackendState\\":\\"NeedsLogin\\",\\"Self\\":{\\"DNSName\\":\\"\\"}}"; exit 0; fi\\nexit 0\\n\' > /usr/local/bin/tailscale && chmod +x /usr/local/bin/tailscale',
        "RUN printf '#!/bin/sh\\nexec sleep 300\\n' > /usr/local/bin/tailscaled && chmod +x /usr/local/bin/tailscaled",
        'CMD ["sleep", "infinity"]',
      ].join("\n"),
    );

    try {
      const buildStandin = Bun.spawnSync([
        "docker",
        "build",
        "--label",
        label,
        "-t",
        standinTag,
        standinDir,
      ]);
      expect(buildStandin.exitCode).toBe(0);
      createdImages.push(standinTag);

      copyRepo(install1);
      for (const cli of ["codex", "agy"])
        rmSync(join(install1, "docker", `Dockerfile.agent-${cli}`), { force: true });
      // Pin stand-in Tailscale entrypoint by overriding image in env after setup creates it.
      const tSetup0 = Date.now();
      const setup1 = Bun.spawnSync([join(install1, "setup")], {
        cwd: install1,
        env: { ...process.env, RUNVO_BUILD_LABEL: label },
      });
      const setupMs = Date.now() - tSetup0;
      if (setup1.exitCode !== 0) {
        console.error(setup1.stdout.toString(), setup1.stderr.toString());
      }
      expect(setup1.exitCode).toBe(0);

      const envFile1 = join(install1, ".runvo.env");
      const env1 = parseEnv(envFile1);
      expect(env1.RUNVO_BACKUP_FOLDER).toBe(`'${join(install1, "backups")}'`);
      expect(env1.RUNVO_TOOL_GH_IMAGE).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(env1.RUNVO_TOOL_GLAB_IMAGE).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(env1.RUNVO_HELPER_IMAGE).toMatch(/^sha256:/);
      expect(env1.RUNVO_PRIVATE_PORT).toBeUndefined();
      writeFileSync(
        envFile1,
        `${readFileSync(envFile1, "utf8")}RUNVO_TAILSCALE_IMAGE=${standinTag}\n`,
      );
      // Override tailscale entrypoint for the offline stand-in.
      const compose1 = join(install1, "docker/compose.prod.yml");
      const composeText = readFileSync(compose1, "utf8")
        .replaceAll("restart: unless-stopped", "restart: unless-stopped\n    mem_limit: 2g")
        .replace(
          'entrypoint: ["/bin/sh", "/tailscale-entry.sh"]',
          'entrypoint: ["/bin/sh", "-c", "TS_OUTSIDE_INTERVAL=1 TS_POLL_SECONDS=1 exec /bin/sh /tailscale-entry.sh"]',
        );
      writeFileSync(compose1, composeText);

      const tStart0 = Date.now();
      const start1 = Bun.spawnSync([join(install1, "start")], {
        cwd: install1,
        env: { ...process.env, RUNVO_TS_WAIT_SECONDS: "0" },
      });
      const startMs = Date.now() - tStart0;
      if (start1.exitCode !== 0) {
        console.error(start1.stdout.toString(), start1.stderr.toString());
        const rcid = Bun.spawnSync([
          "docker",
          "compose",
          "-p",
          env1.RUNVO_PROJECT ?? "",
          "-f",
          compose1,
          "--env-file",
          envFile1,
          "ps",
          "-q",
          "runner",
        ])
          .stdout.toString()
          .trim();
        if (rcid) {
          console.error(
            "runner ls:",
            Bun.spawnSync([
              "docker",
              "exec",
              rcid,
              "ls",
              "-la",
              "/run/runvo",
              "/run/runvo-proxy",
            ]).stdout.toString(),
          );
          console.error(
            "runner state:",
            Bun.spawnSync([
              "docker",
              "inspect",
              "--format",
              "{{json .State}}",
              rcid,
            ]).stdout.toString(),
          );
        }
      }
      expect(start1.exitCode).toBe(0);
      const serverId = Bun.spawnSync([
        "docker",
        "compose",
        "-p",
        env1.RUNVO_PROJECT ?? "",
        "-f",
        compose1,
        "--env-file",
        envFile1,
        "ps",
        "-q",
        "server",
      ])
        .stdout.toString()
        .trim();
      const binds = Bun.spawnSync([
        "docker",
        "inspect",
        "-f",
        '{{range .Mounts}}{{if eq .Type "bind"}}{{println .Source .Destination}}{{end}}{{end}}',
        serverId,
      ]);
      expect(binds.exitCode).toBe(0);
      expect(binds.stdout.toString().trim()).toBe(`${join(install1, "backups")} /backups`);
      expect(start1.stdout.toString()).toContain("Runvo is running at http://localhost:");
      expect(start1.stdout.toString()).toContain("./start logs server");

      const baseUrl = `http://127.0.0.1:${env1.RUNVO_PORT}`;
      const origin = `http://localhost:${env1.RUNVO_PORT}`;

      // 1. Check system.status before setup, and verify server (uid 2000) can connect to runner's
      // socket.
      const sockCheck = Bun.spawnSync([
        "docker",
        "compose",
        "-p",
        env1.RUNVO_PROJECT ?? "",
        "-f",
        compose1,
        "--env-file",
        envFile1,
        "exec",
        "-T",
        "server",
        "bun",
        "-e",
        "import { connect } from 'node:net'; const c = connect('/run/runvo/runner.sock', () => { console.log('uid=' + process.getuid?.()); c.end(); process.exit(0); }); c.on('error', (e) => { console.error(e); process.exit(1); });",
      ]);
      expect(sockCheck.exitCode).toBe(0);
      expect(sockCheck.stdout.toString().trim()).toBe("uid=2000");

      // Verify outside.json updates to the second address (after tailscale-entry.sh socket wait)
      // and runner sees it read-only.
      let parsedOutside: { addresses: string[]; readAt: number } | undefined;
      for (let i = 0; i < 20; i++) {
        const runnerRead = Bun.spawnSync([
          "docker",
          "compose",
          "-p",
          env1.RUNVO_PROJECT ?? "",
          "-f",
          compose1,
          "--env-file",
          envFile1,
          "exec",
          "-T",
          "runner",
          "cat",
          "/var/lib/runvo-outside/outside.json",
        ]);
        if (runnerRead.exitCode === 0) {
          parsedOutside = JSON.parse(runnerRead.stdout.toString()) as {
            addresses: string[];
            readAt: number;
          };
          if (parsedOutside.addresses[0] === "5.6.7.8") break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      expect(parsedOutside?.addresses).toEqual(["5.6.7.8"]);
      expect(typeof parsedOutside?.readAt).toBe("number");
      // Runner must NOT be able to write to the outside volume.
      const runnerWrite = Bun.spawnSync([
        "docker",
        "compose",
        "-p",
        env1.RUNVO_PROJECT ?? "",
        "-f",
        compose1,
        "--env-file",
        envFile1,
        "exec",
        "-T",
        "runner",
        "sh",
        "-c",
        "touch /var/lib/runvo-outside/bad 2>/dev/null",
      ]);
      expect(runnerWrite.exitCode).not.toBe(0);
      // Verify ./start did NOT write RUNVO_DETECTED_OUTSIDE_ADDRESSES into .runvo.env.
      expect(parseEnv(envFile1).RUNVO_DETECTED_OUTSIDE_ADDRESSES).toBeUndefined();

      const hooks = `http://127.0.0.1:${env1.RUNVO_HOOKS_PORT}`;
      const hooksOnly = await fetch(`${hooks}/api/system.status`);
      expect(hooksOnly.status).toBe(404);
      expect(await hooksOnly.text()).toBe("Not found.");
      expect(hooksOnly.headers.has("set-cookie")).toBe(false);
      const path = "/hooks/01900000-0000-7000-8000-000000000001";
      expect((await fetch(hooks + path, { method: "POST", body: "{}" })).status).toBe(401);
      expect((await fetch(baseUrl + path, { method: "POST", body: "{}" })).status).toBe(404);

      const statusRes = await fetch(`${baseUrl}/api/system.status`);
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        ok: boolean;
        value: { needsSetUp: boolean; locked?: string };
      };
      expect(statusBody.ok).toBe(true);
      expect(statusBody.value.needsSetUp).toBe(true);
      expect(statusBody.value.locked).toBeUndefined();

      // 2. Read setup code from server log and sign up.
      const logs = Bun.spawnSync([
        "docker",
        "compose",
        "-p",
        env1.RUNVO_PROJECT ?? "",
        "-f",
        compose1,
        "--env-file",
        envFile1,
        "logs",
        "--no-color",
        "server",
      ]);
      const match = logs.stdout.toString().match(/Setup code, valid for 15 minutes:\s*(\S+)/);
      expect(match?.[1]).toBeTruthy();
      const code = match?.[1] ?? "";
      const password = "test-owner-password-123";

      const setupAccount = await fetch(`${baseUrl}/api/person.set_up`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ input: { code, name: "Owner", password }, request: "setup-1" }),
      });
      expect(setupAccount.status).toBe(200);
      const setupJson = (await setupAccount.json()) as { ok: boolean };
      expect(setupJson.ok).toBe(true);

      // 3. Stop and start again; verify fast stop, data persistence, and no setup-code hint once
      // owner exists.
      const tStop0 = Date.now();
      const stop1 = Bun.spawnSync([join(install1, "start"), "stop"], { cwd: install1 });
      const stopMs = Date.now() - tStop0;
      expect(stop1.exitCode).toBe(0);
      expect(stopMs).toBeLessThan(8000);

      const restart1 = Bun.spawnSync([join(install1, "start")], {
        cwd: install1,
        env: { ...process.env, RUNVO_TS_WAIT_SECONDS: "0" },
      });
      expect(restart1.exitCode).toBe(0);
      expect(restart1.stdout.toString()).not.toContain("./start logs server");

      // A forgotten password is replaced from this computer, without a restart.
      const replaced = "another-owner-password-456";
      const reset = Bun.spawnSync([join(install1, "setup"), "password"], {
        cwd: install1,
        stdin: Buffer.from(`${replaced}\n${replaced}\n`),
      });
      expect(reset.exitCode, reset.stderr.toString()).toBe(0);
      const forgotten = await fetch(`${baseUrl}/api/person.sign_in`, {
        method: "POST",
        headers: { origin },
        body: JSON.stringify({ input: { password }, request: "forgotten-1" }),
      });
      expect(forgotten.status).toBe(403);
      console.log(
        `timings: setup=${(setupMs / 1000).toFixed(1)}s start=${(startMs / 1000).toFixed(1)}s stop=${(stopMs / 1000).toFixed(1)}s`,
      );

      const signIn = await fetch(`${baseUrl}/api/person.sign_in`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ input: { password: replaced }, request: "signin-1" }),
      });
      expect(signIn.status).toBe(200);
      const signInJson = (await signIn.json()) as { ok: boolean };
      expect(signInJson.ok).toBe(true);

      // 4. Set up a second installation beside the first.
      expect(Bun.spawnSync([join(install1, "start"), "stop"], { cwd: install1 }).exitCode).toBe(0);
      copyRepo(install2);
      for (const cli of ["codex", "agy"]) {
        writeFileSync(
          join(install2, "docker", `Dockerfile.agent-${cli}`),
          'FROM runvo-helper-test\nCMD ["true"]\n',
        );
      }
      const setup2 = Bun.spawnSync([join(install2, "setup")], {
        cwd: install2,
        env: { ...process.env, RUNVO_BUILD_LABEL: label },
      });
      expect(setup2.exitCode).toBe(0);
      const env2 = parseEnv(join(install2, ".runvo.env"));
      expect(env2.RUNVO_INSTALLATION).not.toBe(env1.RUNVO_INSTALLATION);
      expect(env2.RUNVO_PORT).not.toBe(env1.RUNVO_PORT);
      expect(env2.RUNVO_TS_NAME).not.toBe(env1.RUNVO_TS_NAME);
      expect(env2.RUNVO_SERVER_IMAGE).not.toBe(env1.RUNVO_SERVER_IMAGE);
      for (const cli of ["codex", "agy"]) {
        const key = `RUNVO_AGENT_${cli.toUpperCase()}`;
        expect(env1[`${key}_IMAGE`]).toBeUndefined();
        expect(env2[`${key}_IMAGE`]).toMatch(/^sha256:/);
        expect(env2[`${key}_FOLDER`]).toBe(`/var/lib/runvo-agent-${cli}`);
        const volume = Bun.spawnSync([
          "docker",
          "volume",
          "inspect",
          "-f",
          '{{index .Labels "runvo.volume"}}',
          `${env2.RUNVO_INSTALLATION}-agent-home-${cli}`,
        ]);
        expect(volume.stdout.toString().trim()).toBe(`agent-home-${cli}`);
      }
    } finally {
      cleanupInstall(install2);
      cleanupInstall(install1);
      for (const img of [...new Set(createdImages)]) {
        Bun.spawnSync(["docker", "rmi", img]);
      }
      rmSync(base, { recursive: true, force: true });
    }
  }, 300_000);
});
