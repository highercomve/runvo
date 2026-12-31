import { join } from "node:path";
import type { Action, RunId, StepName } from "@runvo/core";
import type { Operations } from "../../packages/api/src";
import { makeClient } from "../../packages/client/src";
import { bunPlatform } from "../../packages/client/src/bun";
import { docker, Lab, until, value } from "./lab";

export const waitForRelease =
  "while [ ! -f /workspace/c1-release ]; do sleep 0.1; done; rm /workspace/c1-release";

export class WebLab extends Lab {
  protected address = "";
  private cookie = "";
  private readonly keepIn = join(this.root, "client.json");
  readonly writes: { path: string; request: string }[] = [];
  readonly launches: { execution: string; owner: string; generation: number }[] = [];
  readonly runnerCalls: string[] = [];
  private runnerRelay?: Bun.Server<undefined>;
  runnerReply: (path: string, forward: () => Promise<Response>) => Promise<Response> = (
    _,
    forward,
  ) => forward();
  private readonly platform = bunPlatform({ server: "http://localhost", keepIn: this.keepIn });
  readonly client = makeClient("http://localhost", {
    ...this.platform,
    after: (_, work) => this.platform.after(100, work),
    request: async (path, options) => {
      const url = new URL(path);
      if (!this.address) throw new Error("Server is down.");
      let body = options.body;
      if (body) {
        const request = JSON.parse(body);
        if (
          process.env.RUNVO_C1_MUTATION === "request-id" &&
          url.pathname === "/api/start.now" &&
          this.writes.some((write) => write.path === url.pathname)
        ) {
          request.request = Bun.randomUUIDv7();
          body = JSON.stringify(request);
        }
        this.writes.push({ path: url.pathname, request: request.request });
      }
      const response = await fetch(this.address + url.pathname + url.search, {
        ...options,
        body,
        signal: AbortSignal.timeout(60_000),
        headers: { ...options.headers, origin: "http://localhost", cookie: this.cookie },
      });
      const cookie = response.headers.get("set-cookie")?.split(";")[0];
      if (cookie) this.cookie = cookie;
      return { status: response.status, body: await response.text() };
    },
  });
  async server(locked = false) {
    await this.kill("server");
    const relaySocket = join(this.env.RUNVO_RUN_DIR, "backend.sock");
    this.runnerRelay ??= Bun.serve({
      unix: relaySocket,
      idleTimeout: 0,
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        const body = await request.text();
        this.runnerCalls.push(path);
        if (path === "/launch") {
          const [{ execution, owner, generation }] = JSON.parse(body);
          this.launches.push({ execution, owner, generation });
        }
        return this.runnerReply(path, () =>
          fetch(`http://runner${path}`, {
            unix: this.socket,
            method: "POST",
            body,
            keepalive: false,
          }),
        );
      },
    });
    const reservation = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null),
    });
    const port = String(reservation.port);
    await reservation.stop(true);
    const job = this.launchProgram("server", "tests/crash/server.ts", [], {
      RUNVO_RUNNER_SOCKET: relaySocket,
      RUNVO_DATA: this.env.RUNVO_APP_DIR,
      RUNVO_KEYS: this.env.RUNVO_KEYS_DIR,
      RUNVO_PORT: port,
      RUNVO_HOOKS_PORT: "0",
      RUNVO_ADDRESS: "http://localhost",
    });
    this.address = `http://127.0.0.1:${port}`;
    await until("server listener", async () => {
      if (job.exitCode !== null || job.signalCode !== null)
        throw new Error((await this.outcome("server")).err || "Server exited during startup.");
      const response = await fetch(`${this.address}/api/system.status`, {
        signal: AbortSignal.timeout(1_000),
      }).catch(() => undefined);
      return response && (locked || response.ok) ? true : undefined;
    });
    if (!locked && !this.cookie)
      value(await this.client.session.signIn({ password: "C1 disposable owner password" }));
  }

  override async close() {
    await this.runnerRelay?.stop(true);
    await super.close();
  }

  async call<A extends Action>(action: A, input: Operations[A]["in"]) {
    return value(await this.client.call(action, input));
  }

  async pipeline(steps: string, extra = "") {
    const project = await this.call("project.save", { name: "C1" });
    const saved = await this.call("pipeline.save", {
      project: project.id,
      yaml: `version: 1\nname: C1\n${extra}steps:\n${steps}`,
    });
    await until("local image approved", async () => {
      const { images } = await this.call("pipeline.get", { id: saved.id });
      const failed = images.find((image) => image.state === "failed");
      if (failed) throw new Error(failed.problem ?? "Preparing the local image failed.");
      return images.length && images.every((image) => image.state === "ready") ? true : undefined;
    });
    return saved.id;
  }

  async release(execution: string | undefined) {
    if (!execution) throw new Error("The runner did not expose an execution.");
    await until("the script workspace", async () => {
      const [container] = await this.detached("container", [
        "--filter",
        `label=runvo.execution=${execution}`,
        "--filter",
        "status=running",
      ]);
      if (!container) return undefined;
      await docker("exec", "--user", "1000:1000", container, "touch", "/workspace/c1-release");
      return true;
    });
  }

  downloadWorkspace(run: RunId, attempt: string) {
    return fetch(`${this.address}/api/workspace/${run}/${attempt}`, {
      headers: { cookie: this.cookie },
      signal: AbortSignal.timeout(20_000),
    });
  }

  get(run: RunId) {
    return this.call("run.get", { id: run });
  }

  step(run: RunId, name: StepName, state: string) {
    let last: string | undefined;
    return until(`step ${name} to become ${state}`, async () => {
      const view = await this.get(run);
      const step = view.steps.find((step) => step.name === name);
      last = step ? `${step.state}${step.reason ? `: ${step.reason}` : ""}` : "absent";
      return step?.state === state ? step : undefined;
    }).catch(async (error: Error) => {
      const status = await this.call("system.status", {}).catch(() => undefined);
      throw new Error(`${error.message} Last state: ${last}. ${status?.locked ?? ""}`);
    });
  }

  async press(run: RunId, button: Operations["run.press"]["in"]["button"], step?: StepName) {
    const { basis } = await this.get(run);
    return this.call("run.press", { id: run, button, step, basis });
  }

  startsOf(run: RunId, step: StepName) {
    const executions = new Set(
      this.launches
        .filter(({ owner }) => owner === `${run}/${step}`)
        .map(({ execution }) => execution),
    );
    return this.starts.filter((execution) => executions.has(execution));
  }
}
