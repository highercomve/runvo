import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { runSetup } from "../../apps/setup/src";
import { createStore } from "../../packages/db/src/store";
import { createJournal } from "../../packages/runner/src";
import { closeOpenLabs, docker, HELPER, until, value } from "./lab";
import { WebLab } from "./web-lab";

const repo = resolve(import.meta.dir, "../..");

afterAll(closeOpenLabs, 45_000);

class DiskLab extends WebLab {
  readonly holder = `c2-holder-${this.installation}`;
  readonly runnerContainer = `c2-runner-${this.installation}`;
  readonly serverContainer = `c2-server-${this.installation}`;

  constructor() {
    super("C2");
  }

  async prepareDisk() {
    value(
      await runSetup({
        id: this.installation,
        stateDir: this.env.RUNVO_STATE_DIR,
        volumes: {
          app: this.env.RUNVO_APP_DIR,
          runner: this.env.RUNVO_RUNNER_DIR,
          files: this.env.RUNVO_FILES_DIR,
          run: this.env.RUNVO_RUN_DIR,
          keys: this.env.RUNVO_KEYS_DIR,
        },
        createStore: (file, id) => createStore(file, id, 32 * 1024 * 1024),
        createJournal: (file, id) => createJournal(file, id, 16),
      }),
    );
    await this.openDocker();
    await docker("volume", "rm", this.installation);
    await docker(
      "volume",
      "create",
      ...this.labels,
      "--opt",
      "type=tmpfs",
      "--opt",
      "device=tmpfs",
      "--opt",
      "o=size=600m,nr_inodes=20000",
      this.installation,
    );
    await docker(
      "run",
      "-d",
      "--pull=never",
      "--network",
      "none",
      "--user",
      "0:0",
      ...this.labels,
      "--name",
      this.holder,
      "--mount",
      `type=volume,src=${this.installation},dst=/disk`,
      "--mount",
      `type=bind,src=${repo},dst=/app,readonly`,
      HELPER,
      "sleep",
      "infinity",
    );
    await docker("exec", this.holder, "mkdir", "-p", "/disk/app", "/disk/runner");
    await docker("cp", `${this.env.RUNVO_FILES_DIR}/.`, `${this.holder}:/disk/`);
    await docker("cp", `${this.env.RUNVO_APP_DIR}/.`, `${this.holder}:/disk/app/`);
    await docker("cp", `${this.env.RUNVO_RUNNER_DIR}/.`, `${this.holder}:/disk/runner/`);
    await docker(
      "exec",
      this.holder,
      "chown",
      "-R",
      `${process.getuid?.()}:${process.getgid?.()}`,
      "/disk/app",
    );
    await this.createProxy();
    await this.startRunner();
    await this.ask("set_allowed_images", [this.image], 1);
  }

  async startRunner() {
    await docker("rm", "-f", this.runnerContainer).catch(() => {});
    rmSync(this.socket, { force: true });
    const env = {
      ...this.env,
      RUNVO_FILES_FOLDER: "/disk",
      RUNVO_RUNNER_FOLDER: "/disk/runner",
      RUNVO_C1_ARM: join(this.root, "runner.arm"),
      ...(process.env.RUNVO_C1_MUTATION && { RUNVO_C1_MUTATION: process.env.RUNVO_C1_MUTATION }),
    };
    await docker(
      "run",
      "-d",
      "--pull=never",
      "--network",
      "none",
      "--user",
      "0:0",
      ...this.labels,
      "--name",
      this.runnerContainer,
      "--mount",
      `type=bind,src=${repo},dst=/app,readonly`,
      "--mount",
      `type=bind,src=${this.root},dst=${this.root}`,
      "--mount",
      `type=volume,src=${this.installation},dst=/disk`,
      ...Object.entries(env).flatMap(([key, val]) => ["--env", `${key}=${val}`]),
      HELPER,
      "bun",
      "--preload",
      "/app/tests/crash/mutation.ts",
      "--preload",
      "/app/tests/crash/disk-point.ts",
      "/app/apps/runner/src/index.ts",
    );
    await until(
      "runner socket file",
      async () =>
        docker(
          "exec",
          this.runnerContainer,
          "chown",
          `${process.getuid?.()}:${process.getgid?.()}`,
          this.socket,
        ).then(
          () => true,
          () => undefined,
        ),
      10_000,
    );
    await until(
      "containerized runner socket",
      async () => this.ask("list").catch(() => undefined),
      10_000,
    ).catch(async (error: Error) => {
      const state = await docker(
        "inspect",
        "-f",
        "{{.State.Status}} {{.State.ExitCode}}",
        this.runnerContainer,
      );
      throw new Error(`${error.message} Runner container: ${state}.`);
    });
  }

  async stopRunner() {
    const owner = `${process.getuid?.()}:${process.getgid?.()}`;
    const fixed = await docker("exec", this.runnerContainer, "chown", "-R", owner, this.root).then(
      () => true,
      () => false,
    );
    if (!fixed) {
      await docker(
        "run",
        "--rm",
        "--pull=never",
        "--network",
        "none",
        "--user",
        "0:0",
        ...this.labels,
        "--mount",
        `type=bind,src=${this.root},dst=/fix`,
        HELPER,
        "chown",
        "-R",
        owner,
        "/fix",
      );
    }
    await docker("rm", "-f", this.runnerContainer).catch(() => {});
  }

  async free() {
    return Number(
      await docker("exec", this.holder, "sh", "-c", "df -Pk /disk | tail -1 | awk '{print $4}'"),
    );
  }

  async freeInodes() {
    return Number(
      await docker("exec", this.holder, "sh", "-c", "df -Pi /disk | tail -1 | awk '{print $4}'"),
    );
  }

  async startAppProbe() {
    await docker("exec", this.holder, "mkfifo", "/disk/c2-request", "/disk/c2-reply");
    await docker(
      "exec",
      "-d",
      this.holder,
      "bun",
      "/app/tests/crash/app-probe.ts",
      "/disk/app/app.db",
      "/disk/c2-request",
      "/disk/c2-reply",
    );
    expect(await this.appCommit()).toBe("ok");
  }

  appCommit() {
    return docker(
      "exec",
      this.holder,
      "sh",
      "-c",
      "timeout 8 sh -c 'printf commit > /disk/c2-request; cat /disk/c2-reply'",
    );
  }

  async startServer() {
    const reservation = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null),
    });
    const port = reservation.port;
    await reservation.stop(true);
    await docker(
      "run",
      "-d",
      "--pull=never",
      "--network",
      "bridge",
      "--publish",
      `127.0.0.1:${port}:8080`,
      "--user",
      `${process.getuid?.()}:${process.getgid?.()}`,
      ...this.labels,
      "--name",
      this.serverContainer,
      "--mount",
      `type=bind,src=${repo},dst=/app,readonly`,
      "--mount",
      `type=bind,src=${this.root},dst=${this.root}`,
      "--mount",
      `type=volume,src=${this.installation},dst=/disk`,
      "--env",
      `RUNVO_INSTALLATION=${this.installation}`,
      "--env",
      "RUNVO_DATA=/disk/app",
      "--env",
      `RUNVO_KEYS=${this.env.RUNVO_KEYS_DIR}`,
      "--env",
      `RUNVO_RUNNER_SOCKET=${this.socket}`,
      "--env",
      "RUNVO_BIND=0.0.0.0",
      "--env",
      "RUNVO_PORT=8080",
      "--env",
      "RUNVO_ADDRESS=http://localhost",
      HELPER,
      "bun",
      "/app/tests/crash/server.ts",
    );
    this.address = `http://127.0.0.1:${port}`;
    await until(
      "containerized server",
      async () =>
        (
          await fetch(`${this.address}/api/system.status`, {
            signal: AbortSignal.timeout(500),
          }).catch(() => undefined)
        )?.ok
          ? true
          : undefined,
      15_000,
    ).catch(async (error: Error) => {
      const state = await docker(
        "inspect",
        "-f",
        "{{.State.Status}} {{.State.ExitCode}}",
        this.serverContainer,
      );
      throw new Error(`${error.message} Server container: ${state}.`);
    });
    value(await this.client.session.signIn({ password: "C1 disposable owner password" }));
  }

  override async close() {
    await docker("rm", "-f", this.serverContainer).catch(() => {});
    await this.stopRunner();
    await docker("rm", "-f", this.holder).catch(() => {});
    await super.close();
  }
}

async function withDisk(work: (lab: DiskLab) => Promise<void>) {
  const lab = new DiskLab();
  try {
    await lab.prepareDisk();
    await work(lab);
  } finally {
    await lab.close();
  }
}

test("row 33 · full disk stop survives runner death before and after the signal", async () => {
  for (const point of ["runner.before_signal", "runner.signal_sent"] as const) {
    await withDisk(async (lab) => {
      expect(await lab.free()).toBeGreaterThan(200_000);
      const spec = lab.spec(
        "while :; do dd if=/dev/zero of=/workspace/fill bs=1M count=1 oflag=append conv=notrunc 2>/dev/null || :; sleep 0.02; done",
        180,
      );
      spec.limits.diskMb = 550;
      spec.limits.memoryMb = 512;
      lab.arm("runner", point);
      expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
      await lab.hit("runner", point);
      await docker("kill", lab.runnerContainer);
      const exit = await until(
        "runner killed by point",
        async () => {
          const state = await docker(
            "inspect",
            "-f",
            "{{.State.Status}} {{.State.ExitCode}}",
            lab.runnerContainer,
          );
          return state.startsWith("exited ") ? state : undefined;
        },
        10_000,
      );
      expect(exit).toBe("exited 137");
      await lab.startRunner();
      expect(await lab.over(spec)).toMatchObject({
        state: "over",
        ending: { known: true, success: false, reason: "disk" },
      });
      expect(await lab.free()).toBeLessThan(20_000);
    });
  }
}, 180_000);

for (const kind of ["blocks", "inodes"] as const) {
  test(
    `row 26 · ${kind} filled between measurements stops the step and preserves both database commits`,
    () =>
      withDisk(async (lab) => {
        await lab.startAppProbe();
        const script =
          kind === "blocks"
            ? "while :; do dd if=/dev/zero of=/workspace/fill bs=1M count=1 oflag=append conv=notrunc 2>/dev/null || :; sleep 0.02; done"
            : "i=0; while :; do if ( : > /workspace/f$i ) 2>/dev/null; then i=$((i+1)); else sleep 0.1; fi; done";
        const spec = lab.spec(script, 180);
        spec.limits.diskMb = 550;
        spec.limits.memoryMb = 512;
        expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
        expect(await lab.over(spec)).toMatchObject({
          state: "over",
          ending: { known: true, success: false, reason: "disk" },
        });
        if (kind === "blocks") expect(await lab.free()).toBeLessThan(20_000);
        else expect(await lab.freeInodes()).toBeLessThan(600);
        expect(await lab.appCommit()).toBe("ok");
        expect(await lab.ask("update_mode", true)).toMatchObject({ quiet: true });
        expect(await lab.ask("update_mode", false)).toMatchObject({ quiet: true });
      }),
    180_000,
  );
}

test(
  "row 62 · temporary files are removed before the remaining log is stored or marked missing",
  () =>
    withDisk(async (lab) => {
      await lab.startServer();
      const script =
        "echo first; while :; do dd if=/dev/zero of=/tmp/fill bs=1M count=1 oflag=append conv=notrunc 2>/dev/null || :; echo tick; sleep 0.02; done";
      const pipeline = await lab.pipeline(
        `  - id: fill\n    type: script\n    image: ${HELPER}\n    network: []\n    resources: { memory: 512m }\n    run: ${JSON.stringify(script)}\n`,
      );
      value(await lab.client.call("start.now", { pipeline, inputs: {} }));
      const run = await until(
        "disk run",
        async () => (await lab.call("run.list", { pipeline })).items[0]?.id,
      );
      const done = await lab.step(run, "fill", "failed");
      expect(done.reason).toContain("disk");
      const execution = done.executions[0];
      if (!execution) throw new Error("No execution for the fill step.");
      await until("private files removed", async () =>
        docker(
          "exec",
          lab.holder,
          "test",
          "!",
          "-e",
          `/disk/attempts/${execution}/private/0/fill`,
        ).then(
          () => true,
          () => undefined,
        ),
      );
      expect(await lab.free()).toBeGreaterThan(100_000);
      const log = await lab.call("run.log", { execution, from: 0 });
      expect(log.lines.map(({ text }) => text)).toContain("first");
      expect(log.lines.some(({ text }) => text === "tick") || log.missing !== undefined).toBe(true);
    }),
  180_000,
);
