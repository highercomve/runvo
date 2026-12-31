import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  createBackup,
  newRecoveryKey,
  readRecoveryKey,
  sealMaster,
} from "../../packages/db/src/index";
import { createStore, openStore } from "../../packages/db/src/store";

const enabled = process.env.RUNVO_DOCKER === "1";
const repo = resolve(import.meta.dir, "../..");

function docker(args: string[]) {
  return Bun.spawnSync(["docker", ...args]);
}

function copyRepo(to: string) {
  cpSync(repo, to, {
    recursive: true,
    filter: (source) => {
      const relative = source.slice(repo.length);
      return (
        !relative.startsWith("/.git") &&
        !relative.startsWith("/node_modules") &&
        !relative.includes("/node_modules/") &&
        !relative.startsWith("/.runvo")
      );
    },
  });
}

function envId(file: string): string {
  return readFileSync(file, "utf8").match(/^RUNVO_INSTALLATION=(.+)$/m)?.[1] ?? "";
}

test.skipIf(!enabled)(
  "real Docker: running and stopped backup restore a new standby installation",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "runvo-backup-docker-"));
    const label = `runvo.test=backup-${randomBytes(6).toString("hex")}`;
    const original = join(root, "original");
    const restored = join(root, "restored");
    const backups = join(root, "backups");
    try {
      copyRepo(original);
      copyRepo(restored);
      mkdirSync(backups);
      const first = Bun.spawnSync([join(original, "setup")], {
        cwd: original,
        env: { ...process.env, RUNVO_BUILD_LABEL: label },
      });
      expect(first.exitCode, first.stderr.toString()).toBe(0);
      const oldId = envId(join(original, ".runvo.env"));
      const envFile = join(original, ".runvo.env");
      writeFileSync(
        envFile,
        `${readFileSync(envFile, "utf8").replace(/^RUNVO_LABELS=.*$/m, "RUNVO_LABELS=")}RUNVO_OUTSIDE_ADDRESSES=1.1.1.1\n`,
      );
      const compose = join(original, "docker/compose.prod.yml");
      const project = readFileSync(envFile, "utf8").match(/^RUNVO_PROJECT=(.+)$/m)?.[1] ?? "";
      const up = docker([
        "compose",
        "-p",
        project,
        "-f",
        compose,
        "--env-file",
        envFile,
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        "60",
        "proxy",
        "runner",
        "server",
      ]);
      expect(up.exitCode, up.stderr.toString()).toBe(0);
      const claimName = `runvo-live-${oldId}`;
      let claim = "";
      for (let i = 0; i < 60; i++) {
        claim = docker(["ps", "-aq", "--filter", `name=^/${claimName}$`])
          .stdout.toString()
          .trim();
        if (claim) break;
        await Bun.sleep(250);
      }
      if (!claim) {
        const runnerLogs = docker([
          "compose",
          "-p",
          project,
          "-f",
          compose,
          "--env-file",
          envFile,
          "logs",
          "--no-color",
          "--tail",
          "25",
          "runner",
          "server",
        ]);
        throw new Error(
          `The live claim did not appear: ${runnerLogs.stdout.toString()} ${runnerLogs.stderr.toString()}`,
        );
      }
      expect(
        docker(["inspect", "--format", '{{index .Config.Labels "runvo.test"}}', claim])
          .stdout.toString()
          .trim(),
      ).toBe(label.slice("runvo.test=".length));
      const port = readFileSync(envFile, "utf8").match(/^RUNVO_PORT=(.+)$/m)?.[1] ?? "";
      const origin = `http://localhost:${port}`;
      const baseUrl = `http://127.0.0.1:${port}`;
      const logs = docker([
        "compose",
        "-p",
        project,
        "-f",
        compose,
        "--env-file",
        envFile,
        "logs",
        "--no-color",
        "server",
      ]);
      const code =
        logs.stdout.toString().match(/Setup code, valid for 15 minutes:\s*(\S+)/)?.[1] ?? "";
      expect(code).not.toBe("");
      const password = "backup-test-owner-password";
      const signedUp = await fetch(`${baseUrl}/api/person.set_up`, {
        method: "POST",
        headers: { origin },
        body: JSON.stringify({ input: { code, name: "Owner", password }, request: "owner-setup" }),
      });
      expect(((await signedUp.json()) as { ok: boolean }).ok).toBe(true);
      const ownerCookie = signedUp.headers.get("set-cookie")?.split(";")[0] ?? "";
      const ownerMe = (await (
        await fetch(`${baseUrl}/api/person.me`, { headers: { cookie: ownerCookie } })
      ).json()) as { value: { csrf: string } };
      const ownerCall = async (action: string, input: unknown, request: string) =>
        (
          await fetch(
            `${baseUrl}/api/${action}${action === "run.get" || action === "run.files" ? `?input=${encodeURIComponent(JSON.stringify(input))}` : ""}`,
            {
              method: action === "run.get" || action === "run.files" ? "GET" : "POST",
              headers: { origin, cookie: ownerCookie, "x-runvo-csrf": ownerMe.value.csrf },
              ...(action === "run.get" || action === "run.files"
                ? {}
                : { body: JSON.stringify({ input, request }) }),
            },
          )
        ).json() as Promise<{
          ok: boolean;
          value?:
            | { id?: string; run?: string; state?: string; name?: string }[]
            | { id?: string; run?: string; state?: string };
          problems?: { text: string }[];
        }>;
      const createdProject = await ownerCall("project.save", { name: "Proof" }, "proof-project");
      expect(createdProject.ok, JSON.stringify(createdProject)).toBe(true);
      const proofProject = (createdProject.value as { id: string }).id;
      const createdPipeline = await ownerCall(
        "pipeline.save",
        {
          project: proofProject,
          yaml: 'version: 1\nname: Proof\nsteps:\n  - id: one\n    type: script\n    image: alpine:3\n    run: echo saved > "$RUNVO_ARTIFACTS/proof.txt"\n',
        },
        "proof-pipeline",
      );
      expect(createdPipeline.ok, JSON.stringify(createdPipeline)).toBe(true);
      const proofPipeline = (createdPipeline.value as { id: string }).id;
      const startedRun = await ownerCall(
        "start.now",
        { pipeline: proofPipeline, inputs: {} },
        "proof-start",
      );
      expect(startedRun.ok, JSON.stringify(startedRun)).toBe(true);
      const proofRun = (startedRun.value as { run: string }).run;
      let proofState = "";
      let proofResult: unknown;
      for (let i = 0; i < 120; i++) {
        const found = await ownerCall("run.get", { id: proofRun }, `proof-get-${i}`);
        proofResult = found;
        proofState = (found.value as { state?: string })?.state ?? "";
        if (proofState === "succeeded" || proofState === "failed") break;
        await Bun.sleep(500);
      }
      expect(proofState, JSON.stringify(proofResult)).toBe("succeeded");
      const proofFiles = await ownerCall("run.files", { id: proofRun }, "proof-files");
      expect(
        (proofFiles.value as { name: string }[]).some((file) => file.name === "proof.txt"),
      ).toBe(true);
      const runningBackup = Bun.spawnSync([join(original, "backup")], {
        cwd: original,
        env: { ...process.env, PATH: "/usr/bin:/bin" },
      });
      expect(runningBackup.exitCode, runningBackup.stderr.toString()).toBe(0);
      const runningPath = runningBackup.stdout.toString().match(/^Backup: (.+)$/m)?.[1] ?? "";
      const status = await fetch(`${baseUrl}/api/system.backups?input=%7B%7D`, {
        headers: { cookie: ownerCookie },
      });
      expect(await status.json()).toMatchObject({
        ok: true,
        value: {
          files: [
            expect.objectContaining({
              name: basename(runningPath),
              source: "manual",
              sealed: false,
            }),
          ],
        },
      });
      const refusedFolder = join(root, "refused");
      copyRepo(refusedFolder);
      const refusedUnsealed = Bun.spawnSync([join(refusedFolder, "setup"), "--from", runningPath], {
        cwd: refusedFolder,
        env: { ...process.env, PATH: "/usr/bin:/bin", RUNVO_BUILD_LABEL: label },
      });
      expect(refusedUnsealed.exitCode).not.toBe(0);
      expect(refusedUnsealed.stderr.toString()).toContain(
        "This backup is not sealed. Nobody can tell whether it was changed.",
      );
      const restoredSetup = Bun.spawnSync(
        [join(restored, "setup"), "--from", runningPath, "--yes-unsealed"],
        {
          cwd: restored,
          env: { ...process.env, PATH: "/usr/bin:/bin", RUNVO_BUILD_LABEL: label },
        },
      );
      expect(
        restoredSetup.exitCode,
        `${restoredSetup.stdout.toString()}\n${restoredSetup.stderr.toString()}`,
      ).toBe(0);
      const restoredEnv = join(restored, ".runvo.env");
      const restoredProject =
        readFileSync(restoredEnv, "utf8").match(/^RUNVO_PROJECT=(.+)$/m)?.[1] ?? "";
      const restoredCompose = join(restored, "docker/compose.prod.yml");
      const restoredUp = docker([
        "compose",
        "-p",
        restoredProject,
        "-f",
        restoredCompose,
        "--env-file",
        restoredEnv,
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        "60",
        "proxy",
        "runner",
        "server",
      ]);
      expect(restoredUp.exitCode, restoredUp.stderr.toString()).toBe(0);
      const restoredPort = readFileSync(restoredEnv, "utf8").match(/^RUNVO_PORT=(.+)$/m)?.[1] ?? "";
      const restoredOrigin = `http://localhost:${restoredPort}`;
      const restoredUrl = `http://127.0.0.1:${restoredPort}`;
      const signIn = await fetch(`${restoredUrl}/api/person.sign_in`, {
        method: "POST",
        headers: { origin: restoredOrigin },
        body: JSON.stringify({ input: { password }, request: "restored-sign-in" }),
      });
      expect(((await signIn.json()) as { ok: boolean }).ok).toBe(true);
      const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
      const me = (await (
        await fetch(`${restoredUrl}/api/person.me`, { headers: { cookie } })
      ).json()) as { value: { csrf: string } };
      const restoredFiles = (await (
        await fetch(
          `${restoredUrl}/api/run.files?input=${encodeURIComponent(JSON.stringify({ id: proofRun }))}`,
          { headers: { cookie } },
        )
      ).json()) as {
        value?: { name: string }[];
      };
      expect(restoredFiles.value?.some((file) => file.name === "proof.txt")).toBe(true);
      const callGoLive = async (request: string) =>
        (
          await fetch(`${restoredUrl}/api/system.go_live`, {
            method: "POST",
            headers: { origin: restoredOrigin, cookie, "x-runvo-csrf": me.value.csrf },
            body: JSON.stringify({ input: { confirmOriginalOff: true }, request }),
          })
        ).json() as Promise<{ ok: boolean; problems?: { text: string }[] }>;
      const standby = (await (
        await fetch(`${restoredUrl}/api/system.status`, { headers: { cookie } })
      ).json()) as { value: { standby?: unknown } };
      expect(standby.value.standby).toBeDefined();
      const refusedLive = await callGoLive("before-original-stops");
      expect(refusedLive.ok).toBe(false);
      expect(refusedLive.problems?.[0]?.text).toContain(oldId);
      const wrongStop = Bun.spawnSync([join(original, "setup"), "stop", "not-this-installation"], {
        cwd: original,
      });
      expect(wrongStop.exitCode).not.toBe(0);
      expect(
        docker(["ps", "-aq", "--filter", `name=^/${claimName}$`])
          .stdout.toString()
          .trim(),
      ).not.toBe("");
      const stopped = Bun.spawnSync([join(original, "setup"), "stop", oldId], { cwd: original });
      if (stopped.exitCode !== 0) {
        const runnerLogs = docker([
          "compose",
          "-p",
          project,
          "-f",
          compose,
          "--env-file",
          envFile,
          "logs",
          "--tail",
          "25",
          "runner",
        ]);
        console.error(runnerLogs.stdout.toString(), runnerLogs.stderr.toString());
        console.error(
          docker([
            "ps",
            "-a",
            "--filter",
            `label=runvo.installation=${oldId}`,
            "--format",
            "{{.Names}} {{.Status}}",
          ]).stdout.toString(),
        );
      }
      expect(stopped.exitCode, `${stopped.stdout.toString()}\n${stopped.stderr.toString()}`).toBe(
        0,
      );
      expect(
        docker(["ps", "-aq", "--filter", `name=^/${claimName}$`])
          .stdout.toString()
          .trim(),
      ).toBe("");
      expect((await callGoLive("after-original-stops")).ok).toBe(true);
      expect(
        docker(["inspect", "--format", '{{index .Config.Labels "runvo.installation"}}', claimName])
          .stdout.toString()
          .trim(),
      ).toBe(envId(restoredEnv));
      const backup = Bun.spawnSync([join(original, "backup"), backups], {
        cwd: original,
        env: { ...process.env, PATH: "/usr/bin:/bin" },
      });
      expect(backup.exitCode, backup.stderr.toString()).toBe(0);
      const path = backup.stdout.toString().match(/^Backup: (.+)$/m)?.[1] ?? "";
      expect(existsSync(path)).toBe(true);
      const second = Bun.spawnSync([join(restored, "setup"), "--from", path, "--yes-unsealed"], {
        cwd: restored,
        env: { ...process.env, RUNVO_BUILD_LABEL: label },
      });
      expect(second.exitCode).not.toBe(0);
      const restartOriginal = docker([
        "compose",
        "-p",
        project,
        "-f",
        compose,
        "--env-file",
        envFile,
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        "60",
        "proxy",
        "runner",
        "server",
      ]);
      expect(restartOriginal.exitCode, restartOriginal.stderr.toString()).toBe(0);
      expect(
        docker(["inspect", "--format", '{{index .Config.Labels "runvo.installation"}}', claimName])
          .stdout.toString()
          .trim(),
      ).toBe(envId(restoredEnv));
      const copyServer = docker([
        "compose",
        "-p",
        restoredProject,
        "-f",
        restoredCompose,
        "--env-file",
        restoredEnv,
        "ps",
        "-q",
        "server",
      ])
        .stdout.toString()
        .trim();
      const leftTemp = docker([
        "exec",
        "-u",
        "2000:2000",
        copyServer,
        "sh",
        "-c",
        "mkdir -p /data/backups; touch /data/backups/.snapshot-dead.db",
      ]);
      expect(leftTemp.exitCode, leftTemp.stderr.toString()).toBe(0);
      const restartCopy = docker([
        "compose",
        "-p",
        restoredProject,
        "-f",
        restoredCompose,
        "--env-file",
        restoredEnv,
        "restart",
        "server",
      ]);
      expect(restartCopy.exitCode, restartCopy.stderr.toString()).toBe(0);
      const readyCopy = docker([
        "compose",
        "-p",
        restoredProject,
        "-f",
        restoredCompose,
        "--env-file",
        restoredEnv,
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        "60",
        "server",
      ]);
      expect(readyCopy.exitCode, readyCopy.stderr.toString()).toBe(0);
      const liveCopy = (await (
        await fetch(`${restoredUrl}/api/system.status`, { headers: { cookie } })
      ).json()) as { value: { locked?: string } };
      expect(liveCopy.value.locked).toBeUndefined();
      const cleanedTemp = docker([
        "exec",
        "-u",
        "2000:2000",
        copyServer,
        "sh",
        "-c",
        "test ! -e /data/backups/.snapshot-dead.db",
      ]);
      expect(cleanedTemp.exitCode, cleanedTemp.stderr.toString()).toBe(0);
      const lockedBackup = Bun.spawnSync([join(original, "backup"), backups], {
        cwd: original,
        env: { ...process.env, PATH: "/usr/bin:/bin" },
      });
      expect(lockedBackup.exitCode, lockedBackup.stderr.toString()).toBe(0);
      expect(envId(join(original, ".runvo.env"))).not.toBe(envId(join(restored, ".runvo.env")));
      const newId = envId(join(restored, ".runvo.env"));
      const keys = docker([
        "run",
        "--rm",
        "--label",
        label,
        "--user",
        "0:0",
        "-v",
        `${newId}-keys:/keys:ro`,
        "runvo-helper-test",
        "stat",
        "-c",
        "%u:%g %a %n",
        "/keys",
        "/keys/master.1",
        "/keys/.runvo-installation",
      ]);
      expect(keys.exitCode, keys.stderr.toString()).toBe(0);
      expect(keys.stdout.toString()).toContain("2000:2000 700 /keys");
      expect(keys.stdout.toString()).toContain("2000:2000 600 /keys/master.1");
      const copyRunner = docker([
        "compose",
        "-p",
        restoredProject,
        "-f",
        restoredCompose,
        "--env-file",
        restoredEnv,
        "ps",
        "-q",
        "runner",
      ])
        .stdout.toString()
        .trim();
      expect(docker(["stop", copyRunner]).exitCode).toBe(0);
      const noRunnerStop = Bun.spawnSync([join(restored, "setup"), "stop", newId], {
        cwd: restored,
      });
      expect(noRunnerStop.exitCode).not.toBe(0);
      expect(
        docker(["inspect", "--format", '{{index .Config.Labels "runvo.installation"}}', claimName])
          .stdout.toString()
          .trim(),
      ).toBe(newId);
    } finally {
      for (const folder of [original, restored]) {
        const file = join(folder, ".runvo.env");
        if (!existsSync(file)) continue;
        const project = readFileSync(file, "utf8").match(/^RUNVO_PROJECT=(.+)$/m)?.[1] ?? "";
        docker([
          "compose",
          "-p",
          project,
          "-f",
          join(folder, "docker/compose.prod.yml"),
          "--env-file",
          file,
          "down",
        ]);
        const ownId = envId(file);
        const ownContainers = docker(["ps", "-aq", "--filter", `label=runvo.installation=${ownId}`])
          .stdout.toString()
          .trim()
          .split("\n")
          .filter(Boolean);
        if (ownContainers.length) docker(["rm", "-f", ...ownContainers]);
      }
      const ids = docker(["ps", "-aq", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (ids.length > 0) docker(["rm", "-f", ...ids]);
      const volumeIds = docker(["volume", "ls", "-q", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (volumeIds.length > 0) docker(["volume", "rm", ...volumeIds]);
      const images = docker(["images", "-q", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (images.length > 0) docker(["rmi", ...images]);
      rmSync(root, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!enabled)(
  "real Docker: restore crash point leaves a retryable installation",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "runvo-restore-crash-"));
    const label = `runvo.test=backup-crash-${randomBytes(6).toString("hex")}`;
    try {
      const app = join(root, "source");
      mkdirSync(app);
      const dbPath = join(app, "app.db");
      createStore(dbPath, "original", 1024 * 1024);
      const store = openStore(dbPath, 1024 * 1024, "original");
      const payload = join(app, "slow-restore-file");
      writeFileSync(payload, "");
      truncateSync(payload, 128 * 1024 * 1024);
      store.change((tx) =>
        tx.table("artifacts").add({
          id: "slow-restore-file" as never,
          run: "run" as never,
          step: "one" as never,
          execution: "execution" as never,
          name: "payload",
          size: 128 * 1024 * 1024,
          at: 1,
        }),
      );
      const file = join(root, "source.rvb");
      await createBackup({
        to: file,
        snapshot: (to) => store.snapshot(to),
        filesDir: app,
        logsDir: app,
        installation: "original",
      });
      store.close();
      const install = join(root, "install");
      copyRepo(install);
      const first = Bun.spawn([join(install, "setup"), "--from", file, "--yes-unsealed"], {
        cwd: install,
        env: { ...process.env, PATH: "/usr/bin:/bin", RUNVO_BUILD_LABEL: label },
        stdout: "ignore",
        stderr: "pipe",
      });
      let setupContainer = "";
      // The images are built first, which can take a while.
      while (first.exitCode === null) {
        setupContainer = docker([
          "ps",
          "-q",
          "--filter",
          `label=${label}`,
          "--filter",
          "label=runvo.role=service",
        ])
          .stdout.toString()
          .trim();
        if (setupContainer) break;
        await Bun.sleep(20);
      }
      if (!setupContainer)
        throw new Error(
          `Setup container was not seen; exit ${await first.exited}: ${(await new Response(first.stderr).text()).slice(-1200)}`,
        );
      expect(docker(["pause", setupContainer]).exitCode).toBe(0);
      const overlapping = Bun.spawnSync(
        [join(install, "setup"), "--from", file, "--yes-unsealed"],
        { cwd: install, env: { ...process.env, PATH: "/usr/bin:/bin", RUNVO_BUILD_LABEL: label } },
      );
      expect(overlapping.exitCode).not.toBe(0);
      expect(overlapping.stderr.toString()).toContain("The earlier restore is still working");
      expect(docker(["unpause", setupContainer]).exitCode).toBe(0);
      expect(docker(["kill", setupContainer]).exitCode).toBe(0);
      expect(await first.exited).not.toBe(0);
      expect(
        docker(["images", "-q", "--filter", `label=${label}`])
          .stdout.toString()
          .trim(),
      ).toBe("");
      const state = readFileSync(join(install, ".runvo/installation.json"), "utf8");
      expect(state).toContain('"restore":true');
      const plain = Bun.spawnSync([join(install, "setup")], {
        cwd: install,
        env: { ...process.env, PATH: "/usr/bin:/bin", RUNVO_BUILD_LABEL: label },
      });
      expect(plain.exitCode).not.toBe(0);
      const retried = Bun.spawnSync([join(install, "setup"), "--from", file, "--yes-unsealed"], {
        cwd: install,
        env: { ...process.env, PATH: "/usr/bin:/bin", RUNVO_BUILD_LABEL: label },
      });
      expect(retried.exitCode, `${retried.stdout.toString()}\n${retried.stderr.toString()}`).toBe(
        0,
      );
    } finally {
      const containers = docker(["ps", "-aq", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
      const volumes = docker(["volume", "ls", "-q", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (volumes.length) docker(["volume", "rm", ...volumes]);
      const images = docker(["images", "-q", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (images.length) docker(["rmi", ...images]);
      rmSync(root, { recursive: true, force: true });
    }
  },
  180_000,
);

test.skipIf(!enabled)(
  "real Docker: an older installation without a keys volume starts and claims live",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "runvo-old-install-"));
    const label = `runvo.test=backup-old-${randomBytes(6).toString("hex")}`;
    const install = join(root, "install");
    try {
      copyRepo(install);
      const first = Bun.spawnSync([join(install, "setup")], {
        cwd: install,
        env: { ...process.env, PATH: "/usr/bin:/bin", RUNVO_BUILD_LABEL: label },
      });
      expect(first.exitCode, first.stderr.toString()).toBe(0);
      const envFile = join(install, ".runvo.env");
      const id = envId(envFile);
      expect(docker(["volume", "rm", `${id}-keys`]).exitCode).toBe(0);
      const oldRunning = docker([
        "run",
        "-d",
        "--name",
        `runvo-old-${id}`,
        "--label",
        label,
        "--label",
        `runvo.installation=${id}`,
        "runvo-helper-test",
        "sleep",
        "300",
      ]);
      expect(oldRunning.exitCode, oldRunning.stderr.toString()).toBe(0);
      const mustStop = Bun.spawnSync([join(install, "start")], {
        cwd: install,
        env: {
          ...process.env,
          PATH: "/usr/bin:/bin",
          RUNVO_TS_WAIT_SECONDS: "0",
          RUNVO_BUILD_LABEL: label,
        },
      });
      expect(mustStop.exitCode).not.toBe(0);
      expect(mustStop.stderr.toString()).toContain("./start stop");
      expect(docker(["rm", "-f", oldRunning.stdout.toString().trim()]).exitCode).toBe(0);
      writeFileSync(
        envFile,
        `${readFileSync(envFile, "utf8").replace(/^RUNVO_LABELS=.*$/m, "RUNVO_LABELS=")}RUNVO_TAILSCALE_IMAGE=runvo-helper-test\nRUNVO_OUTSIDE_ADDRESSES=1.1.1.1\n`,
      );
      const compose = join(install, "docker/compose.prod.yml");
      writeFileSync(
        compose,
        readFileSync(compose, "utf8").replace(
          'entrypoint: ["/bin/sh", "/tailscale-entry.sh"]',
          'entrypoint: ["sleep", "300"]',
        ),
      );
      const started = Bun.spawnSync([join(install, "start")], {
        cwd: install,
        env: {
          ...process.env,
          PATH: "/usr/bin:/bin",
          RUNVO_TS_WAIT_SECONDS: "0",
          RUNVO_BUILD_LABEL: label,
        },
      });
      expect(started.exitCode, `${started.stdout.toString()}\n${started.stderr.toString()}`).toBe(
        0,
      );
      let claim = "";
      for (let i = 0; i < 60; i++) {
        claim = docker(["ps", "-aq", "--filter", `name=^/runvo-live-${id}$`])
          .stdout.toString()
          .trim();
        if (claim) break;
        await Bun.sleep(250);
      }
      if (!claim) {
        const project = readFileSync(envFile, "utf8").match(/^RUNVO_PROJECT=(.+)$/m)?.[1] ?? "";
        const details = docker([
          "compose",
          "-p",
          project,
          "-f",
          compose,
          "--env-file",
          envFile,
          "logs",
          "--no-color",
          "--tail",
          "25",
          "runner",
          "server",
        ]);
        throw new Error(
          `The live claim did not appear: ${details.stdout.toString()} ${details.stderr.toString()}`,
        );
      }
      const port = readFileSync(envFile, "utf8").match(/^RUNVO_PORT=(.+)$/m)?.[1] ?? "";
      const origin = `http://localhost:${port}`;
      const url = `http://127.0.0.1:${port}`;
      const project = readFileSync(envFile, "utf8").match(/^RUNVO_PROJECT=(.+)$/m)?.[1] ?? "";
      const logs = docker([
        "compose",
        "-p",
        project,
        "-f",
        compose,
        "--env-file",
        envFile,
        "logs",
        "--no-color",
        "server",
      ]).stdout.toString();
      const code = logs.match(/Setup code, valid for 15 minutes:\s*(\S+)/)?.[1] ?? "";
      expect(code).not.toBe("");
      const signup = await fetch(`${url}/api/person.set_up`, {
        method: "POST",
        headers: { origin },
        body: JSON.stringify({
          input: { code, name: "Owner", password: "unlabeled-test-password" },
          request: "unlabeled-owner",
        }),
      });
      expect(((await signup.json()) as { ok: boolean }).ok).toBe(true);
      const cookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";
      const me = (await (await fetch(`${url}/api/person.me`, { headers: { cookie } })).json()) as {
        value: { csrf: string };
      };
      const post = async (action: string, input: unknown, request: string) =>
        (
          await fetch(`${url}/api/${action}`, {
            method: "POST",
            headers: { origin, cookie, "x-runvo-csrf": me.value.csrf },
            body: JSON.stringify({ input, request }),
          })
        ).json() as Promise<{
          ok: boolean;
          value: { id?: string; run?: string };
        }>;
      const savedProject = await post("project.save", { name: "Proof" }, "unlabeled-project");
      expect(savedProject.ok).toBe(true);
      const savedPipeline = await post(
        "pipeline.save",
        {
          project: savedProject.value.id,
          yaml: "version: 1\nname: Proof\nsteps:\n  - id: one\n    type: script\n    image: alpine:3\n    run: echo ready\n",
        },
        "unlabeled-pipeline",
      );
      expect(savedPipeline.ok).toBe(true);
      const run = await post(
        "start.now",
        { pipeline: savedPipeline.value.id, inputs: {} },
        "unlabeled-run",
      );
      expect(run.ok).toBe(true);
      let state = "";
      for (let i = 0; i < 120; i++) {
        const result = (await (
          await fetch(
            `${url}/api/run.get?input=${encodeURIComponent(JSON.stringify({ id: run.value.run }))}`,
            { headers: { cookie } },
          )
        ).json()) as { value?: { state?: string } };
        state = result.value?.state ?? "";
        if (state === "succeeded" || state === "failed") break;
        await Bun.sleep(500);
      }
      expect(state).toBe("succeeded");
    } finally {
      const file = join(install, ".runvo.env");
      if (existsSync(file)) {
        const project = readFileSync(file, "utf8").match(/^RUNVO_PROJECT=(.+)$/m)?.[1] ?? "";
        docker([
          "compose",
          "-p",
          project,
          "-f",
          join(install, "docker/compose.prod.yml"),
          "--env-file",
          file,
          "down",
        ]);
        const own = docker(["ps", "-aq", "--filter", `label=runvo.installation=${envId(file)}`])
          .stdout.toString()
          .trim()
          .split("\n")
          .filter(Boolean);
        if (own.length) docker(["rm", "-f", ...own]);
      }
      const containers = docker(["ps", "-aq", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
      const volumes = docker(["volume", "ls", "-q", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (volumes.length) docker(["volume", "rm", ...volumes]);
      const images = docker(["images", "-q", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (images.length) docker(["rmi", ...images]);
      rmSync(root, { recursive: true, force: true });
    }
  },
  180_000,
);

test.skipIf(!enabled)(
  "real Docker: a sealed restore reads its recovery key only from a file descriptor",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "runvo-sealed-restore-"));
    const label = `runvo.test=backup-sealed-${randomBytes(6).toString("hex")}`;
    const install = join(root, "install");
    try {
      const app = join(root, "source-app");
      const files = join(root, "source-files");
      const logs = join(root, "source-logs");
      const keys = join(root, "source-keys");
      for (const dir of [app, files, logs, keys]) mkdirSync(dir);
      const dbFile = join(app, "app.db");
      createStore(dbFile, "sealed-source", 1024 * 1024);
      const store = openStore(dbFile, 1024 * 1024, "sealed-source");
      const key = newRecoveryKey();
      const recovery = readRecoveryKey(key);
      if (!recovery.ok) throw new Error("The test recovery key was invalid.");
      const master = randomBytes(32);
      writeFileSync(join(keys, "master.1"), master, { mode: 0o600 });
      writeFileSync(join(keys, "seal"), recovery.value.seal, { mode: 0o600 });
      store.change((tx) => {
        tx.table("settings").add({ id: "keys", value: { current: 1 } });
        tx.table("settings").add({
          id: "recovery",
          value: {
            publicKey: recovery.value.publicKey,
            sealed: sealMaster(master, recovery.value.publicKey),
            version: 1,
            confirmedAt: 1000,
          },
        });
      });
      const archive = join(root, "sealed.rvb");
      const backup = await createBackup({
        to: archive,
        snapshot: (to) => store.snapshot(to),
        filesDir: files,
        logsDir: logs,
        keysDir: keys,
        installation: "sealed-source",
        now: 2000,
      });
      store.close();
      expect(backup.sealed).toBe(true);
      const keyFile = join(root, "recovery-key");
      writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
      copyRepo(install);
      const restored = Bun.spawnSync(
        [
          "bash",
          "-c",
          'exec 3< "$1"; exec "$2" --from "$3" --recovery-key-fd 3',
          "bash",
          keyFile,
          join(install, "setup"),
          archive,
        ],
        {
          cwd: install,
          env: { ...process.env, PATH: "/usr/bin:/bin", RUNVO_BUILD_LABEL: label },
        },
      );
      expect(
        restored.exitCode,
        `${restored.stdout.toString()}\n${restored.stderr.toString()}`,
      ).toBe(0);
      const id = envId(join(install, ".runvo.env"));
      const keyStats = docker([
        "run",
        "--rm",
        "--label",
        label,
        "--user",
        "0:0",
        "-v",
        `${id}-keys:/keys:ro`,
        "runvo-helper-test",
        "stat",
        "-c",
        "%u:%g %a",
        "/keys/master.1",
      ]);
      expect(keyStats.exitCode, keyStats.stderr.toString()).toBe(0);
      expect(keyStats.stdout.toString().trim()).toBe("2000:2000 600");
    } finally {
      const containers = docker(["ps", "-aq", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
      const volumes = docker(["volume", "ls", "-q", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (volumes.length) docker(["volume", "rm", ...volumes]);
      const images = docker(["images", "-q", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (images.length) docker(["rmi", ...images]);
      rmSync(root, { recursive: true, force: true });
    }
  },
  180_000,
);

test.skipIf(!enabled)(
  "real Docker: an orphaned live claim can be released by its holder id",
  () => {
    const label = `runvo.test=orphan-claim-${randomBytes(6).toString("hex")}`;
    const holder = `orphan-${randomBytes(8).toString("hex")}`;
    const claim = `runvo-live-${holder}`;
    try {
      const made = docker([
        "create",
        "--name",
        claim,
        "--label",
        label,
        "--label",
        `runvo.installation=${holder}`,
        "--label",
        "runvo.role=live_claim",
        "--label",
        `runvo.live=${holder}`,
        "runvo-helper-test",
        "true",
      ]);
      expect(made.exitCode, made.stderr.toString()).toBe(0);
      const released = Bun.spawnSync([join(repo, "setup"), "stop", holder], { cwd: repo });
      expect(released.exitCode, released.stderr.toString()).toBe(0);
      expect(
        docker(["ps", "-aq", "--filter", `name=^/${claim}$`])
          .stdout.toString()
          .trim(),
      ).toBe("");
    } finally {
      const own = docker(["ps", "-aq", "--filter", `label=${label}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .filter(Boolean);
      if (own.length) docker(["rm", "-f", ...own]);
    }
  },
);
