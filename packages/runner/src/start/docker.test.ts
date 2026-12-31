// With the real Docker. Everything made here has the label runvo-test=R5 and an installation id of
// its own.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogLine } from "@runvo/core";
import { fakeDisk, fakeNetworks, fakeStepFiles } from "@runvo/fakes";
import { LABEL, type LaunchSpec, launchSpec } from "@runvo/protocol";
import type { RunnerSettings } from "../interfaces";
import { makeContainers, nameOf, template } from "./containers";
import { openDocker, withContainer } from "./docker";
import { makeGate } from "./gate";
import { makeImages } from "./images";
import { createJournal, makeJournal } from "./journal";
import { makeLockedRunner } from "./locked";
import { makeRunner } from "./runner";

setDefaultTimeout(60_000);
const DOCKER = "/var/run/docker.sock";
const docker = openDocker(DOCKER);
const folder = mkdtempSync(join(tmpdir(), "runvo-docker-"));
const IMAGE = "runvo-helper-test";

const settingsOf = (installation: string): RunnerSettings => ({
  installation,
  dockerSocket: DOCKER,
  database: join(folder, `${installation}.db`),
  filesFolder: folder,
  filesVolume: "",
  proxySocket: "",
  proxyContainer: `runvo-r5-proxy-${installation}`,
  labels: { "runvo-test": "R5" },
  graceSeconds: 1,
});

const settings = settingsOf(Bun.randomUUIDv7());
const containers = makeContainers(settings, IMAGE);
const images = makeImages(settings);
createJournal(settings.database, settings.installation, 1);
const journal = makeJournal(settings, 1);
const gate = makeGate({ journal });
const disk = fakeDisk(() => 1);

/** Any service of ours will do: when it was started tells whether Docker ran on. */
const proxy = (
  await docker.ask<{ Id: string }>("POST", `/containers/create?name=${settings.proxyContainer}`, {
    Image: IMAGE,
    Cmd: ["sleep", "600"],
    Labels: {
      "runvo-test": "R5",
      [LABEL.installation]: settings.installation,
      [LABEL.role]: "service",
    },
    HostConfig: { NetworkMode: "none", Init: true },
  })
).Id;
await docker.ask("POST", `/containers/${proxy}/start`);

const runner = makeRunner(
  { journal, gate, containers, images, networks: fakeNetworks(), files: fakeStepFiles(), disk },
  1,
);
await runner.set_allowed_images([IMAGE], 1);

afterAll(async () => {
  for (const { id } of await containers.list()) await containers.remove(id);
  await docker.ask("DELETE", `/containers/${proxy}?force=1&v=1`);
  rmSync(folder, { recursive: true, force: true });
});

let made = 0;

function specOf(script: string, change: object = {}): LaunchSpec {
  const spec = launchSpec.parse({
    owner: "run/build",
    epoch: 1,
    execution: Bun.randomUUIDv7(),
    startKey: "test",
    generation: ++made,
    kind: "script",
    image: `${IMAGE}@sha256:${"0".repeat(64)}`,
    script,
    env: { COLOUR: "blue" },
    secrets: [{ id: Bun.randomUUIDv7(), version: 1, as: "TOKEN", value: "hidden" }],
    tools: [],
    files: { from: "empty", siblings: {} },
    hosts: [],
    limits: { seconds: 60, cpu: 0.5, memoryMb: 64, diskMb: 10, logMb: 1 },
    ...change,
  });
  // An image that was never in a registry may have no digest, so Docker gets its name.
  return { ...spec, image: IMAGE };
}

async function until(check: () => unknown): Promise<void> {
  for (const end = Date.now() + 20_000; !(await check()); await Bun.sleep(50))
    if (Date.now() > end) throw new Error("it didn't happen");
}

async function launch(script: string, change: object = {}) {
  const spec = specOf(script, change);
  const { execution } = spec;
  expect(await runner.launch(spec)).toEqual({ admitted: true });
  await until(async () => (await runner.inspect(execution))?.state !== "possibly_started");
  return execution;
}

async function ending(execution: LaunchSpec["execution"]) {
  await until(async () => (await runner.inspect(execution))?.state === "over");
  return (await runner.inspect(execution))?.ending;
}

const readAll = (execution: LaunchSpec["execution"], from = 0): Promise<LogLine[]> =>
  Array.fromAsync(runner.read_log(execution, from));

test.concurrent("a script gets its values, has no rights, and its log is read without our marker", async () => {
  const execution = await launch(
    'echo "$COLOUR $TOKEN"; id -u; grep CapEff /proc/self/status; touch /x 2>/dev/null || echo read-only >&2; exit 3',
  );
  expect(await ending(execution)).toEqual({
    known: true,
    success: false,
    endedBeforeSignal: true,
    reason: "exit code 3",
  });
  const log = await readAll(execution);
  expect(log.filter((line) => line.stream === "out").map((line) => line.text)).toEqual([
    "blue hidden",
    "1000",
    "CapEff:\t0000000000000000",
  ]);
  expect(log.filter((line) => line.stream === "err").map((line) => line.text)).toEqual([
    "read-only",
  ]);
  expect(log.map((line) => line.position)).toEqual([0, 1, 2, 3]);
  expect(log.every((line) => Math.abs(Date.now() - line.at) < 60_000)).toBe(true);
});
test.concurrent("a script may keep files and programs in memory, up to half of its limit", async () => {
  const execution = await launch(
    'printf "#!/bin/sh\\necho ran\\n" > /dev/shm/x; chmod +x /dev/shm/x; /dev/shm/x; df -k /dev/shm | tail -1 | tr -s " " | cut -d " " -f 1,2',
  );
  expect(await ending(execution)).toMatchObject({ known: true, success: true });
  expect((await readAll(execution)).map((line) => line.text)).toEqual([
    "ran",
    `tmpfs ${32 * 1024}`,
  ]);
});
test.concurrent("reading the log goes on at a position, also of equal lines, and follows a running script", async () => {
  const execution = await launch("for i in 1 2 3; do echo same; done; sleep 1; echo last");
  const log = await readAll(execution, 2);
  expect(log.map((line) => [line.position, line.text])).toEqual([
    [2, "same"],
    [3, "last"],
  ]);
  expect(await ending(execution)).toMatchObject({ success: true });
});
test.concurrent("whoever stops reading a quiet log isn't kept waiting", async () => {
  const execution = await launch("echo one; sleep 30");
  const reading = runner.read_log(execution, 0)[Symbol.asyncIterator]();
  expect((await reading.next()).value).toMatchObject({ text: "one" });
  const waiting = reading.next().catch(() => "ended");
  await reading.return?.();
  expect(await Promise.race([waiting, Bun.sleep(2000).then(() => "still waiting")])).toBe("ended");
  await runner.stop(execution, "stopped");
});
test.concurrent("a script over its log limit fails, also while somebody reads all of it", async () => {
  // 1.5 MB in long lines: Docker still has all of it.
  const execution = await launch(
    "sleep 0.5; i=0; while [ $i -lt 25 ]; do head -c 60000 /dev/zero | tr '\\0' x; echo; i=$((i+1)); done",
  );
  const reading = readAll(execution).catch(() => []);
  expect(await ending(execution)).toMatchObject({
    known: true,
    success: false,
    reason: "log_limit",
  });
  expect((await reading).length).toBeGreaterThan(0);
});
test.concurrent("a log whose beginning Docker threw away is noticed without a reader, and is no success", async () => {
  // Few characters in many lines: within the limit, but more than Docker keeps.
  const execution = await launch("yes | head -n 60000");
  expect(await ending(execution)).toMatchObject({
    known: true,
    success: false,
    reason: "log_limit",
  });
  expect(await runner.inspect(execution)).toMatchObject({ log: "lost" });
  await expect(readAll(execution)).rejects.toThrow("beginning");
});
test.concurrent("a script that ignores the request to end is killed", async () => {
  const execution = await launch("trap '' TERM; while :; do sleep 0.1; done");
  await runner.stop(execution, "stopped");
  expect(await ending(execution)).toEqual({
    known: true,
    success: false,
    endedBeforeSignal: false,
    reason: "stopped",
  });
});
test.concurrent("clean-up removes the container", async () => {
  const execution = await launch("true");
  await ending(execution);
  expect((await containers.list()).some((one) => one.execution === execution)).toBe(true);
  await runner.cleanup(execution, "saved", "nothing");
  expect((await containers.list()).some((one) => one.execution === execution)).toBe(false);
});

test("the template is closed, and refuses what this version can't do", () => {
  const spec = specOf("true");
  const mount = { volume: "files", subpath: "steps/1", at: "/workspace", readOnly: false };
  const body = template(spec, "net", [mount], { a: "b" });
  expect(body).toMatchObject({
    User: "1000:1000",
    WorkingDir: "/workspace",
    Healthcheck: { Test: ["NONE"] },
    Labels: { a: "b", "runvo.execution": spec.execution },
  });
  expect(body.HostConfig).toMatchObject({
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges"],
    ReadonlyRootfs: true,
    NetworkMode: "net",
    RestartPolicy: { Name: "no" },
    Memory: 64 * 1024 * 1024,
    Tmpfs: { "/dev/shm": `rw,exec,nosuid,nodev,mode=1777,size=${32 * 1024 * 1024}` },
    Ulimits: [{ Name: "core", Soft: 1, Hard: 1 }],
  });
  expect(body.HostConfig.Mounts).toEqual([
    {
      Type: "volume",
      Source: "files",
      Target: "/workspace",
      ReadOnly: false,
      VolumeOptions: { Subpath: "steps/1", NoCopy: true },
    },
  ]);
  expect(body.HostConfig).not.toHaveProperty("Privileged");
  expect(body.Env).toContain("HOME=/home/agent");
  expect(template(specOf("true", { env: { HOME: "/tmp" } }), "net", [], {}).Env).toContain(
    "HOME=/tmp",
  );
  const names = (proxy?: string) =>
    template(
      specOf("true", { env: { https_proxy: "http://elsewhere" } }),
      "net",
      [],
      {},
      proxy,
    ).Env.filter((entry) => /proxy/i.test(entry));
  expect(names()).toEqual(["https_proxy=http://elsewhere"]);
  expect(names("http://10.0.0.2:3128")).toContain("https_proxy=http://10.0.0.2:3128");
  expect(names("http://10.0.0.2:3128")).toContain("HTTPS_PROXY=http://10.0.0.2:3128");
  expect(names("http://10.0.0.2:3128")).toContain("NODE_USE_ENV_PROXY=1");
  expect(() => template(specOf("true", { kind: "main_agent" }), "net", [], {})).toThrow(
    "The main agent needs its own private workspace and login",
  );
  expect(() => template(specOf("true", { tools: ["gh"] }), "net", [], {})).toThrow("tools");
});
test.concurrent("a helper container gives its output and leaves nothing", async () => {
  expect(
    await containers.helper({
      command: ["/bin/sh", "-c", "echo out; echo err >&2"],
      mounts: [],
      seconds: 20,
    }),
  ).toEqual({ code: 0, output: "out" });
  expect(
    await containers.helper({
      command: ["/bin/sh", "-c", "echo err >&2; exit 2"],
      mounts: [],
      seconds: 20,
    }),
  ).toEqual({ code: 2, output: "err" });
  await expect(
    containers.helper({ command: ["/bin/sh", "-c", "sleep 30"], mounts: [], seconds: 0.5 }),
  ).rejects.toThrow();
});
test.concurrent("a program that crashes doesn't write its memory to the disk", async () => {
  // Linux starts no dump for a limit of exactly 1 byte.
  const { output } = await containers.helper({
    command: [
      "/bin/sh",
      "-c",
      "grep 'core file' /proc/self/limits; ulimit -S -c unlimited 2>/dev/null; grep 'core file' /proc/self/limits",
    ],
    mounts: [],
    seconds: 20,
  });
  expect(output.split("\n").map((line) => line.trim().split(/\s+/).slice(4, 6))).toEqual([
    ["1", "1"],
    ["1", "1"],
  ]);
});
test.concurrent("an image that is here is described, one that isn't is refused in words", async () => {
  expect(await images.look(IMAGE)).toEqual({
    user: "1000:1000",
    volumes: [],
    path: expect.stringContaining("/usr/bin"),
  });
  await expect(images.look(`debian@sha256:${"0".repeat(64)}`)).rejects.toThrow("No such image");
  await expect(images.look("../containers/json?x=")).rejects.toThrow("isn't the name");
});
test.concurrent("fetching an image: a digest, or the reason why not", async () => {
  // A Docker that fetches nothing: no request leaves this computer.
  const path = join(folder, "pull.sock");
  const asked: string[] = [];
  const server = Bun.serve({
    unix: path,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/images/create")) {
        const name = url.searchParams.get("fromImage") ?? "";
        asked.push(name);
        return new Response(
          name.startsWith("missing")
            ? '{"status":"Pulling"}\n{"error":"pull access denied"}\n'
            : '{"status":"Done"}\n',
        );
      }
      if (url.pathname.includes("/images/empty"))
        return Response.json({ RepoDigests: [`empty@sha256:${"1".repeat(64)}`], Config: {} });
      if (url.pathname.includes("/images/"))
        return Response.json({
          RepoDigests: [IMAGE],
          Config: { User: "app", Volumes: { "/data": {} } },
        });
      if (url.pathname.endsWith("/containers/create"))
        return Response.json({ Id: (await request.text()).includes("empty@") ? "empty" : "full" });
      if (url.pathname.includes("/containers/empty/archive"))
        return Response.json({ message: "no such file" }, { status: 404 });
      return new Response();
    },
  });
  const there = makeImages({ ...settings, dockerSocket: path });
  expect(await there.fetch("some/image")).toEqual({ digest: IMAGE });
  await expect(there.fetch("missing:1")).rejects.toThrow("pull access denied");
  await expect(there.fetch("empty")).rejects.toThrow("no /bin/sh");
  expect(asked).toEqual(["some/image:latest", "missing:1", "empty:latest"]);
  server.stop(true);
});
test.concurrent("without its database the runner stops everything of its installation, and nothing else", async () => {
  const lost = settingsOf(Bun.randomUUIDv7());
  const [ours, neighbours] = [
    makeContainers(lost, IMAGE),
    makeContainers(settingsOf(Bun.randomUUIDv7()), IMAGE),
  ];
  const mine = await ours.create(specOf("trap '' TERM; while :; do sleep 0.1; done"), "none", []);
  const other = await neighbours.create(specOf("sleep 30"), "none", []);
  await Promise.all([ours.start(mine), neighbours.start(other)]);
  try {
    const locked = makeLockedRunner(ours, "The runner's database is missing.", 1);
    expect(await locked.launch(specOf("true"))).toEqual({
      admitted: false,
      why: "locked",
      again: false,
    });
    await until(async () => (await ours.look(mine)).state === "exited");
    expect(await locked.update_mode(true)).toEqual({ quiet: true });
    expect((await neighbours.look(other)).state).toBe("running");
    expect(await locked.list_installations()).toContainEqual({
      id: lost.installation,
      roles: ["execution"],
    });
  } finally {
    await Promise.all([ours.remove(mine), neighbours.remove(other)]);
  }
});
test.concurrent("the sweep removes strays and forgotten helpers of ours, but nothing in use and nothing of another part", async () => {
  const body = {
    Image: IMAGE,
    Cmd: ["true"],
    Labels: {
      "runvo-test": "R5",
      "runvo.installation": settings.installation,
      "runvo.role": "execution",
    },
    HostConfig: { NetworkMode: "none" },
  };
  const make = async (name: string) =>
    (
      await docker.ask<{ Id: string }>(
        "POST",
        `/containers/create?name=${name}-${Bun.randomUUIDv7()}`,
        body,
      )
    ).Id;
  const [stray, helper, reader] = await Promise.all([
    containers.create(specOf("true"), "none", []),
    make("runvo-helper"),
    make("runvo-reader"),
  ]);
  try {
    await withContainer(docker, body, async (used) => {
      for (const id of [stray, helper])
        await until(async () => (await containers.look(id)).state === "missing");
      for (const id of [used, reader]) expect((await containers.look(id)).state).toBe("created");
    });
  } finally {
    await containers.remove(reader);
  }
});
test.concurrent("a container of somebody else under our name stays, also in the clean-up", async () => {
  const { execution } = specOf("true");
  const make = async (name: string, labels: object) =>
    (
      await docker.ask<{ Id: string }>("POST", `/containers/create?name=${name}`, {
        Image: IMAGE,
        Cmd: ["true"],
        Labels: { "runvo-test": "R5", ...labels },
        HostConfig: { NetworkMode: "none" },
      })
    ).Id;
  const other = specOf("true").execution;
  const foreign = [
    await make(nameOf(execution), {}),
    await make(nameOf(other), {
      [LABEL.installation]: settings.installation,
      [LABEL.role]: "service",
      "runvo.execution": other,
    }),
  ];
  try {
    for (const one of [execution, other]) {
      await runner.stop(one, "stopped");
      await runner.cleanup(one, "saved", "nothing");
      await containers.remove(nameOf(one), one);
    }
    for (const id of foreign) expect((await containers.look(id)).state).toBe("created");
  } finally {
    for (const id of foreign) await docker.ask("DELETE", `/containers/${id}?force=1&v=1`);
  }
});
test.concurrent("only a Docker without live-restore and a running service of ours prove anything", async () => {
  const path = join(folder, "witness.sock");
  const now = { live: false, started: "2026-12-27T10:00:00Z", running: true, services: ["proxy"] };
  const server = Bun.serve({
    unix: path,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/info")) return Response.json({ LiveRestoreEnabled: now.live });
      if (pathname.endsWith("/containers/json"))
        return Response.json(now.services.map((id) => ({ Id: id, Names: [`/${id}`], Labels: {} })));
      if (pathname.endsWith("/none/json"))
        return Response.json({ message: "no such container" }, { status: 404 });
      return Response.json({
        Id: pathname.split("/")[3] ?? "proxy",
        State: { Running: now.running, StartedAt: now.started },
        Config: { Labels: {} },
      });
    },
  });
  const witness = () =>
    makeContainers({ ...settings, dockerSocket: path, proxyContainer: "proxy" }).witness();

  const proxy = (proxyContainer = "proxy") =>
    makeContainers({ ...settings, dockerSocket: path, proxyContainer }).proxy();
  const first = await witness();
  expect(first).toContain(now.started);
  now.services = [];
  expect(await witness()).toBeUndefined();
  now.services = ["proxy"];
  now.live = true;
  expect(await witness()).toBeUndefined();
  // With live-restore on, the proxy process is still identified for restoring rules.
  expect(await proxy()).toContain(now.started);
  now.live = false;
  now.started = "0001-01-01T00:00:00Z";
  expect(await witness()).toBeUndefined();
  now.started = "2026-12-27T10:00:01Z";
  expect(await witness()).not.toBe(first);
  now.running = false;
  expect(await witness()).toBeUndefined();
  server.stop(true);
});
