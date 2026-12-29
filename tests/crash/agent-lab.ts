import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import type { ExecutionId, RunId } from "@runvo/core";
import { docker, until } from "./lab";
import { WebLab } from "./web-lab";

const repo = resolve(import.meta.dir, "../..");
const BUN = "oven/bun:1.5.0-slim";
const SERVER_USER = 2000;
const DOCKER = "/var/run/docker.sock";
const ATTACH = /^POST \/v1\.48\/containers\/([a-f0-9]{64})\/attach\?/;
const WAIT = 20_000;

/**
 * A lab with an agent image: the real shim, and a stand-in for the CLI. Server and runner have containers and users of their own, as in an installation:
 * the shim reads only what root gave it, and listens only to a server that isn't the agent's user.
 */
export class AgentLab extends WebLab {
  private readonly tag = `runvo-agent-crash-${this.installation}:local`;
  private readonly home = join(this.root, "claude");
  private readonly codexHome = join(this.root, "codex");
  private readonly front = join(this.root, "front.sock");
  private readonly connections = new Set<Socket>();
  private readonly cut = join(this.root, "before-decision");
  private readonly clock = join(this.root, "clock");
  private readonly helper = `agent-crash-helper-${this.installation}`;
  private readonly programs = new Map<string, string>();
  private readonly user = process.getuid?.() ?? 1000;
  private readonly group = process.getgid?.() ?? 1000;
  private login = "";
  private readonly line = join(this.env.RUNVO_RUN_DIR, "agent-lab.sock");
  /** The only door to Docker is the relay of the lab. It can't carry a terminal, so a terminal of our own sign-in goes past it. */
  private readonly door = this.passOn(async (first) => {
    const container = ATTACH.exec(first.toString("latin1"))?.[1];
    const ours = container !== undefined && (await this.detached("container", ["--no-trunc"])).includes(container);
    return ours ? DOCKER : super.env.RUNVO_DOCKER_SOCKET;
  });
  /** The runner answers only its server's user, which is ours here. When the runner dies, the server sees the connection break. */
  private readonly toRunner = this.passOn(async () => this.socket);

  constructor() {
    super("agent-crash");
  }

  /** Passes each connection on, to the socket that its first bytes ask for. */
  private passOn(where: (first: Buffer) => Promise<string>) {
    return createServer((from) => {
      from.on("error", () => from.destroy());
      from.once("data", async (first: Buffer) => {
        from.pause();
        const to = connect(await where(first));
        for (const [one, other] of [
          [from, to],
          [to, from],
        ] as const) {
          this.connections.add(one);
          one.on("error", () => other.destroy());
          one.on("close", () => {
            this.connections.delete(one);
            other.destroy();
          });
        }
        to.write(first);
        from.pipe(to);
        to.pipe(from);
      });
    });
  }

  override get env() {
    return {
      ...super.env,
      RUNVO_AGENT_CLAUDE_IMAGE: this.tag,
      RUNVO_AGENT_CLAUDE_FOLDER: this.home,
      RUNVO_AGENT_CODEX_IMAGE: this.tag,
      RUNVO_AGENT_CODEX_FOLDER: this.codexHome,
      RUNVO_OUTSIDE_ADDRESSES: "",
    };
  }

  override async openDocker() {
    await super.openDocker();
    await new Promise<void>((done) => this.door.listen(this.front, done));
    await new Promise<void>((done) => this.toRunner.listen(this.line, done));
    chmodSync(this.line, 0o666);
    this.reply = (request, forward) => {
      // A step with hosts needs the addresses of this computer. Here the reader sees only its own.
      const body = request.path.startsWith("/containers/create") && request.body ? JSON.parse(request.body) : undefined;
      if (body?.Labels?.["runvo-address-reader"] === "true") {
        body.HostConfig.NetworkMode = "none";
        request.body = JSON.stringify(body);
      }
      return forward();
    };
    mkdirSync(this.home);
    mkdirSync(this.codexHome);
    for (const [name, folder] of [
      ["run", this.env.RUNVO_RUN_DIR],
      ["agent-home-claude", this.home],
      ["agent-home-codex", this.codexHome],
    ])
      await docker("volume", "create", ...this.labels, "--label", `runvo.volume=${name}`, "--opt", "type=none", "--opt", "o=bind", "--opt", `device=${folder}`, `${this.installation}-${name}`);
    await this.buildImage();
    // What root and the server own is out of our reach, so somebody else reads it and gives it back at the end.
    await docker("run", "-d", "--pull=never", "--network", "none", "--user", "0:0", ...this.labels, "--name", this.helper, "--mount", this.rootMount, BUN, "sleep", "infinity");
    await docker("exec", this.helper, "chown", "-R", `${SERVER_USER}:${this.group}`, this.env.RUNVO_APP_DIR, this.env.RUNVO_KEYS_DIR);
    chmodSync(this.root, 0o770);
    // The runner's socket gets our group, so that the lab may ask it too.
    chmodSync(this.env.RUNVO_RUN_DIR, 0o2770);
  }
  private get rootMount() {
    return `type=bind,src=${this.root},dst=${this.root}`;
  }

  /** As docker/Dockerfile.agent-claude does it, but without a network and with the stand-in. */
  private async buildImage() {
    const out = join(this.root, "runvo");
    const built = await Bun.build({
      entrypoints: [
        "apps/shim/src/index.ts",
        "apps/shim/src/ask.ts",
        "packages/agents/src/claude/models.ts",
        "packages/agents/src/claude/fake-claude.ts",
        "packages/agents/src/codex/fake-codex.ts",
      ].map((file) => join(repo, file)),
      outdir: out,
      naming: "[name].js",
      target: "bun",
    });
    if (!built.success) throw new Error(built.logs.join("\n"));
    renameSync(join(out, "models.js"), join(out, "claude-models.js"));
    const claude = join(this.root, "claude.sh");
    writeFileSync(claude, '#!/bin/sh\nif [ "$1" = -p ] && [ "$2" = /usage ]; then echo "Current session: 5% used"; exit 0; fi\nexec /usr/local/bin/bun /opt/runvo/fake-claude.js "$@"\n', {
      mode: 0o755,
    });
    const shim = join(this.root, "shim.sh");
    writeFileSync(
      shim,
      '#!/bin/sh\nif ! grep -q \'"FAKE_HEARD":"quota-switch-crash"\' /run/runvo-shim/start.json; then exec /usr/local/bin/bun /opt/runvo/index.js "$@"; fi\n/usr/local/bin/bun /opt/runvo/index.js "$@"\nstatus=$?\nif [ -e /workspace/quota-old ]; then touch /run/runvo-shim/c1-checkpoint-exited; while [ ! -e /workspace/c1-release ]; do sleep 0.1; done; fi\nexit "$status"\n',
      { mode: 0o755 },
    );
    const codex = join(this.root, "codex.sh");
    writeFileSync(codex, '#!/bin/sh\nif [ "$1" = login ]; then exit 0; fi\nif [ -f /workspace/quota-old ]; then exit 9; fi\nexec /usr/local/bin/bun /opt/runvo/fake-codex.js "$@"\n', { mode: 0o755 });
    writeFileSync(
      join(out, "codex-catalog.js"),
      `
const answer = {
  account: { account: { type: "chatgpt", email: "codex@example.com" } },
  models: { data: [{ model: "gpt", displayName: "GPT", description: "", supportedReasoningEfforts: [] }] },
  usage: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } },
};
console.log(JSON.stringify(answer[process.argv[2]]));
`,
    );
    const base = await docker("create", "--pull=never", "--network", "none", ...this.labels, this.image, "true");
    try {
      await docker("cp", "-L", process.execPath, `${base}:/usr/local/bin/bun`);
      await docker("cp", out, `${base}:/opt/`);
      await docker("cp", claude, `${base}:/usr/local/bin/claude`);
      await docker("cp", shim, `${base}:/opt/runvo/shim.sh`);
      await docker("cp", codex, `${base}:/usr/local/bin/codex`);
      // The labels of the container become labels of the image.
      await docker("commit", "--change", 'ENTRYPOINT ["/opt/runvo/shim.sh"]', base, this.tag);
    } finally {
      await docker("rm", base);
    }
  }

  protected override commandOf(...[program, args, env]: Parameters<WebLab["commandOf"]>) {
    if (program === "setup") return super.commandOf(program, args, env);
    const name = `agent-crash-${program}-${Bun.randomUUIDv7()}`;
    this.programs.set(program, name);
    const { PATH: _, ...known } = env;
    const { RUNVO_PORT: port } = known;
    const server = program === "server";
    const more = server ? { RUNVO_BIND: "0.0.0.0", RUNVO_RUNNER_SOCKET: this.line, CRASH_BEFORE_DECISION: this.cut, CRASH_CLOCK: this.clock } : { RUNVO_DOCKER_SOCKET: this.front };
    return [
      ...["docker", "--host", `unix://${DOCKER}`, "run", "--rm", "--init", "--pull=never", ...this.labels, "--name", name],
      ...(server ? ["--user", `${SERVER_USER}:${this.user}`, "--group-add", String(this.group), "--publish", `127.0.0.1:${port}:${port}`] : ["--user", "0:0", "--network", "none"]),
      ...["--mount", `type=bind,src=${repo},dst=${repo},readonly`, "--mount", this.rootMount],
      ...Object.entries({ ...known, ...more }).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      ...[BUN, "bun", ...args.map((arg) => (arg === join(repo, "tests/crash/server.ts") ? join(repo, "tests/crash/agent-server.ts") : arg))],
    ];
  }

  override async kill(program: Parameters<WebLab["kill"]>[0]) {
    const name = this.programs.get(program);
    // It may have ended by itself.
    if (name) await docker("kill", name).catch(() => {});
    this.programs.delete(program);
    await super.kill(program);
  }

  override async close() {
    try {
      for (const socket of this.connections) socket.destroy();
      this.door.close();
      this.toRunner.close();
      // First they end: afterwards nobody makes files of root any more.
      await this.kill("server");
      await this.kill("runner");
      await docker("exec", this.helper, "chown", "-R", `${this.user}:${this.group}`, this.root).catch(() => {});
      await super.close();
    } finally {
      const images = (await docker("image", "ls", "-q", ...this.filters)).split("\n").filter(Boolean);
      if (images.length) await docker("image", "rm", ...images);
    }
  }

  async signIn(agent = "claude") {
    const { terminal } = await this.call("agent.sign_in", { agent });
    if (agent === "claude") this.login = join(this.home, "steps/login-1", terminal);
    await until(
      "the sign-in",
      async () => {
        const account = (await this.call("agent.list", {})).find((entry) => entry.agent === agent);
        if (account?.problem) throw new Error(account.problem);
        return account?.state === "ready" ? true : undefined;
      },
      WAIT,
    );
  }

  /** What the stand-in wrote down that it was given, in every container of this scenario. */
  private async heard(scenario: string) {
    const text = await docker("exec", this.helper, "sh", "-c", 'if [ -f "$0" ]; then cat "$0"; fi', join(this.login, `heard-${scenario}`));
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  async messages(scenario: string): Promise<string[]> {
    return (await this.heard(scenario)).flatMap((line) => (line.type === "user" ? [line.message.content[0].text] : []));
  }
  async decisions(scenario: string): Promise<string[]> {
    return (await this.heard(scenario)).flatMap((line) => (line.type === "control_response" ? [line.response.response.behavior] : []));
  }

  /** Starts an agent that plays these turns, one for each message that it gets. */
  async start(scenario: string, turns: string[], prompt = `Do ${scenario}.`, model = "agent: claude"): Promise<RunId> {
    const { id: project } = await this.call("project.save", { name: `Crash ${scenario}` });
    const { id: pipeline } = await this.call("pipeline.save", {
      project,
      yaml: `version: 1
name: Crash ${scenario}
steps:
  - id: agent
    type: agent
    ${model}
    prompt: ${JSON.stringify(prompt)}
    interaction: { permissions: ask }
    env: { FAKE_HEARD: "${scenario}", FAKE_TURNS: ${JSON.stringify(JSON.stringify(turns))} }
`,
    });
    const { run } = await this.call("start.now", { pipeline, inputs: {} });
    return run ?? until("the run", async () => (await this.call("run.list", { pipeline })).items[0]?.id, WAIT);
  }

  async state(run: RunId, state: string) {
    let last: string | undefined;
    return until(
      `the agent to become ${state}`,
      async () => {
        const step = (await this.get(run)).steps[0];
        last = `${step?.state} ${step?.reason ?? ""}`;
        return step?.state === state ? step : undefined;
      },
      WAIT,
    ).catch((error: Error) => {
      throw new Error(`${error.message} It is ${last}.`);
    });
  }

  async container(execution: string | undefined) {
    const [container] = await this.detached("container", ["--filter", `label=runvo.execution=${execution}`]);
    if (!execution || !container) throw new Error("The agent has no container.");
    return container;
  }

  async isOver(execution: ExecutionId | undefined) {
    if (!execution) throw new Error("The agent has no execution.");
    await until("the runner to see the end", async () => ((await this.ask("inspect", execution))?.state === "over" ? true : undefined), WAIT);
  }

  private conversationsOf(execution: string) {
    return join(this.home, "steps/private", execution, "projects/-w");
  }
  /** The messages in each conversation that the stand-in keeps for the agent of this execution. */
  async conversations(execution: string): Promise<string[][]> {
    const files = await docker("exec", this.helper, "sh", "-c", 'for file in "$0"/*.jsonl; do tr "\\n" "," < "$file"; echo; done', this.conversationsOf(execution));
    const read = (text: string): { type: string; message: { content: string } }[] => JSON.parse(`[${text.replace(/,$/, "")}]`);
    return files.split("\n").map((file) => read(file).flatMap(({ type, message }) => (type === "user" && typeof message.content === "string" ? [message.content] : [])));
  }
  /** Power can fail before the conversation is on the disk. */
  async loseConversation(execution: string) {
    await docker("exec", this.helper, "sh", "-c", 'rm "$0"/*.jsonl', this.conversationsOf(execution));
  }
  dieBeforeDecision() {
    writeFileSync(this.cut, "");
  }
  /** The server's clock goes on by this much more than time does. */
  skip(minutes: number) {
    const before = existsSync(this.clock) ? Number(readFileSync(this.clock, "utf8")) : 0;
    writeFileSync(this.clock, String(before + minutes * 60_000));
  }
  /** A server that has the same time as the containers again. */
  async realTime() {
    writeFileSync(this.clock, "0");
    await this.server();
  }
}
