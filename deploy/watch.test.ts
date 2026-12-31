// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell stand-ins use shell variables
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API } from "../packages/api/src";
import { github, save } from "./host";

const from = "a".repeat(40);
const commit = "b".repeat(40);
const other = "c".repeat(40);
const id = "019b0000-0000-7000-8000-000000000001";
const newer = "019b0000-0000-7000-8000-000000000002";
const pipeline = "019b0000-0000-7000-8000-000000000003";
const owner = "owner";
const settings = { key: crypto.randomUUID(), pipeline };
const approval = {
  answer: "approved",
  at: Date.now(),
  message: `Deploy ${commit.slice(0, 12)}? Runvo restarts and is away for a few minutes.`,
};
const script = `import * as fs from "node:fs";
import { mock } from "bun:test";
let reads = 0;
const actual = { ...fs };
mock.module("node:fs", () => ({
  ...actual,
  readFileSync: (path, ...args) => {
    if (path !== "/proc/meminfo") return actual.readFileSync(path, ...args);
    if (process.env.FIXTURE_WAIT_MEMORY === "true" && reads++ === 0) {
      actual.appendFileSync("commands", "memory low\\n");
      return "MemAvailable: 1024 kB\\n";
    }
    return "MemAvailable: 16777216 kB\\n";
  },
}));
const { poll, settingsOf } = await import(${JSON.stringify(join(import.meta.dir, "watch.ts"))});
await poll(process.cwd(), settingsOf(process.cwd())).then((deployed) => {
  if (deployed) actual.writeFileSync("reload", "yes");
}).catch(error => { console.error(error.message); process.exitCode = 1; });`;

async function fixture(
  use: (lab: {
    run: {
      state: string;
      id: string;
      replacedByStart: boolean;
      begin: number;
      steps: { name: string; state: string; approval?: typeof approval; output?: object }[];
    };
    may: string;
    propose: boolean;
    installed: string;
    stop: boolean;
    older: boolean;
    onMain: boolean;
    cut: string;
    offline: boolean;
    unknown: boolean;
    statusFails: boolean;
    waitMemory: boolean;
    lastStopAt?: number;
    read: (name: string) => string;
    lab: boolean;
    tick: () => Promise<{ code: number; error: string }>;
    control: (
      action: "on" | "off",
    ) => Promise<{ code: number; error: string; mode: number | undefined }>;
    changes: () => string[];
    calls: () => string[];
    journal: () => string;
    log: () => string;
    file: (name: string, content: string) => void;
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "runvo-deployer-"));
  const path = (name: string) => join(root, name);
  const write = (name: string, content: string, mode?: number) =>
    writeFileSync(path(name), content, { mode });
  const read = (name: string) => (existsSync(path(name)) ? readFileSync(path(name), "utf8") : "");
  const rows = (name: string) => read(name).trim().split("\n").filter(Boolean);
  const lab = {
    run: {
      id,
      begin: Date.now(),
      replacedByStart: false,
      pipeline,
      project: "project",
      state: "succeeded",
      inputs: { commit: "" },
      repo: github,
      ref: "main",
      commit,
      steps: [{ name: "deploy", state: "succeeded", approval }] as {
        name: string;
        state: string;
        approval?: typeof approval;
        output?: object;
      }[],
    },
    may: "read",
    propose: false,
    get installed() {
      return read("installed").trim();
    },
    set installed(value: string) {
      write("installed", value);
    },
    stop: false,
    older: false,
    onMain: true,
    cut: "",
    offline: false,
    unknown: false,
    statusFails: false,
    waitMemory: false,
    lastStopAt: undefined as number | undefined,
    read,
    lab: true,
    async tick() {
      if (!lab.lab) save(path(".runvo/deployer-state.json"), { used: [] });
      const child = Bun.spawn([process.execPath, "-e", script], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${path("bin")}:${process.env.PATH}`,
          FIXTURE_COMMIT: commit,
          FIXTURE_FROM: from,
          FIXTURE_ON_MAIN: String(lab.onMain),
          FIXTURE_CUT: lab.cut,
          FIXTURE_ROOT: root,
          FIXTURE_PORT: String(server.port),
          FIXTURE_STATUS_FAILS: String(lab.statusFails),
          FIXTURE_WAIT_MEMORY: String(lab.waitMemory),
        },
        stdout: "ignore",
        stderr: "pipe",
      });
      const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      return { code, error };
    },
    async control(action: "on" | "off") {
      const control = `import { control } from ${JSON.stringify(join(import.meta.dir, "control.ts"))};
await control(process.cwd(), ${JSON.stringify(action)}).catch(error => { console.error(error.message); process.exitCode = 1; });`;
      const child = Bun.spawn([process.execPath, "-e", control], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${path("bin")}:${process.env.PATH}`,
          XDG_CONFIG_HOME: path("config"),
        },
        stdin: new Blob([`${settings.key}\n${pipeline}\n`]),
        stdout: "ignore",
        stderr: "pipe",
      });
      const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      const file = path(".runvo/deployer.json");
      return { code, error, mode: existsSync(file) ? statSync(file).mode & 0o777 : undefined };
    },
    changes: () => rows("changes"),
    calls: () => rows("commands"),
    journal: () => read(".runvo/deployer-state.json"),
    log: () => read(".runvo/deploys.log"),
    file: write,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (lab.offline)
        return Response.json({ ok: false, problems: [{ code: "unavailable" }] }, { status: 503 });
      if (req.headers.get("authorization") !== `Bearer ${settings.key}`) {
        const name = url.pathname.slice("/api/".length);
        if (name === "person.set_up" || name === "person.sign_in") {
          write("smoke", read("smoke") + name + "\n");
          return Response.json(
            { ok: true, value: null },
            { headers: { "set-cookie": "session=fixture; Path=/" } },
          );
        }
        const build = { commit: read("lab-installed").trim() };
        const values: Record<string, unknown> = {
          "system.status": { api: API, signedIn: Boolean(req.headers.get("cookie")) },
          "person.me": { csrf: "fixture" },
          "system.about": { parts: { server: build, runner: build, proxy: build } },
          "project.save": { id: "lab-project" },
          "pipeline.save": { id: "lab-pipeline" },
          "start.now": { run: "lab-run" },
          "run.get": { state: "succeeded" },
        };
        if (name !== "system.status" && !req.headers.get("cookie"))
          return Response.json({ ok: false, problems: [{ code: "signed_out" }] });
        return Response.json({ ok: Object.hasOwn(values, name), value: values[name] });
      }
      const build = { commit: lab.installed };
      const values: Record<string, unknown> = {
        "/api/person.me": { id: owner, keyMay: lab.may, keyPropose: lab.propose },
        "/api/system.status": {
          api: API,
          signedIn: true,
          lastStopAt: lab.lastStopAt,
          ...(lab.stop && { stopping: { done: true } }),
        },
        "/api/project.list": [{ id: "project", paused: false }],
        "/api/pipeline.get": { name: "Deploy Runvo" },
        "/api/run.list": { items: lab.older ? [{ id: newer }, { id }] : [{ id }] },
        "/api/run.get":
          JSON.parse(url.searchParams.get("input") ?? "{}").id === newer
            ? { ...lab.run, id: newer, state: "stopped" }
            : lab.run,
        "/api/system.about": {
          parts: {
            server: build,
            runner: lab.unknown ? { unknown: "still starting" } : build,
            proxy: build,
          },
        },
      };
      return Response.json({
        ok: Object.hasOwn(values, url.pathname),
        value: values[url.pathname],
      });
    },
  });
  try {
    mkdirSync(path(".runvo"));
    mkdirSync(path("bin"));
    write(".runvo.env", `RUNVO_PORT=${server.port}\nRUNVO_SERVER_IMAGE=fixture-server\n`);
    save(path(".runvo/deployer.json"), settings);
    save(path(".runvo/deployer-state.json"), {
      used: [],
      lab: { run: id, from, commit, state: "success", published: true },
    });
    write("head", from);
    lab.installed = from;
    write(
      "bin/git",
      `#!/bin/bash
set -eu
shift 2
case "$1" in
  status) [ ! -f dirty ] || echo dirty ;;
  fetch) ;;
  remote) echo "${github}" ;;
  clone)
    mkdir -p "$6"
    cp fixture-setup "$6/setup"
    cp fixture-update "$6/update" ;;
  checkout) printf '%s' "$3" > head ;;
  rev-parse) cat head ;;
  merge-base)
    if [ "$4" = refs/remotes/origin/main ]; then [ "$FIXTURE_ON_MAIN" = true ]; fi ;;
  merge)
    printf '%s' "$3" > head
    if [ "$FIXTURE_CUT" = before ]; then kill -KILL "$PPID"; fi ;;
  *) exit 2 ;;
esac
`,
      0o755,
    );
    write(
      "bin/gh",
      '#!/bin/bash\nprintf "%s\\n" "gh $*" >> commands\n[ "$FIXTURE_STATUS_FAILS" != true ]\n',
      0o755,
    );
    write(
      "bin/docker",
      "#!/bin/bash\n" +
        [
          'printf "%s\\n" "docker $*" >> "$FIXTURE_ROOT/commands"',
          'case "$*" in',
          '  *"image inspect"*) echo "$FIXTURE_FROM" ;;',
          '  *"compose"*" up "*) cat head > "$FIXTURE_ROOT/lab-installed" ;;',
          '  *"compose"*" logs "*) echo "Setup code, valid for 15 minutes: 000000" ;;',
          '  "ps -a"*) echo fixture-container ;;',
          "esac",
        ].join("\n"),
      0o755,
    );
    write(
      "fixture-setup",
      "#!/bin/bash\n" +
        [
          "id=00000000000000000000000000000000",
          'echo "lab setup" >> "$FIXTURE_ROOT/commands"',
          'if [ "$FIXTURE_CUT" = lab-wait ]; then sleep 60; fi',
          'if [ "$FIXTURE_CUT" = lab-fail ]; then exit 1; fi',
          'printf "%s\\n" "RUNVO_INSTALLATION=$id" "RUNVO_PROJECT=runvo-000000000000" "RUNVO_SERVER_IMAGE=runvo-000000000000-server:local" "RUNVO_PORT=$FIXTURE_PORT" "RUNVO_TEST_ID=${PWD##*/}" > .runvo.env',
        ].join("\n"),
      0o755,
    );
    write(
      "fixture-update",
      '#!/bin/bash\ncat head > "$FIXTURE_ROOT/lab-installed"\necho "lab update" >> "$FIXTURE_ROOT/commands"\n',
      0o755,
    );
    write("bin/loginctl", "#!/bin/bash\necho yes\n", 0o755);
    write("bin/notify-send", '#!/bin/bash\nprintf "%s\\n" "notify $*" >> commands\n', 0o755);
    write("bin/systemctl", '#!/bin/bash\nprintf "%s\\n" "systemctl $*" >> commands\n', 0o755);
    write(
      "update",
      `#!/bin/bash
set -eu
echo update >> commands
if [ "$FIXTURE_CUT" = unclear ]; then kill -KILL "$PPID"; exit 1; fi
if [ ! -f .runvo/update ]; then
  if [ "$FIXTURE_CUT" = drain ]; then echo drain; else echo install; fi > .runvo/update
  echo "$RUNVO_DEPLOY_RUN $RUNVO_DEPLOY_COMMIT" > .runvo/deployer-update
  echo one >> changes
fi
if [ "$FIXTURE_CUT" = during ] || [ "$FIXTURE_CUT" = drain ]; then kill -KILL "$PPID"; exit 1; fi
cat head > installed
rm .runvo/update .runvo/deployer-update
if [ "$FIXTURE_CUT" = after ]; then kill -KILL "$PPID"; fi
`,
      0o755,
    );
    await use(lab);
  } finally {
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

test("on installs the service with mode 600 settings, and off removes it and the key", () =>
  fixture(async (lab) => {
    expect((await lab.control("off")).mode).toBeUndefined();
    lab.may = "use_everything";
    const refused = await lab.control("on");
    expect(refused.code).toBe(1);
    expect(refused.error).toContain('Use a Runvo key with may: "read"');
    expect(refused.mode).toBeUndefined();
    lab.may = "read";
    lab.propose = true;
    expect(await lab.control("on")).toMatchObject({ code: 1, mode: undefined });
    lab.propose = false;
    expect(await lab.control("on")).toMatchObject({ code: 0, mode: 0o600 });
    const enabled = lab
      .calls()
      .find((line) => line.includes("systemctl --user enable --now runvo-deployer-"));
    expect(enabled).toBeDefined();
    const unit = lab.read(`config/systemd/user/${enabled?.split(" ").at(-1)}`);
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("KillMode=mixed\nTimeoutStopSec=infinity");
    expect(await lab.control("off")).toMatchObject({ code: 0, mode: undefined });
    expect(lab.calls()).toContainEqual(
      expect.stringContaining("systemctl --user disable runvo-deployer-"),
    );
  }));

test("an owner-approved, locally rehearsed run deploys once", () =>
  fixture(async (lab) => {
    expect(await lab.tick()).toEqual({ code: 0, error: "" });
    expect(lab.installed).toBe(commit);
    expect(lab.read("reload")).toBe("yes");
    expect(lab.log()).toContain("All three services agree");
    expect(lab.calls().find((line) => line.startsWith("gh "))).toContain(
      "context=runvo-deployed -f state=success",
    );
    // Looking again still refuses the same approval even if the installed version is back at the old commit.
    lab.installed = from;
    expect((await lab.tick()).code).toBe(0);
    expect(lab.changes()).toEqual(["one"]);
    expect(lab.calls().filter((line) => line === "update")).toHaveLength(1);
  }));

test.each([
  "refused",
  "stopped run",
  "stopped installation",
  "broader key",
  "forged output",
  "forged status",
  "off main",
  "older run",
  "different installed version",
] as const)("%s cannot deploy", (reason) =>
  fixture(async (lab) => {
    switch (reason) {
      case "refused":
        lab.run.steps = [
          {
            ...lab.run.steps[0],
            name: "deploy",
            state: "succeeded",
            approval: { ...approval, answer: "rejected" },
          },
        ];
        break;
      case "stopped run":
        lab.run.state = "stopped";
        break;
      case "stopped installation":
        lab.stop = true;
        break;
      case "broader key":
        lab.may = "read_and_run";
        break;
      case "forged output":
        lab.run.steps = [{ name: "deploy", state: "succeeded", output: approval }];
        break;
      case "forged status":
        lab.lab = false;
        break;
      case "off main":
        lab.onMain = false;
        break;
      case "older run":
        lab.older = true;
        break;
      case "different installed version":
        lab.installed = other;
        break;
    }
    const result = await lab.tick();
    const explanation = {
      refused: undefined,
      "stopped run": undefined,
      "forged output": undefined,
      "older run": undefined,
      "stopped installation": "paused, stopped, locked or updating",
      "broader key": 'may: "read"',
      "forged status": "No successful rehearsal from this watcher",
      "off main": "not on origin/main",
      "different installed version": "installed version changed",
    }[reason];
    if (reason === "broader key") expect(result.error).toContain('may: "read"');
    else {
      expect(result.code).toBe(0);
      if (explanation) {
        expect(lab.log()).toContain(explanation);
        expect(lab.calls()).toContainEqual(expect.stringContaining("notify -- Runvo deploy"));
        expect(lab.calls()).toContainEqual(
          expect.stringContaining("context=runvo-deployed -f state=failure"),
        );
      }
    }
    lab.stop = false;
    lab.onMain = true;
    if (reason === "different installed version") lab.installed = from;
    if (["stopped installation", "off main", "different installed version"].includes(reason))
      expect((await lab.tick()).code).toBe(0);
    expect(lab.changes()).toEqual([]);
    expect(lab.calls()).not.toContain("update");
  }),
);

test.each(["before", "during", "after", "unclear"])(
  "an interruption %s ./update is reconciled once or reported",
  (cut) =>
    fixture(async (lab) => {
      lab.cut = cut;
      expect((await lab.tick()).code).not.toBe(0);
      expect(lab.journal()).toContain('"intent"');
      lab.cut = "";
      expect((await lab.tick()).code).toBe(0);
      expect((await lab.tick()).code).toBe(0);
      if (cut === "unclear") {
        expect(lab.changes()).toEqual([]);
        expect(lab.log()).toContain("interrupted without a checkpoint");
      } else {
        expect(lab.installed).toBe(commit);
        expect(lab.changes()).toEqual(["one"]);
        expect(lab.log()).toContain("All three services agree");
      }
      expect(lab.calls().filter((line) => line === "update")).toHaveLength(
        cut === "during" ? 2 : 1,
      );
    }),
);

test("Stop still withdraws an approval after Runvo resumes", () =>
  fixture(async (lab) => {
    lab.lastStopAt = approval.at + 1;
    expect((await lab.tick()).code).toBe(0);
    expect(lab.log()).toContain("paused, stopped, locked or updating");
    expect(lab.changes()).toEqual([]);
  }));

test("a replacement still checking out main withdraws the previous approval", () =>
  fixture(async (lab) => {
    lab.run.replacedByStart = true;
    expect((await lab.tick()).code).toBe(0);
    expect(lab.log()).toContain("A newer start replaced the approval");
    expect(lab.changes()).toEqual([]);
  }));

test("off preserves the service and settings during an unfinished update", () =>
  fixture(async (lab) => {
    expect((await lab.control("on")).code).toBe(0);
    lab.cut = "during";
    expect((await lab.tick()).code).not.toBe(0);
    const off = await lab.control("off");
    expect(off).toMatchObject({
      code: 1,
      mode: 0o600,
      error: expect.stringContaining("unfinished"),
    });
    expect(lab.calls().some((line) => line.includes("systemctl --user stop"))).toBe(false);
    lab.cut = "";
    expect((await lab.tick()).code).toBe(0);
    expect((await lab.control("off")).code).toBe(0);
  }));

test("a drain checkpoint cannot restart an update after Stop", () =>
  fixture(async (lab) => {
    lab.cut = "drain";
    expect((await lab.tick()).code).not.toBe(0);
    lab.cut = "";
    lab.stop = true;
    expect((await lab.tick()).code).toBe(0);
    lab.stop = false;
    expect((await lab.tick()).code).toBe(0);
    expect(lab.calls().filter((line) => line === "update")).toHaveLength(1);
    expect(lab.log()).toContain("paused, stopped, locked or updating");
  }));

test("a finished update waits for Runvo and then the runner, even after a crash", () =>
  fixture(async (lab) => {
    lab.cut = "after";
    expect((await lab.tick()).code).not.toBe(0);
    lab.cut = "";
    lab.offline = true;
    expect((await lab.tick()).code).toBe(0);
    expect(lab.journal()).toContain('"intent"');
    expect(lab.log()).toContain("Waiting for the server, runner and proxy");
    expect(lab.calls().some((line) => line.includes("context=runvo-deployed"))).toBe(false);
    lab.offline = false;
    lab.unknown = true;
    expect((await lab.tick()).code).toBe(0);
    expect(lab.journal()).toContain('"intent"');
    lab.unknown = false;
    expect((await lab.tick()).code).toBe(0);
    expect(lab.log()).toContain("All three services agree");
    expect(lab.calls().filter((line) => line === "update")).toHaveLength(1);
  }));

test("a service that keeps another version ends the waiting with a reason after 10 minutes", () =>
  fixture(async (lab) => {
    lab.cut = "after";
    expect((await lab.tick()).code).not.toBe(0);
    lab.cut = "";
    lab.unknown = true;
    await lab.tick();
    await lab.tick();
    expect(lab.journal()).toContain('"intent"');
    const journal = JSON.parse(lab.journal());
    journal.intent.unsureSince -= 10 * 60_000;
    lab.file(".runvo/deployer-state.json", JSON.stringify(journal));
    expect((await lab.tick()).code).toBe(0);
    expect(lab.journal()).not.toContain('"intent"');
    expect(lab.log()).toContain("did not all confirm the deployed commit within 10 minutes");
    expect(lab.calls().filter((line) => line === "update")).toHaveLength(1);
  }));

test("an approval works if the GitHub write was accepted before the watcher could save its reply", () =>
  fixture(async (lab) => {
    lab.file(
      ".runvo/deployer-state.json",
      JSON.stringify({ used: [], lab: { run: id, from, commit, state: "success" } }),
    );
    expect((await lab.tick()).code).toBe(0);
    expect(lab.changes()).toEqual(["one"]);
  }));

test("a failed GitHub write is retried from the saved result without updating again", () =>
  fixture(async (lab) => {
    lab.statusFails = true;
    expect((await lab.tick()).code).toBe(0);
    expect(lab.log()).toContain("All three services agree");
    expect(lab.journal()).toContain('"reported":true');
    lab.statusFails = false;
    expect((await lab.tick()).code).toBe(0);
    expect(
      lab.calls().filter((line) => line.includes("context=runvo-deployed -f state=success")),
    ).toHaveLength(2);
    expect(lab.calls().filter((line) => line.startsWith("notify"))).toHaveLength(1);
    expect(lab.changes()).toEqual(["one"]);
  }));

test.each(["success", "failure"] as const)(
  "the watcher publishes rehearsal %s and removes the disposable installation",
  (result) =>
    fixture(async (lab) => {
      lab.file(".runvo/deployer-state.json", '{"used":[]}');
      lab.run.state = "running";
      lab.run.steps = [{ name: "rehearsal", state: "running" }];
      if (result === "failure") lab.cut = "lab-fail";
      const tick = await lab.tick();
      expect(tick).toEqual({ code: 0, error: "" });
      expect(lab.calls()).toContain("lab setup");
      if (result === "success") {
        expect(lab.read("smoke")).toBe("person.set_up\nperson.sign_in\n");
        expect(lab.calls()).toContain("lab update");
      } else expect(lab.calls()).not.toContain("lab update");
      expect(lab.calls()).toContain("docker container rm -f -- fixture-container");
      expect(lab.calls()).toContainEqual(
        expect.stringContaining(
          "context=update-rehearsal -f state=" +
            result +
            " -f description=from " +
            from.slice(0, 12),
        ),
      );
      expect(lab.calls()).toContainEqual(expect.stringContaining("#runvo-" + id));
      expect(lab.changes()).toEqual([]);
    }),
);

test(
  "a replacement interrupts a running rehearsal and cleans its resources",
  () =>
    fixture(async (lab) => {
      lab.file(".runvo/deployer-state.json", '{"used":[]}');
      lab.run.state = "running";
      lab.run.steps = [{ name: "rehearsal", state: "running" }];
      lab.cut = "lab-wait";
      const tick = lab.tick();
      for (let i = 0; i < 100 && !lab.calls().includes("lab setup"); i++) await Bun.sleep(10);
      expect(lab.calls()).toContain("lab setup");
      lab.run.replacedByStart = true;
      expect((await tick).code).toBe(0);
      expect(lab.calls()).toContain("docker container rm -f -- fixture-container");
      expect(lab.calls().some((line) => line.includes("context=update-rehearsal"))).toBe(false);
    }),
  20_000,
);

test("a restarted watcher cleans a recorded working lab and publishes the interruption", () =>
  fixture(async (lab) => {
    lab.run.state = "running";
    lab.run.steps = [{ name: "rehearsal", state: "running" }];
    const label = "rehearsal-" + "0".repeat(24);
    lab.file(
      ".runvo/deployer-state.json",
      JSON.stringify({ used: [], lab: { run: id, label, from, commit, state: "working" } }),
    );
    expect((await lab.tick()).code).toBe(0);
    expect(lab.calls()).toContainEqual(expect.stringContaining("label=runvo.test=" + label));
    expect(lab.calls()).toContainEqual(
      expect.stringContaining(
        "state=failure -f description=from " +
          from.slice(0, 12) +
          " — The rehearsal was interrupted",
      ),
    );
    expect(lab.calls()).not.toContain("lab setup");
  }));

test(
  "the watcher waits for memory before starting the rehearsal",
  () =>
    fixture(async (lab) => {
      lab.file(".runvo/deployer-state.json", '{"used":[]}');
      lab.run.state = "running";
      lab.run.steps = [{ name: "rehearsal", state: "running" }];
      lab.waitMemory = true;
      const tick = lab.tick();
      for (let i = 0; i < 100 && !lab.calls().includes("memory low"); i++) await Bun.sleep(10);
      expect(lab.calls()).toContain("memory low");
      expect(lab.calls()).not.toContain("lab setup");
      expect((await tick).code).toBe(0);
      expect(lab.calls()).toContainEqual(
        expect.stringContaining("context=update-rehearsal -f state=success"),
      );
    }),
  20_000,
);
