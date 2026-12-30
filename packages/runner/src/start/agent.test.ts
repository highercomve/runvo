import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id } from "@runvo/core";
import { fakeDisk, fakeNetworks, fakeStepFiles } from "@runvo/fakes";
import {
  type ExecutionFacts,
  explainerHosts,
  launchSpec,
  SHIM_ATTACHMENTS,
  SHIM_FILES,
} from "@runvo/protocol";
import type { RunnerSettings } from "../interfaces";
import { agentFiles } from "./agent-files";
import { makeContainers, nameOf } from "./containers";
import { makeGate } from "./gate";
import { makeImages } from "./images";
import { createJournal, makeJournal } from "./journal";
import { makeRunner } from "./runner";

async function docker(args: string[], allowFailure = false) {
  const cmd = Bun.spawn(["docker", ...args], {
    signal: AbortSignal.timeout(12_000),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    cmd.exited,
    new Response(cmd.stdout).text(),
    new Response(cmd.stderr).text(),
  ]);
  if (code && !allowFailure) throw new Error(error);
  return output.trim();
}

const layouts = [
  { cli: "claude", config: "$CLAUDE_CONFIG_DIR", privateFolder: "sessions" },
  { cli: "codex", config: "$CODEX_HOME", privateFolder: "sessions" },
  { cli: "agy", config: "/home/agent/.gemini", privateFolder: "antigravity-cli/conversations" },
];

for (const { cli, config, privateFolder } of layouts) {
  test.skipIf(process.env.RUNVO_DOCKER !== "1")(
    `sign-in reattaches, runs a CLI command and resumes the ${cli} agent image`,
    async () => {
      const folder = await mkdtemp(join(tmpdir(), "runvo-a3-"));
      const installation = `a3-${Bun.randomUUIDv7()}`;
      const tag = `${installation}:local`;
      const home = join(folder, "home");
      const run = join(folder, "run");
      const volumes: string[] = [];
      const label = `runvo.test=D3-${cli}`;
      const labels = { "runvo.test": `D3-${cli}` };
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
        agent: {
          homes: { [cli]: { image: tag, homeFolder: home } },
          runFolder: run,
          serverGroup: process.getgid?.() ?? 2000,
        },
      };
      const containers = makeContainers(settings);
      try {
        const base = await docker([
          "create",
          "--network",
          "none",
          "--label",
          label,
          "--memory",
          "2g",
          "runvo-helper-test",
          "true",
        ]);
        try {
          const entrypoint = [
            "/usr/bin/setpriv",
            "--reuid=1000",
            "--regid=1000",
            "--clear-groups",
            "/bin/sh",
            "-c",
            `set -e; output=done
          if [ -f "${config}/.credentials.json" ] && [ ! -f "${config}/account" ]; then
            grep -q original "${config}/.credentials.json"
            printf '{"fixture":"renewed"}' > "${config}/.credentials.json"
            output=explained
          else
            state="${config}/${privateFolder}/test"; if [ -f "$state" ]; then output=resumed; else touch "$state"; fi
          fi
          printf '{"number":1,"at":1,"is":"finished","output":"%s"}\n' "$output" > /run/runvo-shim/spool.ndjson`,
          ];
          await docker([
            "commit",
            "--change",
            `LABEL ${label}`,
            "--change",
            `ENTRYPOINT ${JSON.stringify(entrypoint)}`,
            base,
            tag,
          ]);
        } finally {
          await docker(["rm", base]);
        }
        for (const [suffix, path] of [
          ["run", run],
          [`agent-home-${cli}`, home],
        ]) {
          if (!suffix || !path) throw new Error("Test volume is missing.");
          await mkdir(path);
          const name = `${installation}-${suffix}`;
          await docker([
            "volume",
            "create",
            "--label",
            label,
            "--opt",
            "type=none",
            "--opt",
            "o=bind",
            "--opt",
            `device=${path}`,
            name,
          ]);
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
        const checkEmpty =
          cli === "agy"
            ? `test -z "$(ls -A "${config}/config")" && ! touch "${config}/config/unexpected" 2>/dev/null || exit 9; `
            : "";
        // Only Codex may renew its login while it answers a question.
        const mayWrite = `${cli === "codex" ? "" : "! "}touch "${config}/renewed" 2>/dev/null || exit 8; `;
        const loginSpec = {
          login,
          agent: cli,
          command: [
            "/bin/sh",
            "-c",
            `${checkEmpty}${cli === "agy" ? `touch "${config}/antigravity-cli/token" || exit 7; ` : ""}printf "Sign in as %s\\n" "$(id -u)"; read -r typed; printf "%s" "$typed" > "${config}/account"`,
          ],
          hosts: [],
        };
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
        const question = launchSpec.parse({
          ...spec,
          execution: Bun.randomUUIDv7(),
          kind: "ask_cli",
          ask: {
            agent: cli,
            command: ["/bin/sh", "-c", `${checkEmpty}${mayWrite}cat "${config}/account"; echo`],
          },
        });
        expect(await runner.launch(question)).toEqual({ admitted: true });
        expect(await quiet(question.execution)).toMatchObject({
          ending: { known: true, success: true },
        });
        expect(
          (await Array.fromAsync(runner.read_log(question.execution, 0))).map((line) => line.text),
        ).toEqual(["account"]);
        const account = launchSpec.parse({
          ...question,
          execution: Bun.randomUUIDv7(),
          generation: 2,
          kind: "account_check",
        });
        expect(await runner.launch(account)).toEqual({ admitted: true });
        expect(await quiet(account.execution)).toMatchObject({
          ending: { known: true, success: true },
        });
        expect(
          (await Array.fromAsync(runner.read_log(account.execution, 0))).map((line) => line.text),
        ).toEqual(["account"]);
        const fixture = Bun.randomUUIDv7();
        const step = launchSpec.parse({
          ...spec,
          generation: 3,
          execution: Bun.randomUUIDv7(),
          kind: "agent",
          agent: { agent: cli, permissions: "ask", callLimit: 1 },
          env: { LD_PRELOAD: "/example/test.so" },
          secrets: [
            { id: Bun.randomUUIDv7(), version: 1, as: "A3_SECRET_FIXTURE", value: fixture },
          ],
        });
        expect(await runner.launch(step)).toEqual({ admitted: true });
        expect(await quiet(step.execution)).toMatchObject({
          ending: { known: true, success: true },
          spool: "complete",
        });
        expect(await Array.fromAsync(runner.read_spool(step.execution, 0))).toEqual([
          { number: 1, at: 1, is: "finished", output: "done" },
        ]);
        const start = join(run, "steps", step.execution, SHIM_FILES.start);
        const startup = JSON.parse(await readFile(start, "utf8"));
        const startupEnv = await docker([
          "inspect",
          "--format",
          "{{range .Config.Env}}{{println .}}{{end}}",
          nameOf(step.execution),
        ]);
        expect(
          startupEnv
            .split("\n")
            .some((item) =>
              /^(LD_PRELOAD|A3_SECRET_FIXTURE|RUNVO_OUTPUT|RUNVO_ARTIFACTS)=/.test(item),
            ),
        ).toBe(false);
        expect((await stat(start)).mode & 0o137).toBe(0);
        expect(startup.env?.LD_PRELOAD === "/example/test.so").toBe(true);
        expect(startup.env?.A3_SECRET_FIXTURE === fixture).toBe(true);
        expect(startup.env?.RUNVO_OUTPUT).toBe("/runvo/output");
        expect(startup.env?.RUNVO_ARTIFACTS).toBe("/runvo/artifacts");
        await runner.cleanup(step.execution, "saved", "files");
        expect(await Array.fromAsync(runner.read_spool(step.execution, 0))).toEqual([]);
        const resumed = launchSpec.parse({
          ...step,
          generation: 4,
          execution: Bun.randomUUIDv7(),
          files: { ...step.files, goOnWith: step.execution },
        });
        expect(await runner.launch(resumed)).toEqual({ admitted: true });
        expect(await quiet(resumed.execution)).toMatchObject({
          ending: { known: true, success: true },
          spool: "complete",
        });
        expect(await Array.fromAsync(runner.read_spool(resumed.execution, 0))).toEqual([
          { number: 1, at: 1, is: "finished", output: "resumed" },
        ]);
        await runner.cleanup(step.execution, "saved", "nothing");
        await runner.cleanup(resumed.execution, "saved", "nothing");
        {
          const mainLogin = id<"login">().parse(Bun.randomUUIDv7());
          const own = await runner.auth_session({ ...loginSpec, login: mainLogin, main: true });
          if (!own.ok) throw new Error("The main agent sign-in did not start.");
          expect(own.value.folder).toBe(`main/login/${own.value.execution}`);
          const session = await runner.open_terminal(own.value.execution);
          await session.output[Symbol.asyncIterator]().next();
          session.write(Buffer.from("chat-owner\n"));
          session.close();
          expect(await quiet(own.value.execution)).toMatchObject({ ending: { success: true } });
          await runner.use_login(mainLogin, own.value.folder);
          const conversation = id<"conversation">().parse(Bun.randomUUIDv7());
          const chat = launchSpec.parse({
            ...spec,
            owner: `main/${conversation}`,
            conversation,
            execution: Bun.randomUUIDv7(),
            kind: "main_agent",
            agent: { agent: cli, main: true, permissions: "allow", callLimit: 500 },
            login: { id: mainLogin, folder: own.value.folder },
            hosts: "any_public",
          });
          expect(await runner.launch(chat)).toEqual({ admitted: true });
          expect(await quiet(chat.execution)).toMatchObject({
            ending: { known: true, success: true },
          });
          const inspected = JSON.parse(
            await docker([
              "inspect",
              "--format",
              "{{json .HostConfig.Mounts}}",
              nameOf(chat.execution),
            ]),
          );
          expect(inspected).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                Target: "/workspace",
                VolumeOptions: expect.objectContaining({
                  Subpath: `main/private/${conversation}/workspace`,
                }),
              }),
              expect.objectContaining({
                VolumeOptions: expect.objectContaining({ Subpath: own.value.folder }),
              }),
            ]),
          );
          expect(JSON.stringify(inspected)).not.toContain(loginFolder);
          expect(JSON.stringify(inspected)).not.toContain("/var/run/docker.sock");
          // As the shim: root without the right to enter what belongs to the agent.
          const bytes = Buffer.from("a picture");
          const message = Bun.randomUUIDv7();
          const files = [
            {
              name: "a.png",
              size: bytes.length,
              hash: createHash("sha256").update(bytes).digest("hex"),
            },
          ];
          await runner.attach({ conversation, message, files });
          expect(
            await runner.attach(
              { conversation, message, files },
              { file: 0, from: 0, data: bytes.toString("base64") },
            ),
          ).toEqual({ ok: true, value: {} });
          const mounts: { Source: string; Target: string; VolumeOptions?: { Subpath?: string } }[] =
            inspected;
          const seen = mounts
            .filter(({ VolumeOptions }) => VolumeOptions?.Subpath?.startsWith("main/private/"))
            .flatMap(({ Source, Target, VolumeOptions }) => [
              "--mount",
              `type=volume,src=${Source},dst=${Target},volume-subpath=${VolumeOptions?.Subpath},readonly`,
            ]);
          const asShim = [
            "run",
            "--rm",
            "--label",
            "runvo-test=attachments",
            "--network",
            "none",
            "--user",
            "0:0",
            "--cap-drop",
            "ALL",
            "--cap-add",
            "SETUID",
            "--cap-add",
            "SETGID",
            "--cap-add",
            "KILL",
          ];
          expect(
            await docker([
              ...asShim,
              ...seen,
              "--entrypoint",
              "cat",
              tag,
              `${SHIM_ATTACHMENTS}/${message}/a.png`,
            ]),
          ).toBe("a picture");
          await runner.cleanup(chat.execution, "saved", "files");
          const next = {
            ...chat,
            generation: 2,
            execution: id<"execution">().parse(Bun.randomUUIDv7()),
          };
          expect(await runner.launch(next)).toEqual({ admitted: true });
          expect(await quiet(next.execution)).toMatchObject({
            ending: { known: true, success: true },
          });
          expect(await Array.fromAsync(runner.read_spool(next.execution, 0))).toMatchObject([
            { is: "finished", output: "resumed" },
          ]);
          await runner.cleanup(next.execution, "saved", "nothing");
          await expect(stat(join(home, "main", "private", conversation))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
        if (cli === "claude") {
          const auth = join(home, loginFolder, ".credentials.json");
          await writeFile(auth, '{"fixture":"original"}');
          const helper = launchSpec.parse({
            ...spec,
            owner: "explain",
            generation: 1,
            execution: Bun.randomUUIDv7(),
            kind: "explainer",
            agent: { agent: cli, explainer: true, permissions: "allow", callLimit: 50 },
            hosts: explainerHosts(cli),
            files: { from: "empty", siblings: {} },
          });
          expect(await runner.launch(helper)).toEqual({ admitted: true });
          expect(await quiet(helper.execution)).toMatchObject({
            ending: { known: true, success: true },
            spool: "complete",
          });
          expect(await Array.fromAsync(runner.read_spool(helper.execution, 0))).toMatchObject([
            { is: "finished", output: "explained" },
          ]);
          await runner.cleanup(helper.execution, "saved", "nothing");
          expect(await readFile(auth, "utf8")).toBe('{"fixture":"renewed"}');
        }
        if (cli === "agy") {
          const parent = join(home, loginFolder, "antigravity-cli");
          await rm(parent, { recursive: true, force: true });
          await symlink(join(home, loginFolder, "missing"), parent);
          const unsafe = launchSpec.parse({
            ...step,
            generation: 5,
            execution: Bun.randomUUIDv7(),
          });
          expect(await runner.launch(unsafe)).toEqual({ admitted: true });
          expect(await quiet(unsafe.execution)).toMatchObject({
            state: "never_started",
            final: true,
            why: "A mount folder in this login is invalid.",
          });
        }
      } finally {
        // Docker may still be removing one. Then a second try finds it gone.
        for (const { id, execution } of await containers.list())
          await containers
            .remove(id, execution)
            .catch(() => Bun.sleep(3000).then(() => containers.remove(id, execution)));
        for (const volume of volumes.reverse()) await docker(["volume", "rm", volume]);
        await docker(["image", "rm", tag], true);
        await rm(folder, { recursive: true, force: true });
      }
    },
    30_000,
  );
}
