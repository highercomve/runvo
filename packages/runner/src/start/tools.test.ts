import { expect, test } from "bun:test";
import { chown, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { id } from "@runvo/core";
import { launchSpec } from "@runvo/protocol";
import { makeStepFiles } from "../files";
import type { RunnerSettings } from "../interfaces";
import { makeContainers, type ToolImage, template } from "./containers";
import { openDocker } from "./docker";
import { attachTerminal } from "./terminal";
import { TOKEN_PROMPT, toolCheck, toolFiles, toolPath, toolSignIn } from "./tool-files";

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
const ghPath = toolPath("gh");
const gh = (login = loginId()) => ({ tool: "gh" as const, id: login, folder: `${login}/${Bun.randomUUIDv7()}` });
const glab = (host = "gitlab.example.org:8443", login = loginId()) => ({ tool: "glab" as const, id: login, folder: `${login}/${Bun.randomUUIDv7()}`, host });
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
  glab: { image, folder },
});

test("tools add a read-only image and login and preserve the agent and script PATH order", async () => {
  const folder = await mkdtemp(join(tmpdir(), "runvo-gh-"));
  try {
    const tool = gh();
    const files = toolFiles(settings("test", folder))("gh");
    if (!files) throw new Error("Missing tool files");
    const writable = await files.prepare(tool, true, false);
    expect(writable[0]?.readOnly).toBe(false);
    await writeFile(join(folder, tool.folder, "hosts.yml"), "{}");
    const mounts = await files.prepare(tool, false, true);
    const script = template(spec({ tools: [tool] }), "network", mounts, {}, undefined, undefined, [{ tool: "gh", image: digest, path: "/image/bin" }]);
    const agent = template(
      spec({ tools: [tool], kind: "agent", image: "agent", agent: { agent: "claude", permissions: "allow", callLimit: 5 }, login: { id: loginId(), folder: "agent-login" } }),
      "network",
      mounts,
      {},
      undefined,
      undefined,
      [{ tool: "gh", image: digest, path: "/image/bin" }],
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
    const attached = await attachTerminal(socket, openDocker(socket), "test", TOKEN_PROMPT);
    const connection = await peer.promise;
    let ready = false;
    const opening = attached.open().then((terminal) => {
      ready = true;
      return terminal;
    });
    connection.write(TOKEN_PROMPT.slice(0, 10));
    await Bun.sleep(10);
    expect(ready).toBe(false);
    connection.write(TOKEN_PROMPT.slice(10));
    const terminal = await opening;
    terminal.write(new TextEncoder().encode("sample input"));
    expect(await received.promise).toBe("sample input");
    attached.close();
  } finally {
    server.close();
    await rm(folder, { recursive: true, force: true });
  }
});

async function docker(args: string[], allowFailure = false, includeStderr = false) {
  const child = Bun.spawn(["docker", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code && !allowFailure) throw new Error(err);
  return (includeStderr ? out + err : out).trim();
}

async function gitLabDockerLogin(path: string, config: RunnerSettings, image: string, base: string, label: Record<string, string>) {
  const hostname = "gitlab.example.org";
  const key = join(path, "test-key.pem");
  const cert = join(path, "test-cert.pem");
  const certificate = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    key,
    "-out",
    cert,
    "-days",
    "1",
    "-nodes",
    "-subj",
    `/CN=${hostname}`,
    "-addext",
    `subjectAltName=DNS:${hostname}`,
  ]);
  if (certificate.exitCode !== 0) throw new Error("Could not make a local test certificate.");
  const token = "test-gitlab-token";
  let status = 200;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: Bun.file(key), cert: Bun.file(cert) },
    fetch(request, server): Response {
      if (request.headers.get("private-token") !== token) return Response.json({ errors: ["Missing test token"] }, { status: 401 });
      if (new URL(request.url).pathname === "/api/v4/user") return Response.json(status === 200 ? { id: 45, username: "team.bot" } : { errors: ["Private detail"] }, { status });
      return Response.json({ web_url: `https://${hostname}:${server.port}/team/project` });
    },
  });
  try {
    const tool = glab(`${hostname}:${server.port}`);
    const files = toolFiles(config)("glab");
    if (!files) throw new Error("Missing GitLab files");
    const engine = openDocker(config.dockerSocket);
    const launch = () => ({ ...spec({ tools: [tool], kind: "account_check", image: "helper", script: undefined, toolCheck: "candidate", env: { SSL_CERT_FILE: "/gitlab-test.pem" } }), image: base });
    const run = async (launch: ReturnType<typeof spec>, mounts: Awaited<ReturnType<typeof files.prepare>>, signIn = false, tty = signIn) => {
      const body = template(launch, "host", mounts, label, undefined, signIn ? { command: toolSignIn(tool, "token"), method: "token" } : undefined, [{ tool: "glab", image }]);
      const { Id } = await engine.ask<{ Id: string }>("POST", "/containers/create", {
        ...body,
        ...(tty && { Tty: true, OpenStdin: true }),
        HostConfig: { ...body.HostConfig, ExtraHosts: [`${hostname}:127.0.0.1`], Binds: [`${cert}:/gitlab-test.pem:ro`], Tmpfs: { "/tmp": "mode=1777,exec" } },
      });
      try {
        if (!tty) {
          await engine.ask("POST", `/containers/${Id}/start`);
          return { code: await docker(["wait", Id]), output: await docker(["logs", Id], false, true) };
        }
        let output = "";
        const child = Bun.spawn(["docker", "start", "-ai", Id], {
          terminal: {
            data(terminal, data) {
              const before = output.includes(TOKEN_PROMPT);
              output += new TextDecoder().decode(data);
              if (signIn && !before && output.includes(TOKEN_PROMPT)) terminal.write(`${token}\n\x04`);
            },
          },
        });
        const timer = setTimeout(() => child.kill(), 15_000);
        try {
          return { code: String(await child.exited), output };
        } finally {
          clearTimeout(timer);
          child.terminal?.close();
        }
      } finally {
        await docker(["rm", "-f", Id], true);
      }
    };
    const signed = await run(launch(), await files.prepare(tool, true, false), true);
    expect(signed.code).toBe("0");
    expect(signed.output).toContain("GitLab sign-in finished.");
    expect(signed.output.includes(token)).toBe(false);
    for (status of [401, 403, 200]) {
      const checked = await run(launch(), await files.prepare(tool, false, true));
      expect(checked.code).toBe(status === 200 ? "0" : "1");
      expect(checked.output).toContain(status === 200 ? "45\tteam.bot" : `HTTP ${status}`);
      expect(checked.output).not.toContain("Private detail");
    }
    const mounts = await files.prepare(tool, false, false);
    const script = `set -e
    credential() { printf 'url=%s/team/project.git\\n\\n' "$1" | git credential fill; }
    login=$(credential https://${tool.host})
    printf '%s\\n' "$login" | grep -q '^username=team[.]bot$'
    printf '%s\\n' "$login" | grep -q '^password=.'
    for url in https://${hostname} https://${hostname}:1 https://gitlab.com http://${tool.host}; do
      if credential "$url" >/dev/null 2>&1; then exit 1; fi
    done
    test "$(glab api user 2>&1)" = '{"id":45,"username":"team.bot"}'
    cd "$(mktemp -d)"
    git init -q
    printf '#!/bin/sh\\ntouch /tmp/browser-opened\\n' >/tmp/xdg-open
    chmod +x /tmp/xdg-open
    export PATH="/tmp:$PATH"
    mkdir .git/glab-cli
    printf 'browser: /tmp/xdg-open\\n' >.git/glab-cli/config.yml
    if glab repo view --web https://${tool.host}/team/project; then exit 1; fi
    test ! -e /tmp/browser-opened
    if glab auth login --hostname ${tool.host} >/tmp/prompt 2>&1; then exit 1; fi
    grep -q 'not running interactively' /tmp/prompt`;
    const step = { ...spec({ tools: [tool], script, env: { SSL_CERT_FILE: "/gitlab-test.pem", NO_PROMPT: "false" } }), image: base };
    expect(await run(step, mounts, false, true)).toMatchObject({ code: "0" });
    return { tool, mounts };
  } finally {
    server.stop(true);
  }
}

for (const gitlab of [false, true])
  test.skipIf(process.env.RUNVO_DOCKER !== "1")(
    gitlab
      ? "Docker signs in to GitLab by token, scopes Git credentials, and mounts gh and glab together on Alpine, Debian and Claude"
      : "Docker mounts gh on Alpine, Debian and a Claude agent image with a read-only login",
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
      const glabTag = `${installation}-glab:local`;
      const agentTag = `${installation}-claude:local`;
      const check =
        'set -e; gh --version; mkdir -p "$HOME/.local/bin"; touch "$HOME/.local/bin/example" "$XDG_DATA_HOME/example"; test -r "$GH_CONFIG_DIR/hosts.yml"; if touch "$GH_CONFIG_DIR/new" || sh -c \'echo invalid > "$GH_CONFIG_DIR/hosts.yml"\' || mv "$GH_CONFIG_DIR/hosts.yml" "$GH_CONFIG_DIR/old" || touch /opt/runvo/tools/gh/new || touch "$XDG_DATA_HOME/gh/extensions/new"; then exit 1; fi';
      const glabCheck = `
      glab --version
      test -r "$GLAB_CONFIG_DIR/config.yml"
      if touch "$GLAB_CONFIG_DIR/new" || sh -c 'echo invalid > "$GLAB_CONFIG_DIR/config.yml"' || touch /opt/runvo/tools/glab/new; then exit 1; fi
      test -z "$(glab alias list)"
    `;
      try {
        await docker(["build", "--label", label, "-f", "docker/Dockerfile.tool-gh", "-t", ghTag, join(root, "docker")]);
        await docker(["build", "--label", label, "-f", "docker/Dockerfile.agent-claude", "-t", agentTag, root]);
        if (gitlab) await docker(["build", "--label", label, "-f", "docker/Dockerfile.tool-glab", "-t", glabTag, join(root, "docker")]);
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
        const credentials = toolFiles(config)("gh");
        if (!credentials) throw new Error("Missing tool files");
        await credentials.prepare(tool, true, false);
        const hosts = join(logins, tool.folder, "hosts.yml");
        await writeFile(hosts, "{}");
        if (process.getuid?.() === 0) await chown(hosts, 1000, 1000);
        const loginMounts = await credentials.prepare(tool, false, true);
        const mounted: ToolImage[] = [{ tool: "gh", image }];
        const gitlabLogin = await (async () => {
          if (!gitlab) return undefined;
          const glabImage = await docker(["image", "inspect", "--format", "{{.Id}}", glabTag]);
          const { tool: login, mounts } = await gitLabDockerLogin(path, config, glabImage, agentTag, { "runvo.test": installation });
          loginMounts.push(...mounts);
          mounted.push({ tool: "glab", image: glabImage });
          return login;
        })();
        const script = gitlab ? check + "\n" + glabCheck : check;
        const engine = makeContainers(config, agentTag);
        const stepFiles = makeStepFiles(config, engine.helper);
        for (const base of ["alpine:3.23", "debian:trixie-slim", agentTag]) {
          const isAgent = base === agentTag;
          const work = isAgent ? { kind: "agent", image: "agent", agent: { agent: "claude", permissions: "allow", callLimit: 5 }, login: { id: loginId(), folder: "agent-login" } } : { script };
          const launch = { ...spec({ tools: [tool, ...(gitlabLogin ? [gitlabLogin] : [])], ...work }), image: base };
          const prepared = await stepFiles.prepare(launch, []);
          if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
          const body = template(launch, "none", [...prepared.value.mounts, ...loginMounts], { "runvo.test": installation }, undefined, undefined, mounted);
          const engineApi = openDocker("/var/run/docker.sock");
          const entry = ["/usr/bin/setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "/bin/sh", "-ec", script];
          let container: string | undefined;
          try {
            container = (await engineApi.ask<{ Id: string }>("POST", "/containers/create", isAgent ? { ...body, Entrypoint: entry } : body)).Id;
            await engine.start(container);
            expect(await docker(["wait", container])).toBe("0");
            const output = await docker(["logs", container]);
            expect(output).toContain("gh version 2.85.0");
            if (gitlab) expect(output).toContain("glab 1.105.0");
          } finally {
            if (container) await docker(["rm", "-f", container], true);
            await stepFiles.remove({ execution: launch.execution, privateOnly: false });
          }
        }
      } finally {
        await docker(["volume", "rm", volume, filesVolume], true);
        await docker(["image", "rm", ghTag, agentTag, ...(gitlab ? [glabTag] : [])], true);
        await rm(path, { recursive: true, force: true });
      }
    },
    600_000,
  );

const fakeConfig = (host: string) =>
  JSON.stringify({
    editor: "custom-editor",
    aliases: { example: "!echo unexpected" },
    hosts: {
      [host]: { token: "sample-credential", api_host: "other.example.org", api_protocol: "http", is_oauth2: true },
      "other.example.org": { token: "unused-credential", user: "other" },
    },
  });

const accountResponse = `printf '%s\\r\\n' 'HTTP/2.0 200 OK' 'Content-Type: application/json' 'X-Private: hidden' ''; echo '{"id":45,"username":"team.bot","email":"private@example.org"}'`;

function checkGitLab(tool: ReturnType<typeof glab>, fake: string, config?: string) {
  const check = toolCheck(tool, config !== undefined);
  return Bun.spawnSync([process.execPath, ...check.slice(1, 5), "/bin/sh", "-c", fake], {
    env: { ...process.env, GLAB_CONFIG_DIR: config },
  });
}

test("GitLab checks a token-only config and saves the verified username before mounting a step", async () => {
  const folder = await mkdtemp(join(tmpdir(), "runvo-glab-"));
  try {
    const github = gh();
    const gitlab = glab();
    const tools = toolFiles(settings("test", folder));
    const gitlabFiles = tools("glab");
    const githubFiles = tools("gh");
    if (!gitlabFiles || !githubFiles) throw new Error("Missing tool files");
    const [writable] = await gitlabFiles.prepare(gitlab, true, false);
    expect(writable?.readOnly).toBe(false);
    const config = join(folder, gitlab.folder, "config.yml");
    await writeFile(config, fakeConfig(gitlab.host));
    await writeFile(join(folder, gitlab.folder, "aliases.yml"), "danger: '!echo unexpected'\n");
    await githubFiles.prepare(github, true, false);
    await writeFile(join(folder, github.folder, "hosts.yml"), "{}");
    const [candidate] = await gitlabFiles.prepare(gitlab, false, true);
    expect(candidate?.readOnly).toBe(false);
    const checked = checkGitLab(gitlab, accountResponse, join(folder, gitlab.folder));
    expect(checked.stdout.toString()).toBe("45\tteam.bot\n");
    expect(checked.exitCode).toBe(0);
    const mounts = [...(await githubFiles.prepare(github, false, true)), ...(await gitlabFiles.prepare(gitlab, false, false))];
    expect(await readdir(join(folder, gitlab.folder))).toEqual(["config.yml"]);
    expect(Bun.YAML.parse(await readFile(config, "utf8"))).toEqual({
      host: gitlab.host,
      git_protocol: "https",
      api_protocol: "https",
      aliases: {},
      hosts: { [gitlab.host]: { token: "sample-credential", user: "team.bot", api_host: gitlab.host, api_protocol: "https", git_protocol: "https" } },
    });
    const body = template(spec({ tools: [github, gitlab], env: { NO_PROMPT: "false" } }), "network", mounts, {}, undefined, undefined, [
      { tool: "gh", image: digest, path: "/image/bin" },
      { tool: "glab", image: digest, path: "/image/bin" },
    ]);
    expect(body.HostConfig.Mounts.every((mount) => mount.ReadOnly)).toBe(true);
    expect(body.Env).not.toContain("NO_PROMPT=false");
    expect(body.HostConfig.Mounts.filter((mount) => mount.Type === "image").map((mount) => mount.Target)).toEqual([ghPath, toolPath("glab")]);
    expect(body.Env).toEqual(
      expect.arrayContaining([
        `PATH=${ghPath}:${toolPath("glab")}:/image/bin`,
        "GIT_CONFIG_COUNT=4",
        "GIT_CONFIG_KEY_1=credential.https://github.com.helper",
        `GIT_CONFIG_KEY_3=credential.https://${gitlab.host}.helper`,
        "NO_PROMPT",
        "GLAB_NO_PROMPT=true",
        "GLAB_CHECK_UPDATE=false",
        "GLAB_SHOW_WHATS_NEW=false",
        "GLAB_SEND_TELEMETRY=false",
        "BROWSER=/bin/false",
        "GLAB_EDITOR=/bin/false",
      ]),
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the GitLab terminal uses stdin and its account check keeps only the account", async () => {
  const gitlab = glab();
  const signIn = toolSignIn(gitlab, "token");
  expect(signIn.slice(4)).toEqual([`${toolPath("glab")}/glab`, "auth", "login", "--hostname", gitlab.host, "--api-host", gitlab.host, "--api-protocol", "https", "--git-protocol", "https", "--stdin"]);
  expect(signIn[2]).toContain("stty -echo");
  expect(signIn[2]).toContain(">/dev/null 2>&1");
  const body = template(spec({ tools: [gitlab], toolCheck: "candidate", kind: "account_check", image: "helper" }), "network", [], {}, undefined, { command: signIn, method: "token" }, [
    { tool: "glab", image: digest },
  ]);
  expect(body.HostConfig.LogConfig).toEqual({ Type: "none" });
  const check = toolCheck(gitlab, false);
  expect(check.slice(6)).toEqual(["api", "--include", "user"]);
  expect(body.Env).toContain(`GITLAB_HOST=https://${gitlab.host}`);
  const success = checkGitLab(gitlab, accountResponse);
  expect(success.exitCode).toBe(0);
  expect(success.stdout.toString()).toBe("45\tteam.bot\n");
  for (const status of [401, 403, 502]) {
    const refused = checkGitLab(gitlab, `printf '%s\\r\\n' 'HTTP/1.1 ${status} Error' 'X-Private: hidden' ''; echo '{"errors":["private error"]}'; echo "private error" >&2; exit 1`);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout.toString()).toBe("");
    expect(refused.stderr.toString()).toBe(status === 502 ? "" : `HTTP ${status}\n`);
  }
});

test("a footer launch keeps the mounted tools in their original PATH order", () => {
  const tools = [gh(), glab()];
  const footer = { line: "Written by Runvo · run abcd", comments: true, descriptions: false };
  const mounts = tools.map(({ tool }) => ({ tool, image: digest, path: "/image/bin" }));
  const agent = { kind: "agent", image: "agent", agent: { agent: "claude", permissions: "allow", callLimit: 5 }, login: { id: loginId(), folder: "agent" } };
  const original = template(spec({ tools }), "none", [], {}, undefined, undefined, mounts);
  expect(original.Env).toContain(`PATH=${ghPath}:${toolPath("glab")}:/image/bin`);
  expect(original.Env.some((value) => value.startsWith("RUNVO_TOOL_FOOTER"))).toBe(false);
  const paths = `${ghPath}/footer:${toolPath("glab")}/footer`;
  for (const kind of [{}, agent]) {
    const body = template(spec({ tools, footer, ...kind }), "none", [], {}, undefined, undefined, mounts);
    expect(body.Env).toContain(kind === agent ? `PATH=/image/bin:${paths}` : `PATH=${paths}:/image/bin`);
    expect(body.Env).toContain(`RUNVO_TOOL_FOOTER=${footer.line}`);
    expect(body.Env).toContain("RUNVO_TOOL_FOOTER_COMMENTS=1");
    expect(body.Env).toContain("RUNVO_TOOL_FOOTER_DESCRIPTIONS=");
  }
});

test.skipIf(process.env.RUNVO_DOCKER !== "1")(
  "Docker runs both project footer wrappers on Alpine, Debian and Claude",
  async () => {
    const root = resolve(import.meta.dir, "../../../..");
    const installation = `footer-${Bun.randomUUIDv7()}`;
    const label = `runvo.test=${installation}`;
    const path = await mkdtemp(join(tmpdir(), "runvo-footer-docker-"));
    const agentTag = `${installation}-claude:local`;
    const toolTags: string[] = [];
    try {
      const mounted: ToolImage[] = [];
      const tools = [gh(), glab()];
      for (const { tool } of tools) {
        const original = `${installation}-${tool}:original`;
        const fake = `${installation}-${tool}:fake`;
        toolTags.unshift(fake, original);
        await docker(["build", "--label", label, "-f", `docker/Dockerfile.tool-${tool}`, "-t", original, join(root, "docker")]);
        expect(await docker(["image", "inspect", "--format", '{{index .Config.Labels "runvo.tool-footer"}}', original])).toBe("1");
        await writeFile(join(path, "Dockerfile"), `FROM ${original}\nCOPY --chmod=755 fake /tools/${tool}\n`);
        await writeFile(join(path, "fake"), '#!/bin/sh\ncase "$3" in -F) exec cat "$4";; -m) printf "%s" "$4";; *) exit 5;; esac\n');
        await docker(["build", "--label", label, "-t", fake, path]);
        mounted.push({ tool, image: await docker(["image", "inspect", "--format", "{{.Id}}", fake]) });
      }
      await docker(["build", "--label", label, "-f", "docker/Dockerfile.agent-claude", "-t", agentTag, root]);
      const line = "Written by Runvo · run abcd";
      const footer = { line, comments: true, descriptions: false };
      const script = `set -e
      test "$(command -v gh)" = "${ghPath}/footer/gh"
      test "$(command -v glab)" = "${toolPath("glab")}/footer/glab"
      test "$(printf 'GitHub body' | gh issue comment -F -)" = "$(printf 'GitHub body\\n\\n%s' "$RUNVO_TOOL_FOOTER")"
      test "$(glab mr note -m 'GitLab body')" = "$(printf 'GitLab body\\n\\n%s' "$RUNVO_TOOL_FOOTER")"`;
      for (const image of ["alpine:3.23", "debian:trixie-slim", agentTag]) {
        const isAgent = image === agentTag;
        if (!isAgent) await docker(["pull", image]);
        const target = isAgent ? { kind: "agent", image: "agent", agent: { agent: "claude", permissions: "allow", callLimit: 5 }, login: { id: loginId(), folder: "agent" } } : {};
        const launch = { ...spec({ tools, footer, script, ...target }), image };
        const body = template(launch, "none", [], { "runvo.test": installation }, undefined, undefined, mounted);
        const api = openDocker("/var/run/docker.sock");
        const entry = ["/usr/bin/setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "/bin/sh", "-ec", script];
        const { Id } = await api.ask<{ Id: string }>("POST", "/containers/create", isAgent ? { ...body, Entrypoint: entry } : body);
        try {
          await docker(["start", Id]);
          expect(await docker(["wait", Id])).toBe("0");
        } finally {
          await docker(["rm", "-f", Id], true);
        }
      }
    } finally {
      await docker(["image", "rm", ...toolTags, agentTag], true);
      await rm(path, { recursive: true, force: true });
    }
  },
  600_000,
);
