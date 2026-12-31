import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const enabled = process.env.RUNVO_DOCKER === "1";
const password = "update-lab-owner-password";

test.skipIf(!enabled)(
  "real Docker: rows 27, 56 and 60 survive update, cancellation and interruptions",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "runvo-update-docker-"));
    const label = `runvo.test=update-${crypto.randomUUID().slice(0, 12)}`;
    const env = {
      ...process.env,
      RUNVO_BUILD_LABEL: label,
      RUNVO_OUTSIDE_ADDRESSES: "1.1.1.1",
      RUNVO_LABELS: JSON.stringify({ "runvo.test": label.slice("runvo.test=".length) }),
    };
    const folder = (part: string) => join(root, part);
    const state = folder(".runvo/update");
    const envValue = (key: string) =>
      readFileSync(folder(".runvo.env"), "utf8").match(new RegExp(`^${key}=(.*)$`, "m"))?.[1] ?? "";
    const active = new Set<ReturnType<typeof Bun.spawn>>();
    function start(args: string[], more: Record<string, string> = {}) {
      const child = Bun.spawn(args, {
        cwd: root,
        env: { ...env, ...more },
        stdout: "pipe",
        stderr: "pipe",
      });
      active.add(child);
      const exited = Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).then(([code, out, err]) => {
        active.delete(child);
        return { code, out, err };
      });
      return { child, exited };
    }

    async function run(args: string[]) {
      const done = await start(args).exited;
      expect(done.code, `${args[0]} failed: ${done.err.slice(-1500)}`).toBe(0);
      return done.out.trim();
    }
    const docker = (...args: string[]) => run(["docker", ...args]);
    async function until(check: () => boolean | Promise<boolean>, label: string, seconds = 45) {
      const end = Date.now() + seconds * 1000;
      while (Date.now() < end) {
        if (await check()) return;
        await Bun.sleep(200);
      }
      throw new Error(`Timed out waiting for ${label}.`);
    }

    async function cut(phase: string, ...args: string[]) {
      const update = start(["./update", ...args], { RUNVO_TEST_UPDATE_PAUSE: phase });
      let finished = false;
      void update.exited.then(() => {
        finished = true;
      });
      await until(
        () => finished || (existsSync(state) && readFileSync(state, "utf8").trim() === phase),
        phase,
        60,
      );
      if (finished) throw new Error((await update.exited).err.slice(-1500));
      update.child.kill(9);
      await update.exited;
      await run(["flock", "-w", "5", folder(".runvo/update.lock"), "true"]);
    }

    try {
      for (const part of [
        "packages",
        "apps",
        "docker",
        "tests/fakes",
        "package.json",
        "bun.lock",
        ".dockerignore",
        "setup",
        "start",
        "backup",
        "update",
      ]) {
        cpSync(join(repo, part), folder(part), {
          recursive: true,
          filter: (source) =>
            !source
              .split("/")
              .some((name) => ["node_modules", "dist", "screenshots"].includes(name)),
        });
      }
      // Keep the real health commands, but shorten their polling interval in this disposable lab.
      for (const part of ["runner", "proxy", "server"]) {
        const dockerfile = folder(`docker/Dockerfile.${part}`);
        writeFileSync(
          dockerfile,
          readFileSync(dockerfile, "utf8").replace("--interval=5s", "--interval=500ms"),
        );
      }
      const composeFile = folder("docker/compose.prod.yml");
      writeFileSync(
        composeFile,
        readFileSync(composeFile, "utf8").replaceAll(
          "restart: unless-stopped",
          "restart: unless-stopped\n    stop_grace_period: 2s\n    mem_limit: 2g",
        ),
      );
      for (const cli of ["codex", "agy"])
        rmSync(folder(`docker/Dockerfile.agent-${cli}`), { force: true });
      await run(["./setup"]);
      writeFileSync(
        folder(".runvo.env"),
        readFileSync(folder(".runvo.env"), "utf8").replace(
          /^RUNVO_AGENT_(?:MOUNTS|CLAUDE_FOLDER)=.*\n/gm,
          "",
        ),
      );
      const id = envValue("RUNVO_INSTALLATION");
      const compose = [
        "compose",
        "-p",
        envValue("RUNVO_PROJECT"),
        "-f",
        folder("docker/compose.prod.yml"),
        "--env-file",
        folder(".runvo.env"),
      ];
      // Seed a fixture owner before start, so the lab never needs to read a setup code from a log.
      await docker(
        "run",
        "--rm",
        "--network",
        "none",
        "--label",
        label,
        "--user",
        "2000:2000",
        "-v",
        `${id}-app:/data`,
        "-e",
        `RUNVO_INSTALLATION=${id}`,
        envValue("RUNVO_SERVER_IMAGE"),
        "bun",
        "-e",
        `
        import { openStore } from "./packages/db/src/index.ts";
        const secret = await Bun.password.hash(${JSON.stringify(password)});
        const db = openStore("/data/app.db", process.env.RUNVO_INSTALLATION);
        db.change((tx) => {
          tx.table("users").add({ id: Bun.randomUUIDv7(), name: "Lab owner", secret, createdAt: Date.now() });
          tx.table("settings").add({ id: "owner_set_up", value: true });
        });
        db.close();
      `,
      );
      await docker(...compose, "up", "-d", "--wait", "proxy", "runner", "server");
      const origin = `http://localhost:${envValue("RUNVO_PORT")}`;
      const signIn = await fetch(`${origin}/api/person.sign_in`, {
        method: "POST",
        headers: { origin },
        body: JSON.stringify({ input: { password } }),
      });
      expect(signIn.ok).toBe(true);
      const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
      const me = await fetch(`${origin}/api/person.me?input=%7B%7D`, { headers: { cookie } });
      const {
        value: { csrf },
      } = await me.json();
      const call = async (name: string, input: unknown, write = false) => {
        const response = await fetch(
          `${origin}/api/${name}${write ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
          {
            method: write ? "POST" : "GET",
            headers: { origin, cookie, "x-runvo-csrf": csrf },
            ...(write && { body: JSON.stringify({ input, request: crypto.randomUUID() }) }),
          },
        );
        return response.json();
      };
      const project = await call("project.save", { name: "Update lab" }, true);
      expect(project.ok).toBe(true);
      async function pipeline(name: string, script: string) {
        const yaml = `version: 1\nname: ${name}\nsteps:\n  - id: one\n    type: script\n    image: alpine:3\n    run: |\n      ${script}\n`;
        const saved = await call("pipeline.save", { project: project.value.id, yaml }, true);
        expect(saved.ok).toBe(true);
        return saved.value.id;
      }
      const blocked = await pipeline(
        "Busy run",
        "while [ ! -f /tmp/release ]; do sleep 1; done; echo finished",
      );
      const quick = await pipeline("Queued run", "echo finished");
      async function startRun(pipeline: string) {
        const start = await call("start.now", { pipeline, inputs: {} }, true);
        expect(start.ok).toBe(true);
        return start.value.run;
      }
      const status = async (id: string) => (await call("run.get", { id })).value?.state;
      const finished = async (id: string) =>
        until(async () => (await status(id)) === "succeeded", "run completion");

      const runningContainer = () =>
        docker("ps", "-q", "--filter", `label=${label}`, "--filter", "label=runvo.role=execution");

      const release = async () => {
        const container = await runningContainer();
        expect(container).toMatch(/^[a-f0-9]+$/);
        await docker("exec", container, "touch", "/tmp/release");
      };

      const actuallyRunning = async (id: string) =>
        until(async () => {
          const step = (await call("run.get", { id })).value?.steps[0];
          if (step?.state === "failed" || step?.state === "lost")
            throw new Error(step.reason ?? "The lab script failed.");
          return step?.state === "running" && Boolean(await runningContainer());
        }, "the script container to start");

      const missing = await startRun(blocked);
      await actuallyRunning(missing);
      await docker("rm", "-f", await runningContainer());
      await until(
        async () => (await call("run.get", { id: missing })).value?.steps[0].state === "lost",
        "the unclear step",
      );
      const lost = await call("run.get", { id: missing });
      const log = await call("run.log", { execution: lost.value.steps[0].executions[0], from: 0 });
      expect(log.value?.missing).toBeTruthy();
      const restarted = await call(
        "run.press",
        { id: missing, button: "restart_step", step: "one", basis: lost.value.basis },
        true,
      );
      expect(restarted.ok).toBe(true);
      await actuallyRunning(missing);
      await release();
      await finished(missing);

      for (const cli of ["codex", "agy"]) {
        expect(
          await docker("volume", "ls", "-q", "--filter", `name=^${id}-agent-home-${cli}$`),
        ).toBe("");
        writeFileSync(
          folder(`docker/Dockerfile.agent-${cli}`),
          'FROM runvo-helper-test\nCMD ["true"]\n',
        );
      }
      writeFileSync(
        folder("packages/db/src/migrations/099.sql"),
        "CREATE TABLE updated_app (one TEXT);",
      );
      mkdirSync(folder("packages/runner/src/start/migrations"), { recursive: true });
      writeFileSync(
        folder("packages/runner/src/start/migrations/099.sql"),
        "CREATE TABLE updated_runner (one TEXT);",
      );
      expect((await start(["./start"]).exited).err).toContain("Run ./update");
      expect((await start(["./setup"]).exited).err).toContain("Run ./update");

      // An installation from before web calls: the update has to find a port, and the app's own may
      // be the usual one.
      writeFileSync(
        folder(".runvo.env"),
        readFileSync(folder(".runvo.env"), "utf8").replace(/^RUNVO_HOOKS_PORT=.*\n/m, ""),
      );
      const first = await startRun(blocked);
      await actuallyRunning(first);
      await cut("drain", "--without-recovery-key");
      expect(envValue("RUNVO_HOOKS_PORT")).toMatch(/^\d+$/);
      expect(envValue("RUNVO_HOOKS_PORT")).not.toBe(envValue("RUNVO_PORT"));
      const waiting = start(["./update", "--without-recovery-key"], {
        RUNVO_TEST_UPDATE_PAUSE: "maintenance",
      });
      let drainExit: Awaited<typeof waiting.exited> | undefined;
      void waiting.exited.then((done) => {
        drainExit = done;
      });
      await until(async () => {
        if (drainExit) throw new Error(drainExit.err.slice(-1500));
        return Boolean((await call("system.status", {})).value?.updating);
      }, "the drain banner");
      const queued = await startRun(quick);
      await Bun.sleep(1300);
      expect(await status(queued)).not.toBe("succeeded");
      await release();
      await until(
        () => readFileSync(state, "utf8").trim() === "maintenance",
        "maintenance checkpoint",
      );
      waiting.child.kill(9);
      await waiting.exited;
      await run(["flock", "-w", "5", folder(".runvo/update.lock"), "true"]);
      await cut("runner", "--without-recovery-key");
      const maintenance = await fetch(`${origin}/api/system.status?input=%7B%7D`);
      expect(maintenance.status).toBe(503);
      expect(maintenance.headers.get("retry-after")).toBe("3");
      await cut("app", "--without-recovery-key");
      await run(["./update", "cancel"]);
      await finished(first);
      await finished(queued);
      const old = await startRun(quick);
      await finished(old);
      await cut("install", "--without-recovery-key");
      const tooLate = await start(["./update", "cancel"]).exited;
      expect(tooLate.code).not.toBe(0);
      expect(tooLate.err).toContain("Run ./update to finish");
      // A cancel that came too late is dropped, and a repaired version replaces the planned one.
      writeFileSync(folder(".runvo/update-cancel"), "requested\n");
      writeFileSync(
        folder("packages/db/src/migrations/100.sql"),
        "CREATE TABLE repaired_app (one TEXT);",
      );
      writeFileSync(
        folder(".runvo.env"),
        `${readFileSync(folder(".runvo.env"), "utf8").trimEnd()}\nRUNVO_LAST_LINE=kept`,
      );
      expect(await run(["./update", "--without-recovery-key"])).toContain("Runvo is up to date.");
      expect(readFileSync(folder(".runvo.env"), "utf8").split("\n")).toContain(
        "RUNVO_LAST_LINE=kept",
      );
      expect(
        await docker(
          "exec",
          await docker(...compose, "ps", "-q", "server"),
          "ls",
          "packages/db/src/migrations",
        ),
      ).toContain("100.sql");
      expect(existsSync(state)).toBe(false);
      const updateArchive = readdirSync(folder("backups")).find((name) =>
        /^runvo-backup-update-.*\.rvb$/.test(name),
      );
      expect(updateArchive).toBeDefined();
      expect(await call("system.backups", {})).toMatchObject({
        ok: true,
        value: {
          files: expect.arrayContaining([
            expect.objectContaining({ name: updateArchive, source: "update", sealed: false }),
          ]),
        },
      });
      await finished(await startRun(quick));
      const tags = (
        await docker(
          "image",
          "ls",
          "--format",
          "{{.Repository}}:{{.Tag}}",
          "--filter",
          `label=${label}`,
        )
      )
        .split("\n")
        .filter((name) => name.startsWith(`runvo-${id.slice(0, 12)}-`));
      const version = envValue("RUNVO_SERVER_IMAGE").split(":")[1];
      // Docker keeps the old name of the helper image while a container of the installation uses
      // it.
      expect(tags.filter((name) => !name.includes("-helper:")).sort()).toEqual(
        [
          "agent-agy",
          "agent-claude",
          "agent-codex",
          "proxy",
          "runner",
          "server",
          "setup",
          "tool-gh",
          "tool-glab",
        ].map((part) => `runvo-${id.slice(0, 12)}-${part}:${version}`),
      );
      const runnerId = await docker(...compose, "ps", "-q", "runner");
      for (const cli of ["claude", "codex", "agy"]) {
        expect(envValue(`RUNVO_AGENT_${cli.toUpperCase()}_IMAGE`)).toMatch(/^sha256:/);
        expect(
          await docker(
            "inspect",
            "-f",
            "{{range .Mounts}}{{println .Name .Destination}}{{end}}",
            runnerId,
          ),
        ).toContain(`${id}-agent-home-${cli} /var/lib/runvo-agent-${cli}`);
      }
      await docker("kill", runnerId);
      await docker(
        "exec",
        await docker(...compose, "ps", "-q", "server"),
        "test",
        "-S",
        "/run/runvo/runner.sock",
      );
      await docker(...compose, "up", "-d", "--wait", "runner");
      const backups = readdirSync(folder("backups"));
      const file = folder(".runvo.env");
      writeFileSync(
        file,
        readFileSync(file, "utf8").replace(/^RUNVO_BACKUP_(?:FOLDER|TIME_ZONE)=.*\n/gm, ""),
      );
      expect(await run(["./update"])).not.toContain("Making a backup");
      expect(envValue("RUNVO_BACKUP_FOLDER")).toBe(`'${folder("backups")}'`);
      const backupBind = await docker(
        "inspect",
        "-f",
        '{{range .Mounts}}{{if eq .Type "bind"}}{{println .Source .Destination}}{{end}}{{end}}',
        await docker(...compose, "ps", "-q", "server"),
      );
      expect(backupBind).toBe(`${folder("backups")} /backups`);
      expect(readdirSync(folder("backups"))).toEqual(backups);
      await finished(await startRun(quick));

      // A stopped installation can predate the shared skills volume and need its images rebuilt.
      await docker(...compose, "down");
      await docker("volume", "rm", `${id}-agent-shared`);
      const images = ["SETUP", "RUNNER", "PROXY", "SERVER"].map((part) => `RUNVO_${part}_IMAGE`);
      await docker("image", "rm", ...images.map(envValue));
      writeFileSync(
        folder(".runvo.env"),
        readFileSync(folder(".runvo.env"), "utf8").replace(
          /^(RUNVO_(?:SETUP|RUNNER|PROXY|SERVER)_IMAGE=.*):.*$/gm,
          "$1:gone",
        ),
      );
      expect((await start(["./start"]).exited).err).toContain("Run ./update");
      await run(["./update"]);
      await docker(...compose, "up", "-d", "--wait", "proxy", "runner", "server");
      expect(
        JSON.parse(
          await docker(
            "exec",
            await docker(...compose, "ps", "-q", "runner"),
            "cat",
            "/var/lib/runvo-agent-shared/.runvo-installation",
          ),
        ),
      ).toEqual({ id, volume: "agent-shared" });
      await finished(await startRun(quick));

      // A server that keeps failing is replaced, although a step is still running.
      const busy = await startRun(blocked);
      await actuallyRunning(busy);
      writeFileSync(
        folder(".runvo.env"),
        readFileSync(folder(".runvo.env"), "utf8").replace(
          /^RUNVO_SERVER_IMAGE=.*$/m,
          "RUNVO_SERVER_IMAGE=runvo-helper-test",
        ),
      );
      await docker(...compose, "up", "-d", "--no-deps", "server");
      expect(await run(["./update", "--stop-runs"])).toContain("Going on without it.");
      await until(
        async () => !["running", "queued", undefined].includes(await status(busy)),
        "the end of the stopped run",
      );
      await finished(await startRun(quick));
    } finally {
      for (const child of active) child.kill(9);
      for (const [kind, list] of [
        ["container", ["ps", "-aq"]],
        ["network", ["network", "ls", "-q"]],
        ["volume", ["volume", "ls", "-q"]],
        ["image", ["image", "ls", "-q"]],
      ] as const) {
        const ids = Bun.spawnSync(["docker", ...list, "--filter", `label=${label}`])
          .stdout.toString()
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (ids.length)
          Bun.spawnSync([
            "docker",
            kind,
            "rm",
            ...(kind === "container" || kind === "image" ? ["-f"] : []),
            ...ids,
          ]);
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
  600_000,
);
