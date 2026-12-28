import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id } from "@runvo/core";
import { fakeDisk, fakeNetworks, fakeStepFiles } from "@runvo/fakes";
import { type ExecutionFacts, launchSpec, SHIM_FILES } from "@runvo/protocol";
import type { RunnerSettings } from "../interfaces";
import { agentFiles } from "./agent-files";
import { makeContainers, nameOf } from "./containers";
import { makeGate } from "./gate";
import { makeImages } from "./images";
import { createJournal, makeJournal } from "./journal";
import { makeRunner } from "./runner";

async function docker(args: string[], allowFailure = false) {
  const cmd = Bun.spawn(["docker", ...args], { signal: AbortSignal.timeout(12_000), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, output, error] = await Promise.all([cmd.exited, new Response(cmd.stdout).text(), new Response(cmd.stderr).text()]);
  if (code && !allowFailure) throw new Error(error);
  return output.trim();
}

test.skipIf(process.env.RUNVO_DOCKER !== "1")(
  "sign-in reattaches, runs a CLI command and starts the agent image",
  async () => {
    const folder = await mkdtemp(join(tmpdir(), "runvo-a3-"));
    const installation = `a3-${Bun.randomUUIDv7()}`;
    const tag = `${installation}:local`;
    const home = join(folder, "home");
    const run = join(folder, "run");
    const volumes: string[] = [];
    const labels = { "runvo-test": "A3" };
    const settings: RunnerSettings = {
      installation,
      dockerSocket: "/var/run/docker.sock",
      database: join(folder, "runner.db"),
      filesFolder: folder,
      filesVolume: "",
      proxySocket: "",
      proxyContainer: "",
      labels,
      graceSeconds: 0,
      agent: { image: tag, homeFolder: home, runFolder: run, serverGroup: process.getgid?.() ?? 2000 },
    };
    const containers = makeContainers(settings);
    try {
      const base = await docker(["create", "--network", "none", "--label", "runvo-test=A3", "debian:stable-slim", "true"]);
      try {
        const entrypoint = [
          "/usr/bin/setpriv",
          "--reuid=1000",
          "--regid=1000",
          "--clear-groups",
          "/bin/sh",
          "-c",
          `set -e; state="$CLAUDE_CONFIG_DIR/sessions/test"; output=done; if [ -f "$state" ]; then output=resumed; else touch "$state"; fi
          printf '{"number":1,"at":1,"is":"finished","output":"%s"}\n' "$output" > /run/runvo-shim/spool.ndjson`,
        ];
        await docker(["commit", "--change", "LABEL runvo-test=A3", "--change", `ENTRYPOINT ${JSON.stringify(entrypoint)}`, base, tag]);
      } finally {
        await docker(["rm", base]);
      }
      for (const [suffix, path] of [
        ["run", run],
        ["agent-home-claude", home],
      ]) {
        if (!suffix || !path) throw new Error("Test volume is missing.");
        await mkdir(path);
        const name = `${installation}-${suffix}`;
        await docker(["volume", "create", "--label", "runvo-test=A3", "--opt", "type=none", "--opt", "o=bind", "--opt", `device=${path}`, name]);
        volumes.push(name);
      }
      createJournal(settings.database, installation, 1);
      const journal = makeJournal(settings, 1);
      const gate = makeGate({ journal });
      await gate.atBoot();
      const runner = makeRunner({
        journal,
        gate,
        containers: { ...containers, witness: async () => "test boot" },
        images: makeImages(settings),
        files: fakeStepFiles(),
        disk: fakeDisk(),
        networks: fakeNetworks(),
        agents: agentFiles(settings),
      });
      const login = id<"login">().parse(Bun.randomUUIDv7());
      const loginSpec = { login, agent: "claude", command: ["/bin/sh", "-c", 'printf "Sign in as %s\\n" "$(id -u)"; read -r typed; printf "%s" "$typed" > "$CLAUDE_CONFIG_DIR/account"'], hosts: [] };
      const auth = await runner.auth_session(loginSpec);
      if (!auth.ok) throw new Error("Sign-in did not start.");
      const { execution, folder: loginFolder } = auth.value;
      const terminal = await runner.open_terminal(execution);
      const initial = await terminal.output[Symbol.asyncIterator]().next();
      expect(Buffer.from(initial.value).toString()).toContain("Sign in as 1000");
      terminal.close();
      const again = await runner.open_terminal(execution);
      const replay = await again.output[Symbol.asyncIterator]().next();
      expect(Buffer.from(replay.value).toString()).toContain("Sign in as 1000");
      again.resize(80, 24);
      again.write(Buffer.from("account\n"));
      again.close();
      const quiet = async (execution: ExecutionFacts["execution"]) => {
        const until = Date.now() + 5000;
        for (;;) {
          const facts = await runner.inspect(execution);
          if (facts?.state === "over" || facts?.state === "never_started") return facts;
          if (Date.now() > until) throw new Error("The execution did not end.");
          await Bun.sleep(50);
        }
      };
      expect(await quiet(execution)).toMatchObject({ ending: { known: true, success: true } });
      expect(await Array.fromAsync(runner.read_log(execution, 0))).toEqual([]);
      await runner.use_login(login, loginFolder);
      const spec = {
        owner: "step",
        epoch: 0,
        startKey: "start",
        generation: 1,
        image: "agent",
        login: { id: login, folder: loginFolder },
        env: {},
        secrets: [],
        tools: [],
        files: { from: "none", siblings: {} },
        hosts: [],
        limits: { seconds: 5, cpu: 1, memoryMb: 64, diskMb: 10, logMb: 1 },
      };
      const question = launchSpec.parse({ ...spec, execution: Bun.randomUUIDv7(), kind: "ask_cli", ask: { agent: "claude", command: ["/bin/sh", "-c", 'cat "$CLAUDE_CONFIG_DIR/account"; echo'] } });
      expect(await runner.launch(question)).toEqual({ admitted: true });
      expect(await quiet(question.execution)).toMatchObject({ ending: { known: true, success: true } });
      expect((await Array.fromAsync(runner.read_log(question.execution, 0))).map((line) => line.text)).toEqual(["account"]);
      const account = launchSpec.parse({ ...question, execution: Bun.randomUUIDv7(), generation: 2, kind: "account_check" });
      expect(await runner.launch(account)).toEqual({ admitted: true });
      expect(await quiet(account.execution)).toMatchObject({ ending: { known: true, success: true } });
      expect((await Array.fromAsync(runner.read_log(account.execution, 0))).map((line) => line.text)).toEqual(["account"]);
      const fixture = Bun.randomUUIDv7();
      const step = launchSpec.parse({
        ...spec,
        generation: 3,
        execution: Bun.randomUUIDv7(),
        kind: "agent",
        agent: { agent: "claude", permissions: "ask", callLimit: 1 },
        env: { LD_PRELOAD: "/example/test.so" },
        secrets: [{ id: Bun.randomUUIDv7(), version: 1, as: "A3_SECRET_FIXTURE", value: fixture }],
      });
      expect(await runner.launch(step)).toEqual({ admitted: true });
      expect(await quiet(step.execution)).toMatchObject({ ending: { known: true, success: true }, spool: "complete" });
      expect(await Array.fromAsync(runner.read_spool(step.execution, 0))).toEqual([{ number: 1, at: 1, is: "finished", output: "done" }]);
      const start = join(run, "steps", step.execution, SHIM_FILES.start);
      const config = JSON.parse(await readFile(start, "utf8"));
      const startupEnv = await docker(["inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", nameOf(step.execution)]);
      expect(startupEnv.split("\n").some((item) => /^(LD_PRELOAD|A3_SECRET_FIXTURE|RUNVO_OUTPUT|RUNVO_ARTIFACTS)=/.test(item))).toBe(false);
      expect((await stat(start)).mode & 0o137).toBe(0);
      expect(config.env?.LD_PRELOAD === "/example/test.so").toBe(true);
      expect(config.env?.A3_SECRET_FIXTURE === fixture).toBe(true);
      expect(config.env?.RUNVO_OUTPUT).toBe("/runvo/output");
      expect(config.env?.RUNVO_ARTIFACTS).toBe("/runvo/artifacts");
      await runner.cleanup(step.execution, "saved", "files");
      expect(await Array.fromAsync(runner.read_spool(step.execution, 0))).toEqual([]);
      const resumed = launchSpec.parse({ ...step, generation: 4, execution: Bun.randomUUIDv7(), files: { ...step.files, goOnWith: step.execution } });
      expect(await runner.launch(resumed)).toEqual({ admitted: true });
      expect(await quiet(resumed.execution)).toMatchObject({ ending: { known: true, success: true }, spool: "complete" });
      expect(await Array.fromAsync(runner.read_spool(resumed.execution, 0))).toEqual([{ number: 1, at: 1, is: "finished", output: "resumed" }]);
      await runner.cleanup(step.execution, "saved", "nothing");
      await runner.cleanup(resumed.execution, "saved", "nothing");
    } finally {
      for (const { id, execution } of await containers.list()) await containers.remove(id, execution);
      for (const volume of volumes.reverse()) await docker(["volume", "rm", volume]);
      await docker(["image", "rm", tag], true);
      await rm(folder, { recursive: true, force: true });
    }
  },
  30_000,
);
