import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type ExecutionId, id, type LogLine, type Point } from "@runvo/core";
import type { LaunchSpec } from "../../packages/protocol/src";
import { closeOpenLabs, docker, Lab, labs, until, value } from "./lab";

afterAll(closeOpenLabs, 45_000);

function row(name: string, work: () => Promise<void>, size = 1) {
  test.concurrent(name, async () => {
    await labs(work, size);
  }, 180_000);
}

async function withLab(work: (lab: Lab) => Promise<void>) {
  const lab = new Lab();
  try {
    await work(lab);
  } finally {
    await lab.close();
  }
}

const ownExecutions = ["--filter", "label=runvo.execution"];
const longScript = "trap 'exit 23' TERM\nwhile :; do sleep 0.1; done";

const quiet = async (lab: Lab, spec: LaunchSpec) => {
  expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
  const over = await lab.over(spec);
  expect(over).toMatchObject({ state: "over", ending: { known: true, success: true } });
};

const marker = (lab: Lab, spec: LaunchSpec) =>
  until(
    "script marker",
    async () => {
      const file = lab.workspace(spec, "starts");
      if (existsSync(file)) return readFileSync(file, "utf8") || undefined;
      const facts = await lab.ask("inspect", spec.execution);
      if (facts?.state === "never_started" || facts?.state === "over") {
        throw new Error(
          `The execution became ${facts.state} before writing its marker: ${facts.why ?? JSON.stringify(facts.ending)}`,
        );
      }
      return undefined;
    },
    60_000,
  );

const nextGeneration = (spec: LaunchSpec) => ({
  ...spec,
  execution: id<"execution">().parse(Bun.randomUUIDv7()),
  generation: spec.generation + 1,
});

// Hold a real Docker reply, so the Docker operation can have happened without the runner knowing.
function loseReply(lab: Lab, spec: LaunchSpec, path: RegExp) {
  const seen: string[] = [];
  const held = Promise.withResolvers<void>();
  let armed = true;
  lab.reply = async (request, forward) => {
    const response = await forward();
    if (request.method === "POST") seen.push(`${request.path}: ${response.status}`);
    // The runner also starts small helpers: only the start of this step counts.
    const isOurs = !request.path.endsWith("/start") || lab.starts.includes(spec.execution);
    if (armed && request.method === "POST" && path.test(request.path) && response.ok && isOurs) {
      armed = false;
      await held.promise;
    }
    return response;
  };
  return {
    hit: () =>
      until(`Docker reply ${path}`, () => (armed ? undefined : true), 60_000).catch(
        (error: Error) => {
          throw new Error(`${error.message} Docker POSTs: ${seen.join(", ")}`);
        },
      ),
    release: () => held.resolve(),
  };
}

async function cut(lab: Lab, spec: LaunchSpec, at: Point | RegExp) {
  const reply = at instanceof RegExp ? loseReply(lab, spec, at) : undefined;
  if (typeof at === "string") lab.arm("runner", at);
  try {
    expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
    if (typeof at === "string") {
      await lab.hit("runner", at);
      expect((await lab.outcome("runner")).signal).toBe("SIGKILL");
    } else {
      await reply?.hit();
      await lab.kill("runner");
    }
  } finally {
    reply?.release();
  }
}

async function cleanup(lab: Lab, spec: LaunchSpec) {
  await lab.ask("cleanup", spec.execution, "saved", "nothing");
  await until("execution cleanup", async () =>
    (await lab.detached("container", ownExecutions)).length === 0 ? true : undefined,
  );
}

row("row 4 · crash before create, with its reply lost, and after create", async () => {
  await withLab(async (lab) => {
    await lab.prepare();
    for (const at of [
      "runner.before_create",
      /^\/containers\/create\?name=runvo-[0-9]/,
      "runner.created",
    ] as const) {
      const started = lab.starts.length;
      const first = lab.spec();
      await cut(lab, first, at);
      await lab.runner();
      expect(await lab.ask("inspect", first.execution)).toMatchObject({ state: "never_started" });
      expect(await lab.ask("launch", first)).toMatchObject({
        admitted: true,
        facts: { state: "never_started" },
      });
      const second = nextGeneration(first);
      await quiet(lab, second);
      expect(await marker(lab, second)).toBe("began\n");
      expect(lab.starts.slice(started)).toEqual([second.execution]);
      await cleanup(lab, second);
    }
  });
});

row("row 5 · crash before start, with its reply lost, and after start", async () => {
  await withLab(async (lab) => {
    await lab.prepare();
    for (const at of [
      "runner.before_start",
      /^\/containers\/[0-9a-f]+\/start$/,
      "runner.started",
    ] as const) {
      const started = lab.starts.length;
      const spec = lab.spec();
      await cut(lab, spec, at);
      await lab.runner();
      const result = await lab.over(spec);
      expect(result.state).toBe("over");
      expect(result.ending).toMatchObject(
        at === "runner.before_start" ? { known: false } : { known: true, success: true },
      );
      expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true, facts: result });
      expect(lab.starts.slice(started)).toEqual(
        at === "runner.before_start" ? [] : [spec.execution],
      );
      if (at !== "runner.before_start") expect(await marker(lab, spec)).toBe("began\n");
      await cleanup(lab, spec);
    }
  });
});

row("row 9 · runner crash after saving Stop, including a just-exited script", async () => {
  await withLab(async (lab) => {
    await lab.prepare();
    for (const justExited of [false, true]) {
      const started = lab.starts.length;
      const spec = lab.spec(justExited ? "exit 0" : longScript);
      expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
      expect(await marker(lab, spec)).toBe("began\n");
      if (justExited) await docker("wait", `runvo-${spec.execution}`);
      lab.arm("runner", "runner.stop_noted");
      const stop = lab.ask("stop", spec.execution, "stopped").catch(() => undefined);
      await lab.hit("runner", "runner.stop_noted");
      expect((await lab.outcome("runner")).signal).toBe("SIGKILL");
      await stop;
      await lab.runner();
      expect((await lab.over(spec)).ending).toMatchObject(
        justExited
          ? { known: true, success: true }
          : { known: true, success: false, reason: "stopped" },
      );
      expect(lab.starts.slice(started)).toEqual([spec.execution]);
      await cleanup(lab, spec);
    }
  });
});

row("row 13 · simulated Docker loss and changed witness with exit 255", async () => {
  await withLab(async (lab) => {
    await lab.prepare();
    const spec = lab.spec(longScript);
    expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
    await marker(lab, spec);
    await lab.kill("runner");
    await docker("kill", `runvo-${spec.execution}`);
    await docker("restart", lab.proxy);
    lab.reply = async (request, forward) => {
      const response = await forward();
      if (
        request.path.startsWith("/containers/") &&
        request.path.endsWith("/json") &&
        response.ok
      ) {
        const data = await response.json();
        if (data.Config.Labels["runvo.execution"] === spec.execution) data.State.ExitCode = 255;
        return Response.json(data);
      }
      return response;
    };
    await lab.runner();
    expect(await lab.over(spec)).toMatchObject({ state: "over", ending: { known: false } });
    expect(lab.starts).toEqual([spec.execution]);
    await cleanup(lab, spec);
  });
});

row(
  "row 20 · runner crash before creating a network, with its reply lost, and after create",
  async () => {
    for (const at of [
      "runner.before_network",
      /^\/networks\/create$/,
      "runner.network_made",
    ] as const) {
      await withLab(async (lab) => {
        await lab.prepare();
        const first = lab.spec();
        await cut(lab, first, at);
        await lab.runner();
        expect(await lab.ask("inspect", first.execution)).toMatchObject({ state: "never_started" });
        const second = nextGeneration(first);
        await quiet(lab, second);
        expect(lab.starts).toEqual([second.execution]);
        await cleanup(lab, second);
        expect(await lab.detached("network", ["--filter", "label=runvo.role=execution"])).toEqual(
          [],
        );
        expect(await lab.rules()).toEqual([]);
      });
    }
  },
);

row("row 22 · refuses unsafe output and artifacts from a real script", async () => {
  await withLab(async (lab) => {
    await lab.prepare();
    for (const script of [
      'echo private-fixture > /workspace/private; ln -s /workspace/private "$RUNVO_OUTPUT"',
      'mkfifo "$RUNVO_ARTIFACTS/pipe"',
      'head -c 1000001 /dev/zero > "$RUNVO_OUTPUT"',
    ]) {
      const spec = lab.spec(script);
      await quiet(lab, spec);
      expect(await lab.ask("collect", spec.execution)).toMatchObject({ ok: false });
      await cleanup(lab, spec);
    }
    // The script template has no CAP_MKNOD. If a platform nevertheless permits creation, collect
    // must refuse it.
    const device = lab.spec(
      'if mknod "$RUNVO_ARTIFACTS/device" c 1 3 2>/dev/null; then echo device-created; else echo device-denied; fi',
    );
    await quiet(lab, device);
    const lines = await readLog(lab, device.execution);
    if (lines.some(({ text }) => text === "device-created")) {
      expect(await lab.ask("collect", device.execution)).toMatchObject({ ok: false });
    } else {
      expect(lines.some(({ text }) => text === "device-denied")).toBe(true);
    }
    await cleanup(lab, device);
  });
});

row("row 25 · proxy replacement starts without rules and restores them for a running script", () =>
  withLab(async (lab) => {
    await lab.prepare();
    const spec = lab.spec(longScript);
    expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
    await marker(lab, spec);
    const rules = await lab.rules();
    expect(rules).toHaveLength(1);
    await lab.whileRunnerStopped(async () => {
      await docker("kill", lab.proxy);
      await docker("start", lab.proxy);
      await lab.rulesReady();
      expect(await lab.rules()).toEqual([]);
    });
    await until("proxy rules restored by the runner", async () =>
      JSON.stringify(await lab.rules()) === JSON.stringify(rules) ? true : undefined,
    );
    expect(await lab.ask("stop", spec.execution, "stopped")).toEqual({ confirmed: true });
    await lab.over(spec);
    await cleanup(lab, spec);
  }),
);

for (const missing of ["database", "installation id"] as const)
  row(`row 31 · missing ${missing} locks launches and stops this installation`, () =>
    withLab(async (lab) => {
      await lab.prepare();
      const active = lab.spec(longScript);
      expect(await lab.ask("launch", active)).toMatchObject({ admitted: true });
      await marker(lab, active);
      await lab.kill("runner");
      const database = join(lab.env.RUNVO_RUNNER_DIR, "runner.db");
      if (missing === "database") rmSync(database);
      else {
        using db = new Database(database);
        db.exec("PRAGMA application_id = 0");
      }
      await lab.runner();
      expect(await lab.ask("launch", lab.spec())).toEqual({
        admitted: false,
        why: "locked",
        again: false,
      });
      await until("locked runner to stop the script", async () =>
        (await lab.ask("update_mode", false)).quiet ? true : undefined,
      );
      expect(existsSync(database)).toBe(missing !== "database");
      expect(lab.starts).toEqual([active.execution]);
    }),
  );

row(
  "row 36 · cleanup of a second installation leaves the first one's container and files alone",
  () =>
    withLab(async (one) => {
      await one.prepare();
      const first = one.spec(longScript, 180);
      expect(await one.ask("launch", first)).toMatchObject({ admitted: true });
      await marker(one, first);
      const login = join(one.env.RUNVO_FILES_FOLDER, "test-login-fixture");
      writeFileSync(login, "first installation");
      const volumes = (await one.detached("volume")).sort();
      expect(volumes).toContain(one.installation);
      await withLab(async (two) => {
        await two.prepare();
        if (process.env.RUNVO_C1_MUTATION === "installation-scope") {
          // Simulate the second cleanup reaching a fixture owned by the first C1 lab.
          two.reply = async (request, forward) => {
            const answer = await forward();
            if (
              request.method === "DELETE" &&
              request.path.startsWith("/containers/") &&
              answer.ok
            ) {
              rmSync(login, { force: true });
            }
            return answer;
          };
        }
        const second = two.spec();
        await quiet(two, second);
        await cleanup(two, second);
        expect((await one.ask("inspect", first.execution))?.state).toBe("running");
        expect(await marker(one, first)).toBe("began\n");
        expect(existsSync(login) ? readFileSync(login, "utf8") : undefined).toBe(
          "first installation",
        );
        expect((await one.detached("volume")).sort()).toEqual(volumes);
      });
    }),
  2,
);

row("row 39 · a copied installation cannot start on the same Docker", () =>
  withLab(async (lab) => {
    await lab.setup();
    await lab.openDocker();
    await lab.createProxy();
    const copy = join(lab.root, "copy");
    mkdirSync(copy);
    const original = resolve(import.meta.dir, "../../start");
    const copied = join(copy, "start");
    if (process.env.RUNVO_C1_MUTATION === "copy-guard") {
      writeFileSync(
        copied,
        readFileSync(original, "utf8").replace('if [ "$home" != "$ROOT" ]; then', "if false; then"),
      );
    } else copyFileSync(original, copied);
    mkdirSync(join(copy, "docker"));
    copyFileSync(
      join(dirname(original), "docker/backup-folder.sh"),
      join(copy, "docker/backup-folder.sh"),
    );
    cpSync(lab.env.RUNVO_STATE_DIR, join(copy, ".runvo"), { recursive: true });
    writeFileSync(join(copy, ".runvo.env"), `RUNVO_INSTALLATION=${lab.installation}\n`);
    // A fall-through to compose cannot start services: this fixture has no compose file.
    const job = Bun.spawn(["bash", join(copy, "start")], {
      stdout: "ignore",
      stderr: "pipe",
      env: { PATH: process.env.PATH },
    });
    const [exit, err] = await Promise.all([job.exited, new Response(job.stderr).text()]);
    expect(exit).toBe(1);
    expect(err).toContain("already runs from another folder");
  }),
);

row("row 80 · simulated power loss after exit zero, with an unsynced workspace shortened", () =>
  withLab(async (lab) => {
    await lab.prepare();
    const spec = lab.spec(
      "while [ ! -f release ]; do sleep 0.04; done\nprintf 'complete files' > result",
    );
    expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
    await marker(lab, spec);
    await lab.kill("runner");
    writeFileSync(lab.workspace(spec, "release"), "");
    expect(await docker("wait", `runvo-${spec.execution}`)).toBe("0");
    expect(readFileSync(lab.workspace(spec, "result"), "utf8")).toBe("complete files");
    writeFileSync(lab.workspace(spec, "result"), "cut");
    await docker("restart", lab.proxy);
    await lab.runner();
    expect(await lab.over(spec)).toMatchObject({
      state: "over",
      ending: { known: false },
      result: "lost",
    });
    expect(lab.starts).toEqual([spec.execution]);
  }),
);

row("row 84 · setup is killed between databases, resumes, then refuses a missing database", () =>
  withLab(async (lab) => {
    lab.arm("setup", "setup.first_database");
    lab.launchProgram("setup", "apps/setup/src/main.ts");
    await lab.hit("setup", "setup.first_database");
    expect((await lab.outcome("setup")).signal).toBe("SIGKILL");
    const current = () =>
      JSON.parse(readFileSync(join(lab.env.RUNVO_STATE_DIR, "installation.json"), "utf8"));
    expect(current()).toMatchObject({ ready: false });
    expect(existsSync(join(lab.env.RUNVO_APP_DIR, "app.db"))).toBe(true);
    const db = join(lab.env.RUNVO_RUNNER_DIR, "runner.db");
    expect(existsSync(db)).toBe(false);
    await lab.setup();
    expect(current()).toMatchObject({ ready: true });
    expect(existsSync(db)).toBe(true);
    rmSync(db);
    lab.launchProgram("setup", "apps/setup/src/main.ts");
    expect(await lab.outcome("setup")).toMatchObject({
      code: 1,
      err: expect.stringContaining("Runner database"),
    });
    expect(existsSync(db)).toBe(false);
  }),
);

row("row 85 · setup refuses a foreign volume without writing into it", () =>
  withLab(async (first) => {
    await first.setup();
    await withLab(async (second) => {
      const files = first.env.RUNVO_FILES_FOLDER;
      const before = Object.fromEntries(
        readdirSync(files).map((name) => [name, readFileSync(join(files, name), "utf8")]),
      );
      second.launchProgram("setup", "apps/setup/src/main.ts", [], { RUNVO_FILES_DIR: files });
      expect(await second.outcome("setup")).toMatchObject({
        code: 1,
        err: expect.stringContaining("different installation"),
      });
      expect(
        Object.fromEntries(
          readdirSync(files).map((name) => [name, readFileSync(join(files, name), "utf8")]),
        ),
      ).toEqual(before);
    });
  }),
);

async function readLog(lab: Lab, execution: ExecutionId, from = 0): Promise<LogLine[]> {
  const response = await lab.rpc("read_log", [execution, from]);
  return (await response.text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

row("row 89 · immediate stderr finds the marker and the script succeeds", () =>
  withLab(async (lab) => {
    await lab.prepare();
    const spec = lab.spec("echo first-stderr >&2\necho last-stdout");
    spec.script = "echo first-stderr >&2\necho last-stdout";
    await quiet(lab, spec);
    expect(
      (await readLog(lab, spec.execution)).map(({ stream, text }) => `${stream}: ${text}`).sort(),
    ).toEqual(["err: first-stderr", "out: last-stdout"]);
    await cleanup(lab, spec);
  }),
);

row("row 18 · short script exits before its first log read, then the runner crashes", () =>
  withLab(async (lab) => {
    await lab.prepare();
    const script = lab.spec();
    script.script = "echo same; echo same; echo ending";
    await quiet(lab, script);
    await lab.kill("runner");
    await lab.runner();
    const whole = await readLog(lab, script.execution);
    expect(whole.map(({ text }) => text)).toEqual(["same", "same", "ending"]);
    expect(whole.map(({ position }) => position)).toEqual([0, 1, 2]);
    expect(await readLog(lab, script.execution, 1)).toEqual(whole.slice(1));
  }),
);

row("row 21 · old launch arrives on either side of the runner epoch fence", () =>
  withLab(async (lab) => {
    await lab.prepare();
    const early = lab.spec(longScript);
    expect(await lab.ask("launch", early)).toMatchObject({ admitted: true });
    await marker(lab, early);
    expect(await lab.ask("raise_epoch", { owner: early.owner, epoch: 2 })).toEqual({
      confirmed: true,
    });
    expect((await lab.over(early)).ending).toMatchObject({
      known: true,
      success: false,
      reason: "replaced",
    });

    // The next launch comes from a worker which still holds the old epoch.
    await lab.kill("runner");
    await lab.runner();
    const late = nextGeneration(early);
    expect(await lab.ask("launch", late)).toEqual({
      admitted: false,
      why: "old_epoch",
      again: false,
    });
    expect(lab.starts).toEqual([early.execution]);
    const fresh = lab.spec();
    await quiet(lab, { ...fresh, owner: early.owner, epoch: 2, startKey: early.startKey });
    expect(lab.starts).toEqual([early.execution, fresh.execution]);
  }),
);

row("row 42 · a hung script times out while the server is absent", () =>
  withLab(async (lab) => {
    await lab.prepare();
    const script = lab.spec(longScript, 4);
    expect(await lab.ask("launch", script)).toMatchObject({ admitted: true });
    expect(await marker(lab, script)).toBe("began\n");
    expect((await lab.over(script)).ending).toMatchObject({
      known: true,
      success: false,
      reason: "timeout",
    });
    expect(lab.starts).toEqual([script.execution]);
  }),
);

row(
  "row 45 · runner dies after renaming an overlay layer, then repeats publish and take-back",
  () =>
    withLab(async (lab) => {
      await lab.prepare();
      const checkout = lab.spec("echo checkout > /workspace/base");
      await quiet(lab, checkout);
      const base = id<"file">().parse(Bun.randomUUIDv7());
      value(
        await lab.ask("publish", checkout.execution, base, {
          owner: checkout.owner,
          epoch: checkout.epoch,
        }),
      );
      const script = lab.spec("test -f /workspace/base && echo complete > /workspace/result");
      script.files.from = base;
      await quiet(lab, script);
      const file = id<"file">().parse(Bun.randomUUIDv7());
      const copy = join(
        lab.env.RUNVO_FILES_FOLDER,
        "attempts",
        script.execution,
        "copy",
        "upper",
        "result",
      );
      const generation = join(lab.env.RUNVO_FILES_FOLDER, "generations", file, "upper", "result");
      const epoch = { owner: script.owner, epoch: script.epoch };

      lab.arm("runner", "runner.renamed");
      const publish = lab.ask("publish", script.execution, file, epoch).catch(() => undefined);
      await lab.hit("runner", "runner.renamed");
      expect((await lab.outcome("runner")).signal).toBe("SIGKILL");
      await publish;
      expect(existsSync(copy)).toBe(false);
      expect(readFileSync(generation, "utf8")).toBe("complete\n");
      await lab.runner();

      const receipt = value(await lab.ask("publish", script.execution, file, epoch));
      expect(receipt.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(value(await lab.ask("publish", script.execution, file, epoch))).toEqual(receipt);
      value(await lab.ask("take_back", file, script.execution));
      value(await lab.ask("take_back", file, script.execution));
      expect(existsSync(generation)).toBe(false);
      expect(readFileSync(copy, "utf8")).toBe("complete\n");
      const resumed = lab.spec(
        'test "$(cat /workspace/result)" = complete && test "$(cat /workspace/base)" = checkout',
      );
      resumed.files.goOnWith = script.execution;
      await quiet(lab, resumed);
      expect(lab.starts).toEqual([checkout.execution, script.execution, resumed.execution]);
    }),
);
