import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Point, Result } from "@runvo/core";
import { runSetup } from "../../apps/setup/src";
import { createStore } from "../../packages/db/src/store";
import {
  LABEL,
  type LaunchSpec,
  launchSpec,
  PROXY_SOCKET,
  type RunnerRequests,
} from "../../packages/protocol/src";
import { createJournal } from "../../packages/runner/src";

const repo = resolve(import.meta.dir, "../..");
const DOCKER = "/var/run/docker.sock";
const ATTACH = /^POST \/v1\.48\/containers\/([a-f0-9]{64})\/attach\?/;
export const HELPER = "runvo-helper-test";
const TEST_LABEL = "C1";

export function slots(count: number) {
  let active = 0;
  const waiting: { size: number; ready: () => void }[] = [];
  return async (work: () => Promise<void>, size = 1) => {
    if (waiting.length || active + size > count)
      await new Promise<void>((ready) => waiting.push({ size, ready }));
    else active += size;
    try {
      await work();
    } finally {
      active -= size;
      for (let next = waiting[0]; next && active + next.size <= count; next = waiting[0]) {
        waiting.shift();
        active += next.size;
        next.ready();
      }
    }
  };
}

export const labs = slots(2);
const openLabs = new Set<Lab>();
let interrupting = false;

async function interrupt() {
  if (interrupting) return;
  interrupting = true;
  try {
    await closeOpenLabs();
  } finally {
    process.exit(130);
  }
}
process.on("SIGINT", () => void interrupt());

export async function closeOpenLabs() {
  const results = await Promise.allSettled([...openLabs].map((lab) => lab.close()));
  const failed = results.filter((result) => result.status === "rejected");
  if (failed.length)
    throw new AggregateError(
      failed.map((result) => result.reason),
      "C1 cleanup failed.",
    );
}

export async function until<T>(
  description: string,
  check: () => Promise<T | undefined> | T | undefined,
  ms = 60_000,
): Promise<T> {
  const end = performance.now() + ms;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await Bun.sleep(35);
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${description}.`);
}

async function command(args: string[]) {
  const job = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH } });
  const [out, err, code] = await Promise.all([
    new Response(job.stdout).text(),
    new Response(job.stderr).text(),
    job.exited,
  ]);
  return { out: out.trim(), err: err.trim(), code };
}

export async function docker(...args: string[]) {
  const result = await command(["docker", "--host", `unix://${DOCKER}`, ...args]);
  if (result.code) throw new Error(`Docker ${args[0]} failed: ${result.err}`);
  return result.out;
}

/** Passes each connection on, to the socket that its first bytes ask for. */
export function passOn(where: (first: Buffer) => Promise<string>) {
  const connections = new Set<Socket>();
  const server = createServer((from) => {
    from.on("error", () => from.destroy());
    from.once("data", async (first: Buffer) => {
      from.pause();
      const to = connect(await where(first));
      for (const [one, other] of [
        [from, to],
        [to, from],
      ] as const) {
        connections.add(one);
        one.on("error", () => other.destroy());
        one.on("close", () => {
          connections.delete(one);
          other.destroy();
        });
      }
      to.write(first);
      from.pipe(to);
      to.pipe(from);
    });
  });
  return {
    server,
    close() {
      for (const socket of connections) socket.destroy();
      server.close();
    },
  };
}

type Program = "runner" | "server" | "setup";
type Request = { method: string; path: string; body?: string };
type Reply = (request: Request, upstream: () => Promise<Response>) => Promise<Response>;

type Unary = Exclude<
  keyof RunnerRequests,
  "read_log" | "read_spool" | "read_artifact" | "read_workspace"
>;

export class Lab {
  readonly root = mkdtempSync(join(tmpdir(), "runvo-c1-"));
  readonly installation = Bun.randomUUIDv7();
  readonly proxy = `c1-${this.installation}`;
  readonly socket = join(this.root, "run", "runner.sock");
  readonly relaySocket = join(this.root, "docker.sock");
  readonly proxySocket = join(this.root, "proxy", "proxy.sock");
  get env() {
    return {
      PATH: process.env.PATH,
      RUNVO_INSTALLATION: this.installation,
      RUNVO_STATE_DIR: join(this.root, "state"),
      RUNVO_APP_DIR: join(this.root, "app"),
      RUNVO_KEYS_DIR: join(this.root, "keys"),
      RUNVO_RUNNER_DIR: join(this.root, "runner"),
      RUNVO_FILES_DIR: join(this.root, "files"),
      RUNVO_RUN_DIR: join(this.root, "run"),
      RUNVO_RUNNER_FOLDER: join(this.root, "runner"),
      RUNVO_FILES_FOLDER: join(this.root, "files"),
      RUNVO_FILES_VOLUME: this.installation,
      RUNVO_RUNNER_SOCKET: this.socket,
      RUNVO_SERVER_USER: String(process.getuid?.() ?? -1),
      RUNVO_DOCKER_SOCKET: this.relaySocket,
      RUNVO_PROXY_SOCKET: this.proxySocket,
      RUNVO_PROXY_CONTAINER: this.proxy,
      RUNVO_LABELS: JSON.stringify({ "runvo-test": this.testLabel }),
      RUNVO_HELPER_IMAGE: HELPER,
    };
  }

  get labels() {
    return [
      "--label",
      `runvo-test=${this.testLabel}`,
      "--label",
      `${LABEL.installation}=${this.installation}`,
    ];
  }

  get filters() {
    return [
      "--filter",
      `label=runvo-test=${this.testLabel}`,
      "--filter",
      `label=${LABEL.installation}=${this.installation}`,
    ];
  }
  private procs = new Map<Program, { job: Bun.Subprocess; err: Promise<string> }>();
  private relay?: Bun.Server<undefined>;
  private closing?: Promise<void>;
  private usesDocker = false;
  private readonly creating = new Set<Promise<string>>();
  private requests = new Set<Promise<Response>>();
  private readonly executions = new Map<string, string>();
  readonly starts: string[] = [];
  image = "";
  reply: Reply = (_, next) => next();
  readonly testLabel: string;
  constructor(testLabel = TEST_LABEL) {
    this.testLabel = testLabel;
    if (interrupting) {
      rmSync(this.root, { recursive: true, force: true });
      throw new Error("C1 was interrupted.");
    }
    openLabs.add(this);
    for (const name of ["app", "runner", "files", "run", "keys", "proxy"])
      mkdirSync(join(this.root, name));
  }

  private async create(...args: string[]) {
    if (interrupting || this.closing) throw new Error("C1 is closing.");
    const work = docker(...args);
    this.creating.add(work);
    try {
      return await work;
    } finally {
      this.creating.delete(work);
    }
  }

  async openDocker() {
    // An image that was never in a registry may have no digest. The runner needs one, so the relay
    // stands in for the registry.
    this.image = `${HELPER}@${await docker("image", "inspect", "-f", "{{.Id}}", HELPER)}`;
    this.usesDocker = true;
    await this.create(
      "volume",
      "create",
      ...this.labels,
      "--opt",
      "type=none",
      "--opt",
      "o=bind",
      "--opt",
      `device=${this.env.RUNVO_FILES_FOLDER}`,
      this.installation,
    );
    this.relay = Bun.serve({
      unix: this.relaySocket,
      idleTimeout: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        const body = request.method === "POST" && request.body ? await request.text() : undefined;
        const fact = {
          method: request.method,
          path: url.pathname.replace(/^\/v\d+\.\d+/, "") + url.search,
          body,
        };
        try {
          return await this.reply(fact, () => {
            const work = this.forward(fact);
            this.requests.add(work);
            void work.then(
              () => this.requests.delete(work),
              () => this.requests.delete(work),
            );
            return work;
          });
        } catch {
          return new Response("Docker connection interrupted by the lab.", { status: 503 });
        }
      },
    });
  }

  private async forward({ method, path, body }: Request) {
    if (method === "POST" && path.startsWith("/images/create?")) {
      const image = new URL(path, "http://docker").searchParams.get("fromImage");
      return image === this.image || image === `${HELPER}:latest`
        ? new Response("{}\n")
        : new Response("Pulling is disabled in C1.", { status: 403 });
    }
    // The host address reader is outside these tests; no lab container uses the host network.
    if (body && JSON.parse(body).HostConfig?.NetworkMode === "host")
      return new Response("Host networking is disabled in C1.", { status: 403 });
    const answer = await fetch(`http://docker/v1.48${path.replace(this.image, HELPER)}`, {
      unix: DOCKER,
      method,
      body: body?.replace(`"Image":"${this.image}"`, `"Image":"${HELPER}"`),
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(60_000),
    });
    if (answer.ok && method === "GET" && path.startsWith(`/images/${HELPER}`))
      return Response.json({ ...(await answer.json()), RepoDigests: [this.image] });
    if (answer.ok && method === "POST") {
      if (path.startsWith("/containers/create?")) {
        const execution = JSON.parse(body ?? "{}").Labels?.["runvo.execution"];
        if (typeof execution === "string")
          this.executions.set((await answer.clone().json()).Id, execution);
      }
      const started = /^\/containers\/([^/]+)\/start$/.exec(path)?.[1];
      const execution = started && this.executions.get(started);
      if (execution) this.starts.push(execution);
    }
    return answer;
  }

  async createProxy(home = this.root) {
    const network = `${this.proxy}-control`;
    await this.create("network", "create", "--internal", ...this.labels, network);
    await this.create(
      "run",
      "-d",
      "--pull=never",
      "--network",
      network,
      ...this.labels,
      "--label",
      `${LABEL.role}=service`,
      "--label",
      `runvo.home=${home}`,
      "--name",
      this.proxy,
      "--user",
      `${process.getuid?.()}:${process.getgid?.()}`,
      "--mount",
      `type=bind,src=${repo},dst=/src,readonly`,
      "--mount",
      `type=bind,src=${join(this.root, "proxy")},dst=${resolve(PROXY_SOCKET, "..")}`,
      "--workdir",
      "/src",
      HELPER,
      "bun",
      "apps/proxy/src/index.ts",
    );
    await this.rulesReady();
  }

  async rulesReady() {
    await until("proxy control socket", async () => await this.rules().catch(() => undefined));
  }

  async rules(): Promise<unknown[]> {
    const response = await fetch("http://proxy/rules", {
      unix: this.proxySocket,
      signal: AbortSignal.timeout(600),
    });
    if (!response.ok) throw new Error("Proxy rules are unavailable.");
    return response.json();
  }

  arm(program: Program, point: Point | "runner.before_signal") {
    const file = join(this.root, `${program}.arm`);
    rmSync(`${file}.hit`, { force: true });
    writeFileSync(file, point);
  }

  async hit(program: Program, point: Point | "runner.before_signal") {
    const file = join(this.root, `${program}.arm.hit`);
    await until(
      point,
      () => (existsSync(file) && readFileSync(file, "utf8") === point ? true : undefined),
      60_000,
    );
  }

  protected commandOf(_program: Program, args: string[], _env: Record<string, string | undefined>) {
    return ["bun", ...args];
  }

  launchProgram(
    program: Program,
    file: string,
    args: string[] = [],
    extra: Record<string, string> = {},
  ) {
    if (interrupting || this.closing) throw new Error("C1 is closing.");
    const mutant = process.env.RUNVO_C1_MUTATION;
    const preload = mutant ? ["--preload", join(import.meta.dir, "mutation.ts")] : [];
    const env = {
      ...this.env,
      ...extra,
      ...(mutant && { RUNVO_C1_MUTATION: mutant }),
      RUNVO_C1_ARM: join(this.root, `${program}.arm`),
    };
    const job = Bun.spawn(
      this.commandOf(
        program,
        [...preload, "--preload", join(import.meta.dir, "point.ts"), resolve(repo, file), ...args],
        env,
      ),
      {
        env,
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    this.procs.set(program, { job, err: new Response(job.stderr).text() });
    return job;
  }

  async outcome(program: Program) {
    const proc = this.procs.get(program);
    if (!proc) throw new Error(`No ${program} was started.`);
    return { code: await proc.job.exited, signal: proc.job.signalCode, err: await proc.err };
  }

  async whileRunnerStopped(work: () => Promise<void>) {
    const runner = this.procs.get("runner")?.job;
    if (!runner) throw new Error("No runner was started.");
    runner.kill("SIGSTOP");
    try {
      await work();
    } finally {
      runner.kill("SIGCONT");
    }
  }

  async kill(program: Program) {
    const proc = this.procs.get(program);
    proc?.job.kill("SIGKILL");
    await proc?.job.exited;
  }

  async setup() {
    const proc = this.launchProgram("setup", "apps/setup/src/main.ts");
    if (await proc.exited)
      throw new Error((await this.outcome("setup")).err || "Setup did not finish.");
  }

  async runner() {
    await this.kill("runner");
    rmSync(this.socket, { force: true });
    // The runner takes this for its emergency space. Otherwise every lab writes 2 GB.
    for (const part of ["data", "inodes"])
      mkdirSync(join(this.root, "files", ".ballast", part), { recursive: true });
    this.launchProgram("runner", "apps/runner/src/index.ts");
    await until("runner socket", async () => {
      const job = this.procs.get("runner")?.job;
      if (job?.exitCode !== null || job.signalCode !== null)
        throw new Error((await this.outcome("runner")).err || "Runner exited during startup.");
      return this.ask("list").catch(() => undefined);
    });
  }

  async rpc(action: keyof RunnerRequests, args: unknown[]) {
    const response = await fetch(`http://runner/${action}`, {
      unix: this.socket,
      method: "POST",
      body: JSON.stringify(args),
      keepalive: false,
      signal: AbortSignal.timeout(action === "collect" || action === "publish" ? 30_000 : 11_000),
    });
    if (!response.ok)
      throw new Error(`Runner ${action} failed (${response.status}): ${await response.text()}`);
    return response;
  }

  async ask<A extends Unary>(
    action: A,
    ...args: Parameters<RunnerRequests[A]>
  ): Promise<Awaited<ReturnType<RunnerRequests[A]>>> {
    const first = await (await this.rpc(action, args)).text();
    // The socket can close after the runner has answered but before the body arrives.
    // The protocol makes these requests safe to repeat with the same arguments.
    const body = first || (await (await this.rpc(action, args)).text());
    if (!body) throw new Error(`Runner ${action} returned no result twice.`);
    return JSON.parse(body);
  }

  async prepare() {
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
        createStore: (file, id) => createStore(file, id, 0),
        createJournal: (file) => createJournal(file, this.installation, 4),
      }),
    );
    await this.openDocker();
    await this.createProxy();
    await this.runner();
    await this.ask("set_allowed_images", [this.image], 1);
  }

  spec(script = ":", seconds = 90): LaunchSpec {
    const owner = Bun.randomUUIDv7();
    return launchSpec.parse({
      owner,
      execution: Bun.randomUUIDv7(),
      startKey: owner,
      epoch: 1,
      generation: 1,
      kind: "script",
      image: this.image,
      script: `echo began >> /workspace/starts\n${script}`,
      env: {},
      secrets: [],
      tools: [],
      files: { from: "empty", siblings: {} },
      hosts: [],
      limits: { seconds, cpu: 0.5, memoryMb: 32, diskMb: 10, logMb: 1 },
    });
  }

  workspace(spec: LaunchSpec, file: string) {
    return join(this.env.RUNVO_FILES_FOLDER, "attempts", spec.execution, "copy", "workspace", file);
  }

  async over(spec: LaunchSpec) {
    let last: string | undefined;
    return until(
      `quiet execution ${spec.execution}`,
      async () => {
        const facts = await this.ask("inspect", spec.execution);
        last = facts?.state;
        return facts?.state === "over" || facts?.state === "never_started" ? facts : undefined;
      },
      60_000,
    ).catch((error: Error) => {
      throw new Error(`${error.message} Last runner state: ${last ?? "unknown"}.`);
    });
  }

  /**
   * The only door to Docker is the relay of the lab. It can't carry a terminal, so a terminal of
   * our own sign-in goes past it.
   */
  terminalDoor() {
    return passOn(async (first) => {
      const container = ATTACH.exec(first.toString("latin1"))?.[1];
      const ours =
        container !== undefined &&
        (await this.detached("container", ["--no-trunc"])).includes(container);
      return ours ? DOCKER : this.relaySocket;
    });
  }

  async detached(kind: "network" | "container" | "volume", extra: string[] = []) {
    const args = kind === "container" ? ["-aq"] : ["-q"];
    return (await docker(kind, "ls", ...args, ...this.filters, ...extra))
      .split("\n")
      .filter(Boolean);
  }

  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose() {
    try {
      await Promise.all([...this.procs.keys()].map((name) => this.kill(name)));
      await this.relay?.stop(true);
      await Promise.allSettled([...this.creating, ...this.requests]);
      if (this.usesDocker) {
        const problems: unknown[] = [];
        for (const kind of ["container", "network", "volume"] as const) {
          try {
            await until(
              `Docker to remove C1 ${kind} resources`,
              async () => {
                const ids = await this.detached(kind);
                if (!ids.length) return true;
                try {
                  await docker(kind, "rm", ...(kind === "network" ? [] : ["-f"]), ...ids);
                  return true;
                } catch (error) {
                  if (
                    !(error instanceof Error) ||
                    !/already in progress|in use|No such (container|network|volume)/i.test(
                      error.message,
                    )
                  )
                    throw error;
                  return undefined;
                }
              },
              20_000,
            );
          } catch (error) {
            problems.push(error);
          }
        }
        if (problems.length)
          throw new AggregateError(problems, "C1 could not remove all its Docker resources.");
      }
    } finally {
      openLabs.delete(this);
      await this.removeRoot();
    }
  }

  private async removeRoot() {
    try {
      rmSync(this.root, { recursive: true, force: true });
    } catch (error) {
      // OverlayFS creates root-owned work directories even for an unprivileged step.
      if (
        !this.usesDocker ||
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "EACCES"
      )
        throw error;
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
        `type=bind,src=${this.env.RUNVO_FILES_DIR},dst=/files`,
        HELPER,
        "sh",
        "-ec",
        "rm -rf -- /files/attempts/*/work /files/attempts/*/private-work",
      );
      rmSync(this.root, { recursive: true, force: true });
    }
  }
}

export function value<T>(answer: Result<T>): T {
  if (!answer.ok) throw new Error(answer.problems.map((problem) => problem.text).join(" "));
  return answer.value;
}
