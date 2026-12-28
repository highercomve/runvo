import { expect, test } from "bun:test";
import { chown, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { id } from "@runvo/core";
import { launchSpec } from "@runvo/protocol";
import { makeStepFiles } from "../files";
import type { RunnerSettings } from "../interfaces";
import { makeContainers, template } from "./containers";
import { openDocker } from "./docker";
import { attachTerminal } from "./terminal";
import { GH_TOKEN_PROMPT, ghPath, toolFiles } from "./tool-files";

const spec = (extra: object = {}) =>
  launchSpec.parse({
    owner: "run/build",
    epoch: 1,
    execution: Bun.randomUUIDv7(),
    startKey: Bun.randomUUIDv7(),
    generation: 1,
    kind: "script",
    image: "test@sha256:" + "a".repeat(64),
    script: "true",
    env: {},
    secrets: [],
    tools: [],
    files: { from: "none", siblings: {} },
    hosts: [],
    limits: { seconds: 10, cpu: 1, memoryMb: 128, diskMb: 64, logMb: 1 },
    ...extra,
  });

const loginId = () => id<"login">().parse(Bun.randomUUIDv7());
const digest = "sha256:" + "b".repeat(64);
const gh = (login = loginId()) => ({ tool: "gh" as const, id: login, folder: `${login}/${Bun.randomUUIDv7()}` });
const settings = (installation: string, folder: string, image = digest): RunnerSettings => ({
  installation,
  dockerSocket: "/var/run/docker.sock",
  database: "",
  filesFolder: "",
  filesVolume: "",
  proxySocket: "",
  proxyContainer: "",
  labels: { "runvo.test": installation },
  graceSeconds: 0,
  gh: { image, folder },
});

test("tools add a read-only image and login and preserve the agent and script PATH order", async () => {
  const folder = await mkdtemp(join(tmpdir(), "runvo-gh-"));
  try {
    const tool = gh();
    const files = toolFiles(settings("test", folder));
    if (!files) throw new Error("Missing tool files");
    const writable = await files.prepare(tool.folder, true, false);
    expect(writable[0]?.readOnly).toBe(false);
    await writeFile(join(folder, tool.folder, "hosts.yml"), "{}");
    const mounts = await files.prepare(tool.folder, false, true);
    const script = template(spec({ tools: [tool] }), "network", mounts, {}, undefined, undefined, { image: digest, path: "/image/bin" });
    const agent = template(
      spec({ tools: [tool], kind: "agent", image: "agent", agent: { agent: "claude", permissions: "allow", callLimit: 5 }, login: { id: loginId(), folder: "agent-login" } }),
      "network",
      mounts,
      {},
      undefined,
      undefined,
      { image: digest, path: "/image/bin" },
    );
    expect(script.HostConfig.Mounts).toMatchObject([
      { Type: "volume", Source: "test-tool-logins", ReadOnly: true, VolumeOptions: { Subpath: tool.folder } },
      { Type: "volume", Target: "/home/agent/.local/share/gh/extensions", ReadOnly: true },
      { Type: "image", Source: digest, Target: ghPath, ReadOnly: true, ImageOptions: { Subpath: "tools" } },
    ]);
    expect(script.Env).toContain(`PATH=${ghPath}:/image/bin`);
    expect(agent.Env).toContain(`PATH=/image/bin:${ghPath}`);
    expect(script.Env).toContain("GIT_CONFIG_KEY_1=credential.https://github.com.helper");
    expect(script.Env).toContain(`GIT_CONFIG_VALUE_1=!${ghPath}/gh auth git-credential`);
    const bare = template(spec(), "network", [], {});
    expect(bare.HostConfig.Mounts).toEqual([]);
    expect(bare.Env.some((entry) => entry.startsWith("GH_"))).toBe(false);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the token terminal accepts input only after the no-echo prompt", async () => {
  const folder = await mkdtemp(join(tmpdir(), "runvo-gh-terminal-"));
  const socket = join(folder, "docker.sock");
  const peer = Promise.withResolvers<Socket>();
  const started = Promise.withResolvers<void>();
  const received = Promise.withResolvers<string>();
  const server = createServer((connection) => {
    connection.once("data", () => {
      connection.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
      connection.once("data", (keys) => received.resolve(keys.toString()));
      peer.resolve(connection);
    });
  });
  server.listen(socket, started.resolve);
  try {
    await started.promise;
    const attached = await attachTerminal(socket, openDocker(socket), "test", GH_TOKEN_PROMPT);
    const connection = await peer.promise;
    let ready = false;
    const opening = attached.open().then((terminal) => {
      ready = true;
      return terminal;
    });
    connection.write(GH_TOKEN_PROMPT.slice(0, 10));
    await Bun.sleep(10);
    expect(ready).toBe(false);
    connection.write(GH_TOKEN_PROMPT.slice(10));
    const terminal = await opening;
    terminal.write(new TextEncoder().encode("sample input"));
    expect(await received.promise).toBe("sample input");
    attached.close();
  } finally {
    server.close();
    await rm(folder, { recursive: true, force: true });
  }
});

async function docker(args: string[], allowFailure = false) {
  const child = Bun.spawn(["docker", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code && !allowFailure) throw new Error(err);
  return out.trim();
}

test.skipIf(process.env.RUNVO_DOCKER !== "1")(
  "Docker mounts gh on Alpine, Debian and a Claude agent image with a read-only login",
  async () => {
    const installation = `tools-${Bun.randomUUIDv7()}`;
    const root = resolve(import.meta.dir, "../../../..");
    const label = `runvo.test=${installation}`;
    const tool = gh();
    const path = await mkdtemp(join(tmpdir(), "runvo-gh-docker-"));
    const logins = join(path, "logins");
    const files = join(path, "files");
    const volume = `${installation}-tool-logins`;
    const filesVolume = `${installation}-files`;
    const ghTag = `${installation}-gh:local`;
    const agentTag = `${installation}-claude:local`;
    const check =
      'set -e; gh --version; mkdir -p "$HOME/.local/bin"; touch "$HOME/.local/bin/example" "$XDG_DATA_HOME/example"; test -r "$GH_CONFIG_DIR/hosts.yml"; if touch "$GH_CONFIG_DIR/new" || sh -c \'echo invalid > "$GH_CONFIG_DIR/hosts.yml"\' || mv "$GH_CONFIG_DIR/hosts.yml" "$GH_CONFIG_DIR/old" || touch /opt/runvo/tools/gh/new || touch "$XDG_DATA_HOME/gh/extensions/new"; then exit 1; fi';
    try {
      for (const [name, tag] of [
        ["tool-gh", ghTag],
        ["agent-claude", agentTag],
      ] as const)
        await docker(["build", "--label", label, "-f", `docker/Dockerfile.${name}`, "-t", tag, root]);
      const image = await docker(["image", "inspect", "--format", "{{.Id}}", ghTag]);
      for (const base of ["alpine:3.23", "debian:trixie-slim"]) await docker(["pull", base]);
      const config = { ...settings(installation, logins, image), filesFolder: files, filesVolume };
      for (const [name, source] of [
        [volume, logins],
        [filesVolume, files],
      ] as const) {
        await mkdir(source);
        await docker(["volume", "create", "--label", label, "--opt", "type=none", "--opt", "o=bind", "--opt", `device=${source}`, name]);
      }
      const credentials = toolFiles(config);
      if (!credentials) throw new Error("Missing tool files");
      await credentials.prepare(tool.folder, true, false);
      const hosts = join(logins, tool.folder, "hosts.yml");
      await writeFile(hosts, "{}");
      if (process.getuid?.() === 0) await chown(hosts, 1000, 1000);
      const loginMounts = await credentials.prepare(tool.folder, false, true);
      const stepFiles = makeStepFiles(config, async () => {
        throw new Error("Unexpected helper");
      });
      const engine = makeContainers(config);
      for (const base of ["alpine:3.23", "debian:trixie-slim", agentTag]) {
        const isAgent = base === agentTag;
        const work = isAgent ? { kind: "agent", image: "agent", agent: { agent: "claude", permissions: "allow", callLimit: 5 }, login: { id: loginId(), folder: "agent-login" } } : { script: check };
        const launch = { ...spec({ tools: [tool], ...work }), image: base };
        // Use the step's real template and exercise both agent and script PATH ordering.
        const prepared = await stepFiles.prepare(launch, []);
        if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
        const body = template(launch, "none", [...prepared.value.mounts, ...loginMounts], { "runvo.test": installation }, undefined, undefined, { image });
        const engineApi = openDocker("/var/run/docker.sock");
        const entry = ["/usr/bin/setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "/bin/sh", "-ec", check];
        const { Id } = await engineApi.ask<{ Id: string }>("POST", "/containers/create", isAgent ? { ...body, Entrypoint: entry } : body);
        try {
          await engine.start(Id);
          expect(await docker(["wait", Id])).toBe("0");
          expect(await docker(["logs", Id])).toContain("gh version 2.85.0");
        } finally {
          await docker(["rm", "-f", Id], true);
        }
      }
    } finally {
      await docker(["volume", "rm", volume, filesVolume], true);
      await docker(["image", "rm", ghTag, agentTag], true);
      await rm(path, { recursive: true, force: true });
    }
  },
  600_000,
);
