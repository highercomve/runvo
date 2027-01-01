import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  statfs,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, onPoint } from "@runvo/core";
import { launchSpec } from "@runvo/protocol";
import { makeDisk } from "../disk";
import type { RunnerSettings, StartHelper } from "../interfaces";
import { makeContainers, nameOf } from "../start/containers";
import { Refused } from "../start/docker";
import { makeGate } from "../start/gate";
import { createJournal, makeJournal } from "../start/journal";
import { makeRunner } from "../start/runner";
import { helperCommand } from "./helper";
import { makeStepFiles } from "./index";
import * as tree from "./tree";

const executionId = () => id<"execution">().parse(Bun.randomUUIDv7());
const fileId = () => id<"file">().parse(Bun.randomUUIDv7());
let root: string;
let settings: RunnerSettings;
const hash = "a".repeat(64);
const testLabel = "layers-implementation";
const testImage = "runvo-helper-test";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "runvo-r6-"));
  settings = {
    installation: `layers-${Bun.randomUUIDv7()}`,
    dockerSocket: "",
    database: "",
    filesFolder: root,
    filesVolume: `runvo-r6-${Bun.randomUUIDv7()}`,
    proxySocket: "",
    proxyContainer: "",
    labels: { "runvo-test": testLabel },
    graceSeconds: 1,
  };
});
afterEach(async () => {
  onPoint(() => {});
  await rm(root, { recursive: true, force: true });
});

function launch(execution = executionId()) {
  return launchSpec.parse({
    execution,
    owner: "step",
    epoch: 0,
    startKey: "start",
    generation: 1,
    kind: "script",
    image: `test@sha256:${"0".repeat(64)}`,
    env: {},
    tools: [],
    hosts: [],
    secrets: [],
    files: { from: "empty", siblings: {} },
    limits: { seconds: 10, cpu: 1, memoryMb: 128, diskMb: 1, logMb: 1 },
  });
}

test("a reuse wildcard refuses symlinks even when an ordinary file matches", async () => {
  await writeFile(join(root, "bun.lock"), "locked");
  for (const target of ["bun.lock", "missing"]) {
    const link = join(root, "other.lock");
    await symlink(target, link);
    const command = helperCommand("reuse", 1000, ["*.lock"]);
    const run = Bun.spawnSync(
      command.map((arg, index) => (index === 2 ? arg.replaceAll("/source", root) : arg)),
    );
    expect(run.exitCode).toBe(1);
    expect(run.stdout.toString().trim()).toBe('"other.lock"');
    await unlink(link);
  }
});

async function prepareNext(
  files: ReturnType<typeof makeStepFiles>,
  from: ReturnType<typeof fileId>,
) {
  const spec = launch();
  spec.files.from = from;
  expect((await files.prepare(spec, [])).ok).toBe(true);
  return spec;
}

test("a failed hash leaves the copy in place and interrupted moves can be retried in both directions", async () => {
  const spec = launch();
  const { execution } = spec;
  const generation = fileId();
  const attempt = join(root, "attempts", execution, "copy", "workspace", "data");
  const published = join(root, "generations", generation, "workspace", "data");
  let failHash = true;
  const helper: StartHelper = async () =>
    failHash ? { code: 1, output: '"data"' } : { code: 0, output: `${hash}\nRUNVO_FILES_DONE` };
  const files = makeStepFiles(settings, helper);
  expect((await files.prepare(spec, [])).ok).toBe(true);
  await writeFile(attempt, "saved");
  await files.sync(execution);
  expect(await files.publish(execution, generation)).toMatchObject({ ok: false });
  expect(await readFile(attempt, "utf8")).toBe("saved");
  await expect(access(published)).rejects.toMatchObject({ code: "ENOENT" });

  failHash = false;
  const crash = () =>
    onPoint((point) => {
      if (point === "runner.renamed") throw new Error("interrupted");
    });
  crash();
  await expect(files.publish(execution, generation)).rejects.toThrow("interrupted");
  await expect(access(attempt)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(published, "utf8")).toBe("saved");

  failHash = true;
  const restarted = makeStepFiles(settings, helper);
  onPoint(() => {});
  expect(await restarted.publish(execution, generation)).toEqual({ ok: true, value: { hash } });
  crash();
  await expect(restarted.takeBack(generation, execution)).rejects.toThrow("interrupted");
  expect(await readFile(attempt, "utf8")).toBe("saved");
  await expect(access(published)).rejects.toMatchObject({ code: "ENOENT" });

  onPoint(() => {});
  expect(await makeStepFiles(settings, helper).takeBack(generation, execution)).toEqual({
    ok: true,
    value: null,
  });
});

test("publishing records the changed paths against the input, including after a runner restart", async () => {
  const helper: StartHelper = async ({ command, mounts }) => {
    const invoked = command.map((arg, index) =>
      index === 2
        ? mounts.reduce((code, mount) => code.replaceAll(mount.at, join(root, mount.subpath)), arg)
        : arg,
    );
    const result = Bun.spawnSync(invoked);
    return { code: result.exitCode ?? 1, output: result.stdout.toString() };
  };
  const files = makeStepFiles(settings, helper);
  const original = launch();
  expect((await files.prepare(original, [])).ok).toBe(true);
  const workspace = (spec: ReturnType<typeof launch>) =>
    join(root, "attempts", spec.execution, "copy", "workspace");
  await writeFile(join(workspace(original), "date"), "before");
  await writeFile(join(workspace(original), "label"), "before");
  const input = fileId();
  await files.sync(original.execution);
  expect((await files.publish(original.execution, input)).ok).toBe(true);

  const signatures: string[] = [];
  for (const [name, text] of [
    ["date", "first"],
    ["date", "second"],
    ["label", "second"],
  ] as const) {
    const fix = launch();
    fix.files = { from: input, siblings: {}, trackChanges: true };
    expect((await files.prepare(fix, [])).ok).toBe(true);
    await writeFile(join(workspace(fix), name), text);
    await files.sync(fix.execution);
    const output = fileId();
    onPoint((point) => {
      if (point === "runner.renamed") throw new Error("interrupted");
    });
    await expect(files.publish(fix.execution, output)).rejects.toThrow("interrupted");
    onPoint(() => {});
    const result = await makeStepFiles(settings, helper).publish(fix.execution, output);
    if (!result.ok || !result.value.changedPaths) throw new Error("No changed paths");
    signatures.push(result.value.changedPaths);
  }
  expect(signatures[0]).toBe(signatures[1]);
  expect(signatures[1]).not.toBe(signatures[2]);
});

test("private cleanup leaves the attempt, and full cleanup unlinks a hostile link", async () => {
  const spec = launch();
  const { execution } = spec;
  const files = makeStepFiles(settings, async () => {
    throw new Error("unexpected helper");
  });
  expect((await files.prepare(spec, ["/workspace/subdir"])).ok).toBe(false);
  const folders = await files.prepare(spec, ["/cache"]);
  if (!folders.ok) throw new Error(folders.problems[0]?.text);
  expect(folders.value.mounts.map((mount) => mount.at)).toEqual([
    "/runvo",
    "/workspace",
    "/tmp",
    "/home/agent",
    "/cache",
  ]);
  const outside = join(root, "outside");
  await writeFile(outside, "keep");
  const base = join(root, "attempts", execution);
  await symlink(outside, join(base, "copy", "workspace", "link"));
  await files.remove({ execution, privateOnly: true });
  await expect(access(join(base, "private"))).rejects.toMatchObject({ code: "ENOENT" });
  await access(join(base, "copy"));
  await files.remove({ execution, privateOnly: false });
  expect(await readFile(outside, "utf8")).toBe("keep");
  await expect(access(base)).rejects.toMatchObject({ code: "ENOENT" });
});

function volumeServer(failVolume?: (name: string) => Response | undefined) {
  const volumes = new Map<string, object>();
  const inUse = new Set<string>();
  const socket = join(root, "docker.sock");
  const server = Bun.serve({
    unix: socket,
    async fetch(request) {
      const name = new URL(request.url).pathname.split("/").at(-1) ?? "";
      if (request.method === "GET" && name === "volumes")
        return Response.json({ Volumes: [...volumes.values()] });
      if (request.method === "POST" && name === "create") {
        const body = await request.json();
        const failure = failVolume?.(body.Name);
        if (failure) return failure;
        const volume = { ...body, Options: body.DriverOpts };
        volumes.set(body.Name, volume);
        return Response.json(volume);
      }
      if (name === settings.filesVolume)
        return Response.json({ Driver: "local", Mountpoint: root, Options: null });
      if (request.method === "DELETE" && inUse.has(name))
        return new Response(null, { status: 409 });
      if (request.method === "DELETE" && volumes.delete(name))
        return new Response(null, { status: 204 });
      const volume = volumes.get(name);
      return volume ? Response.json(volume) : new Response(null, { status: 404 });
    },
  });
  return { server, volumes, inUse, configured: { ...settings, dockerSocket: socket } };
}

test("volatile scratch is deleted while an exited container still references its volumes", async () => {
  const { server, volumes, inUse, configured } = volumeServer();
  try {
    const spec = launch();
    let probes = 0;
    const files = makeStepFiles(configured, async ({ command, mounts }) => {
      probes++;
      expect(command[3]).toBe("probe");
      expect(volumes.get(mounts[0]?.volume ?? "")).toMatchObject({
        Options: { o: expect.stringMatching(/work-probe,.*volatile$/) },
      });
      return { code: 0, output: "RUNVO_FILES_DONE" };
    });
    const prepared = await files.prepare(spec, ["/cache"]);
    if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
    const tmp = prepared.value.mounts.find(({ at }) => at === "/tmp");
    const home = prepared.value.mounts.find(({ at }) => at === "/home/agent");
    if (!tmp || !home) throw new Error("Scratch mounts are missing.");
    expect(prepared.value.mounts).toContainEqual(
      expect.objectContaining({ at: "/cache", volume: settings.filesVolume }),
    );
    for (const [index, mount] of [tmp, home].entries()) {
      expect(mount.subpath).toBe("");
      expect(volumes.get(mount.volume)).toMatchObject({
        Options: { o: expect.stringContaining(`/private/${index},workdir=`) },
      });
    }
    expect(volumes.size).toBe(2);
    const base = join(root, "attempts", spec.execution);
    await writeFile(join(base, "private", "0", "old"), "scratch");
    inUse.add(tmp.volume);
    await files.remove({ execution: spec.execution, privateOnly: true });
    await expect(access(join(base, "private"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(volumes.has(tmp.volume)).toBe(true);
    expect(
      (
        await makeStepFiles(configured, async () => {
          throw new Error("Unexpected remount");
        }).prepare(spec, [])
      ).ok,
    ).toBe(false);
    inUse.clear();
    await files.remove({ execution: spec.execution, privateOnly: true });
    expect(volumes.size).toBe(0);
    await expect(access(join(base, "private"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(base, "private-work"))).rejects.toMatchObject({ code: "ENOENT" });
    await access(join(base, "copy"));

    const next = launch();
    expect((await files.prepare(next, [])).ok).toBe(true);
    expect(probes).toBe(1);
    await rm(join(root, "attempts", next.execution, "private-work"), { recursive: true });
    await files.remove({ execution: next.execution, privateOnly: true });
    expect(volumes.size).toBe(0);

    const orphan = launch();
    expect((await files.prepare(orphan, [])).ok).toBe(true);
    const recovered = makeStepFiles(configured, async () => {
      throw new Error("Unexpected remount");
    });
    await recovered.sweepPrivate?.((execution) => execution === orphan.execution);
    expect(volumes.size).toBe(0);
    await expect(access(join(root, "attempts", orphan.execution, "private"))).rejects.toMatchObject(
      { code: "ENOENT" },
    );
  } finally {
    server.stop(true);
  }
});

test.each([400, 500])(
  "a scratch volume that Docker refuses with %d becomes a plain folder",
  async (status) => {
    const { server, volumes, configured } = volumeServer((name) =>
      name.endsWith("-private-1") ? Response.json({ message: "refused" }, { status }) : undefined,
    );
    try {
      const spec = launch();
      const prepared = await makeStepFiles(configured, async () => ({
        code: 0,
        output: "RUNVO_FILES_DONE",
      })).prepare(spec, []);
      if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
      expect(prepared.value.mounts).toContainEqual({
        volume: settings.filesVolume,
        subpath: `attempts/${spec.execution}/private/1`,
        at: "/home/agent",
        readOnly: false,
      });
      expect(prepared.value.mounts.find(({ at }) => at === "/tmp")?.subpath).toBe("");
      expect(volumes.size).toBe(1);
    } finally {
      server.stop(true);
    }
  },
);

test("a failed scratch preparation rolls back the earlier volume and its folders", async () => {
  const { server, volumes, configured } = volumeServer((name) =>
    name.endsWith("-private-1") ? Response.json({ Name: "another" }) : undefined,
  );
  try {
    const spec = launch();
    const files = makeStepFiles(configured, async () => ({ code: 0, output: "RUNVO_FILES_DONE" }));
    await expect(files.prepare(spec, [])).rejects.toThrow("belongs to different files");
    expect(volumes.size).toBe(0);
    const base = join(root, "attempts", spec.execution);
    for (const folder of ["private", "private-work"])
      await expect(access(join(base, folder))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await files.prepare(spec, [])).ok).toBe(false);
  } finally {
    server.stop(true);
  }
});

test("a stalled scratch probe leaves unrelated file cleanup free", async () => {
  const { server, configured } = volumeServer();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const files = makeStepFiles(configured, async () => {
    started.resolve();
    await finish.promise;
    return { code: 0, output: "RUNVO_FILES_DONE" };
  });
  const preparing = files.prepare(launch(), []);
  try {
    await started.promise;
    const input = await publishedInput();
    await files.remove({ files: [input] });
    expect(await files.hasWorkspace(input)).toBe(false);
  } finally {
    finish.resolve();
    await preparing;
    server.stop(true);
  }
});

async function publishedInput() {
  const file = fileId();
  const workspace = join(root, "generations", file, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "data"), "published");
  return file;
}

test("reuse publication keeps one upper without keeping the installer's input", async () => {
  const { server, configured } = volumeServer();
  const files = makeStepFiles(configured, async ({ command }) => {
    const result =
      command[3] === "scan"
        ? "9 2"
        : command[3] === "delta"
          ? "1 1"
          : command[3] === "probe"
            ? ""
            : hash;
    return { code: 0, output: `${result}\nRUNVO_FILES_DONE` };
  });
  try {
    const project = id<"project">().parse(Bun.randomUUIDv7());
    const install = async (name: string) => {
      const input = await publishedInput();
      const spec = launch();
      spec.files.from = input;
      spec.reuse = {
        project,
        trusted: true,
        definition: "install",
        candidates: {},
        files: ["data"],
      };
      expect(await files.prepare(spec, [])).toMatchObject({
        ok: true,
        value: {
          mounts: expect.arrayContaining([
            expect.objectContaining({ at: "/runvo", readOnly: true }),
          ]),
        },
      });
      const base = join(root, "attempts", spec.execution);
      await writeFile(join(base, "results", "output"), "");
      expect(await files.collect(spec.execution)).toMatchObject({
        ok: false,
        problems: [{ text: "A step with reuse cannot write output or artifacts." }],
      });
      await unlink(join(base, "results", "output"));
      await writeFile(join(base, "copy", "upper", "package"), name);
      await files.sync(spec.execution);
      return { input, spec, file: fileId() };
    };
    const first = await install("first");
    const second = await install("second");
    const saved = await files.publish(first.spec.execution, first.file, {});
    if (!saved.ok || !saved.value.reuse || !("key" in saved.value.reuse))
      throw new Error("The first install did not save a layer.");
    const source = id<"file">().parse(first.spec.execution);
    const candidates = { [saved.value.reuse.key]: source };
    const losing = await files.publish(second.spec.execution, second.file, candidates);
    expect(losing).toMatchObject({ ok: true, value: { reuse: { from: source, installed: true } } });
    expect(await files.publish(second.spec.execution, second.file, candidates)).toEqual(losing);
    await expect(access(join(root, "generations", second.file, "upper"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const upper = join(root, "generations", source, "upper", "package");
    await files.remove({ files: [first.input, first.file, source] });
    expect(await files.hasWorkspace(first.input)).toBe(false);
    expect(await readFile(upper, "utf8")).toBe("first");
    await files.remove({ files: [second.file] });
    await expect(access(upper)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    server.stop(true);
  }
});

test("reuse in a first step names the file that is missing", async () => {
  const { server, configured } = volumeServer();
  try {
    const spec = launch();
    spec.reuse = {
      project: id<"project">().parse(Bun.randomUUIDv7()),
      definition: "install",
      files: ["bun.lock"],
      trusted: true,
      candidates: {},
    };
    expect(
      await makeStepFiles(configured, async () => {
        throw new Error("Unexpected helper");
      }).prepare(spec, []),
    ).toMatchObject({
      ok: false,
      problems: [{ text: 'Reuse file or pattern "bun.lock" did not match a file.' }],
    });
  } finally {
    server.stop(true);
  }
});

test("a slow reuse hash pins its input and lets unrelated work prepare", async () => {
  const { server, configured } = volumeServer();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const files = makeStepFiles(configured, async ({ command }) => {
    if (command[3] === "probe") return { code: 0, output: "RUNVO_FILES_DONE" };
    if (command[3] === "reuse") {
      started.resolve();
      await finish.promise;
      return { code: 7, output: '"bun.lock"' };
    }
    throw new Error("Unexpected helper");
  });
  try {
    const spec = launch();
    const input = await publishedInput();
    spec.files.from = input;
    spec.reuse = {
      project: id<"project">().parse(Bun.randomUUIDv7()),
      definition: "install",
      files: ["bun.lock"],
      trusted: true,
      candidates: {},
    };
    const preparing = files.prepare(spec, []);
    await started.promise;
    expect((await files.prepare(launch(), [])).ok).toBe(true);
    await files.remove({ files: [input] });
    expect(await files.hasWorkspace(input)).toBe(true);
    finish.resolve();
    expect(await preparing).toMatchObject({ ok: false, problems: [{ code: "not_found" }] });
    expect(await files.hasWorkspace(input)).toBe(false);
  } finally {
    finish.resolve();
    server.stop(true);
  }
}, 2000);

test("an explicit read-only workspace mounts the published input without copying its files", async () => {
  const spec = launch();
  const input = await publishedInput();
  spec.files = { from: input, siblings: {}, readOnly: true };
  const files = makeStepFiles(settings, async ({ command }) => {
    expect(command[3]).toBe("scan");
    return { code: 0, output: "9 2\nRUNVO_FILES_DONE" };
  });
  expect(await files.prepare(spec, [])).toMatchObject({
    ok: true,
    value: {
      mounts: expect.arrayContaining([
        {
          volume: settings.filesVolume,
          subpath: `generations/${input}/workspace`,
          at: "/workspace",
          readOnly: true,
        },
      ]),
    },
  });
  await expect(
    access(join(root, "attempts", spec.execution, "copy", "workspace", "data")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test.each(["limit", "mount"] as const)(
  "a %s failure while checking an overlay discards the provisional volume",
  async (failure) => {
    const { server, volumes, configured } = volumeServer();
    try {
      const spec = launch();
      spec.files.from = await publishedInput();
      const files = makeStepFiles(configured, async ({ command }) => {
        if (command[3] === "scan")
          return { code: 0, output: `${failure === "limit" ? 1_000_001 : 9} 2\nRUNVO_FILES_DONE` };
        if (command[3] === "probe") throw new Refused(500, "mount failed");
        expect(command[3]).toBe("copy");
        return { code: 0, output: "RUNVO_FILES_DONE" };
      });
      const prepared = await files.prepare(spec, []);
      if (failure === "mount") {
        expect(prepared).toMatchObject({
          ok: true,
          value: {
            mounts: expect.arrayContaining(
              ["/workspace", "/tmp", "/home/agent"].map((at) =>
                expect.objectContaining({ at, volume: settings.filesVolume }),
              ),
            ),
          },
        });
      } else {
        expect(prepared).toMatchObject({
          ok: false,
          problems: [{ text: expect.stringContaining("1000000 bytes") }],
        });
      }
      expect(volumes.size).toBe(0);
      await expect(access(join(root, "attempts", spec.execution, "overlay"))).rejects.toMatchObject(
        { code: "ENOENT" },
      );
    } finally {
      server.stop(true);
    }
  },
);

async function docker(...args: string[]) {
  const command = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, error, code] = await Promise.all([
    new Response(command.stdout).text(),
    new Response(command.stderr).text(),
    command.exited,
  ]);
  return { code, output, error };
}

async function withDocker(
  work: (helper: StartHelper) => Promise<void>,
  fixtureMounts: string[] = [],
  fullDestination = false,
  device = root,
) {
  const { filesVolume } = settings;
  const created = await docker(
    "volume",
    "create",
    "--label",
    `runvo-test=${testLabel}`,
    "--driver",
    "local",
    "--opt",
    "type=none",
    "--opt",
    "o=bind",
    "--opt",
    `device=${device}`,
    filesVolume,
  );
  if (created.code) throw new Error(created.error);
  const helper: StartHelper = async ({ command, mounts, seconds }) => {
    expect(seconds).toBe(1_800);
    const container = `runvo-r6-${Bun.randomUUIDv7()}`;
    const flags = mounts
      .filter(({ at }) => !fullDestination || at !== "/destination")
      .flatMap(({ volume, subpath, at, readOnly }) => [
        "--mount",
        `type=volume,src=${volume},dst=${at},volume-nocopy${subpath ? `,volume-subpath=${subpath}` : ""}${readOnly ? ",readonly" : ""}`,
      ]);
    const running = Bun.spawn(
      [
        "docker",
        "run",
        "--rm",
        "--name",
        container,
        "--pull",
        "never",
        "--label",
        `runvo-test=${testLabel}`,
        "--network",
        "none",
        "--user",
        "1000:1000",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
        ...flags,
        ...fixtureMounts,
        ...(fullDestination
          ? ["--mount", "type=tmpfs,dst=/destination,tmpfs-size=65536,tmpfs-mode=0777"]
          : []),
        "--entrypoint",
        command[0] ?? "bun",
        testImage,
        ...command.slice(1),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const stop = setTimeout(() => running.kill(), Math.min(seconds, 30) * 1_000);
    try {
      const [output, error, code] = await Promise.all([
        new Response(running.stdout).text(),
        new Response(running.stderr).text(),
        running.exited,
      ]);
      if (code && !output && error.trim()) throw new Error(error);
      return { code, output };
    } finally {
      clearTimeout(stop);
      const label = await docker(
        "inspect",
        "--format",
        '{{index .Config.Labels "runvo-test"}}',
        container,
      );
      if (label.code === 0 && label.output.trim() === testLabel) {
        const removed = await docker("rm", "-f", container);
        expect(removed).toMatchObject({ code: 0 });
      }
    }
  };
  try {
    await work(helper);
  } finally {
    const names = await docker(
      "volume",
      "ls",
      "-q",
      "--filter",
      `label=runvo-test=${testLabel}`,
      "--filter",
      `label=runvo.installation=${settings.installation}`,
    );
    for (const name of names.output.trim().split("\n").filter(Boolean)) {
      expect(await docker("volume", "rm", name)).toMatchObject({ code: 0 });
    }
    const removed = await docker("volume", "rm", filesVolume);
    expect(removed).toMatchObject({ code: 0 });
    const wiped = await docker(
      "run",
      "--rm",
      "--pull=never",
      "--network",
      "none",
      "--label",
      `runvo-test=${testLabel}`,
      "--user",
      "0:0",
      "--mount",
      `type=bind,src=${root},dst=/test-files`,
      testImage,
      "sh",
      "-ec",
      "rm -rf /test-files/attempts /test-files/generations",
    );
    expect(wiped).toMatchObject({ code: 0 });
  }
}

const dockerTest = process.env.RUNVO_DOCKER === "1" ? test : test.skip;

function scratchSettings(filesFolder = root) {
  return { ...settings, filesFolder, dockerSocket: "/var/run/docker.sock" };
}

async function prepareScratch(
  files: ReturnType<typeof makeStepFiles>,
  spec: ReturnType<typeof launch>,
) {
  const prepared = await files.prepare(spec, []);
  if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
  const tmp = prepared.value.mounts.find(({ at }) => at === "/tmp");
  expect(tmp).toMatchObject({ subpath: "" });
  return prepared.value.mounts;
}

// The kernel counts the writes of this container only. A temporary folder in memory has nothing to
// count.
const tmpfs = 0x01021994;
((await statfs(tmpdir())).type === tmpfs ? test.skip : dockerTest)(
  "sqlite_500_commits_in_tmp_write_under_5_mb: the same commits in the workspace write more",
  async () => {
    await withDocker(async () => {
      const configured = scratchSettings();
      const { helper } = makeContainers(configured, testImage);
      const files = makeStepFiles(configured, helper);
      const spec = launch();
      const mounts = await prepareScratch(files, spec);
      const result = await helper({
        mounts,
        seconds: 60,
        command: [
          "bun",
          "-e",
          `import { Database } from "bun:sqlite";
          import { readFileSync } from "node:fs";
          const written = () => [...readFileSync("/sys/fs/cgroup/io.stat", "utf8").matchAll(/wbytes=(\\d+)/g)].reduce((sum, [, bytes]) => sum + Number(bytes), 0);
          function commit(folder) {
            const before = written();
            const db = new Database(folder + "/commits.db");
            db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE writes (id INTEGER, data BLOB); INSERT INTO writes VALUES (0, zeroblob(8192))");
            const update = db.prepare("UPDATE writes SET id=?, data=?");
            const data = Buffer.alloc(8192);
            for (let i = 1; i <= 500; i++) update.run(i, data.fill(i));
            if (db.query("SELECT id FROM writes").get().id !== 500) throw new Error("Missing commits");
            db.close();
            return written() - before;
          }
          console.log(commit("/tmp"), commit("/workspace"));`,
        ],
      });
      expect(result).toMatchObject({ code: 0 });
      const [scratch = Number.NaN, workspace = 0] = result.output.trim().split(" ").map(Number);
      expect(workspace).toBeGreaterThan(5_000_000);
      expect(scratch).toBeLessThan(5_000_000);
    });
  },
  90_000,
);

dockerTest(
  "next_step_has_clean_tmp_after_container_kill",
  async () => {
    await withDocker(async () => {
      const configured = scratchSettings();
      const containers = makeContainers(configured, testImage);
      const files = makeStepFiles(configured, containers.helper);
      const first = { ...launch(), image: testImage, script: "touch /tmp/old; exec sleep 30" };
      const next = {
        ...launch(),
        image: testImage,
        script:
          'test -z "$(ls -A /tmp)" && for at in /tmp /home/agent; do grep -q " $at .* overlay .*volatile" /proc/self/mountinfo || exit 1; done',
      };
      const privatePath = join(root, "attempts", first.execution, "private");
      try {
        const mounts = await prepareScratch(files, first);
        const oldVolume = mounts.find(({ at }) => at === "/tmp")?.volume ?? "";
        const container = await containers.create(first, "none", mounts);
        await containers.start(container);
        for (let i = 0; i < 100 && !(await Bun.file(join(privatePath, "0", "old")).exists()); i++)
          await Bun.sleep(50);
        await access(join(privatePath, "0", "old"));
        expect(await containers.signal(container, "kill")).toBe(true);
        expect(await docker("wait", container)).toMatchObject({ code: 0, output: "137\n" });

        await containers.remove(container, first.execution);
        const recovered = makeStepFiles(configured, async (helper) => {
          expect(helper.mounts.some(({ volume }) => volume === oldVolume)).toBe(false);
          return containers.helper(helper);
        });
        // The old execution has no journal row in this recovered runner.
        await recovered.sweepPrivate?.((execution) => execution === first.execution);
        expect((await recovered.prepare(first, [])).ok).toBe(false);
        const fresh = await prepareScratch(recovered, next);
        expect(fresh.find(({ at }) => at === "/tmp")?.volume).not.toBe(oldVolume);
        const second = await containers.create(next, "none", fresh);
        await containers.start(second);
        expect(await docker("wait", second)).toMatchObject({ code: 0, output: "0\n" });

        expect((await docker("volume", "inspect", oldVolume)).code).not.toBe(0);
        await expect(access(privatePath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        for (const spec of [first, next])
          await containers.remove(nameOf(spec.execution), spec.execution);
      }
    });
  },
  60_000,
);

dockerTest(
  "disk_limit_stops_step_filling_tmp",
  async () => {
    await withDocker(async () => {
      const configured = { ...scratchSettings(), database: join(root, "runner.db") };
      const containers = makeContainers(configured, testImage);
      const files = makeStepFiles(configured, containers.helper);
      createJournal(configured.database, configured.installation, 1);
      const journal = makeJournal(configured, 1);
      const gate = makeGate({ journal });
      await gate.atBoot();
      const disk = makeDisk(configured, { ballastMb: 0, ballastFiles: 0 });
      const runner = makeRunner({
        journal,
        gate,
        containers,
        files,
        disk: { ...disk, level: async () => undefined, watch: () => () => {} },
        images: {
          look: async () => ({ user: "1000", volumes: [] }),
          fetch: async () => ({ digest: testImage }),
          allow: () => {},
          allowed: () => true,
        },
        networks: {
          make: async () => ({ name: "none" }),
          remove: async () => {},
          restore: async () => {},
        },
      });
      const spec = launch();
      spec.image = testImage;
      spec.limits.seconds = 60;
      spec.script = "dd if=/dev/zero of=/tmp/fill bs=1000000 count=4; exec sleep 60";
      try {
        expect(await runner.launch(spec)).toMatchObject({ admitted: true });
        const until = Date.now() + 45_000;
        while ((await runner.inspect(spec.execution))?.state !== "over" && Date.now() < until)
          await Bun.sleep(100);
        expect(await runner.inspect(spec.execution)).toMatchObject({
          state: "over",
          ending: { success: false, reason: "disk" },
        });
        const found = await docker(
          "inspect",
          "--format",
          '{{range .Mounts}}{{if eq .Destination "/tmp"}}{{.Name}}{{end}}{{end}}',
          nameOf(spec.execution),
        );
        expect(found).toMatchObject({
          code: 0,
          output: expect.stringContaining(`${spec.execution}-private-0`),
        });
        await runner.cleanup(spec.execution, "dropped", "nothing");
      } finally {
        await containers.remove(nameOf(spec.execution), spec.execution);
      }
    });
  },
  60_000,
);

dockerTest(
  "Docker layers preserve edits through siblings, interrupted publication, take back and Resume",
  async () => {
    await withDocker(async () => {
      const configured = { ...settings, dockerSocket: "/var/run/docker.sock" };
      const { helper } = makeContainers(configured, testImage);
      let files = makeStepFiles(configured, helper);
      const checkout = launch();
      const input = fileId();
      const workspace = join(root, "attempts", checkout.execution, "copy", "workspace");
      expect((await files.prepare(checkout, [])).ok).toBe(true);
      await mkdir(join(workspace, "directory"));
      await mkdir(join(workspace, "opaque"));
      await writeFile(join(workspace, "directory", "entry"), "moved");
      await writeFile(join(workspace, "opaque", "hidden"), "old");
      await writeFile(join(workspace, "data"), "old");
      await link(join(workspace, "data"), join(workspace, "alias"));
      await writeFile(join(workspace, "file-to-dir"), "old");
      await writeFile(join(workspace, "pipe"), "old");
      expect((await files.publish(checkout.execution, input)).ok).toBe(true);
      await unlink(join(root, "generations", input, "usage"));
      await link(
        join(root, "generations", input, "workspace", "data"),
        join(root, "external-link"),
      );

      const run = async (spec: ReturnType<typeof launch>, command: string) => {
        const prepared = await files.prepare(spec, []);
        if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
        expect(prepared.value.mounts.find(({ at }) => at === "/workspace")?.volume).not.toBe(
          settings.filesVolume,
        );
        const answer = await helper({
          mounts: prepared.value.mounts,
          command: ["/bin/sh", "-ec", command],
          seconds: 20,
        });
        expect(answer).toMatchObject({ code: 0 });
        await files.sync(spec.execution);
      };

      const first = launch();
      first.files = { from: input, siblings: { original: input } };
      await run(
        first,
        [
          'test "$(cat /siblings/original/data)" = old',
          "if touch /siblings/original/extra; then exit 1; fi",
          "cd /workspace",
          "printf new > data",
          'test "$(cat alias)" = old',
          "rm alias",
          "rm -rf opaque; mkdir opaque; printf kept > opaque/visible",
          "mv directory renamed",
          "rm file-to-dir; mkdir file-to-dir",
          "chmod 751 data; ln data new-link; ln -s data symlink",
          "printf odd > 'one,: two'",
          String.raw`printf raw > "$(printf '\377\376')"`,
          "rm pipe; mkfifo pipe",
        ].join("\n"),
      );
      const result = fileId();
      const upper = join(root, "attempts", first.execution, "copy", "upper");
      const original = await stat(join(upper, "data"));
      let beforeRename = true;
      files = makeStepFiles(configured, async (request) => {
        if (request.command[3] === "delta" && beforeRename)
          throw new Error("interrupted before rename");
        return helper(request);
      });
      await expect(files.publish(first.execution, result)).rejects.toThrow(
        "interrupted before rename",
      );
      beforeRename = false;
      onPoint((point) => {
        if (point === "runner.renamed") throw new Error("interrupted after rename");
      });
      await expect(files.publish(first.execution, result)).rejects.toThrow(
        "interrupted after rename",
      );
      onPoint(() => {});
      files = makeStepFiles(configured, helper);
      expect((await files.publish(first.execution, result)).ok).toBe(true);
      expect((await stat(join(root, "generations", result, "upper", "data"))).ino).toBe(
        original.ino,
      );

      const second = launch();
      second.files = { from: result, siblings: { first: result } };
      await run(
        second,
        [
          "cd /workspace",
          'test "$(cat data)" = new; test "$(cat symlink)" = new; test "$(stat -c %a data)" = 751',
          'test "$(stat -c %i new-link)" = "$(stat -c %i data)"',
          "test ! -e alias; test ! -e directory; test ! -e pipe; test ! -e opaque/hidden",
          'test "$(cat renamed/entry)" = moved; test "$(cat opaque/visible)" = kept',
          'test "$(cat /siblings/first/opaque/visible)" = kept',
          "test -d file-to-dir; rm -r file-to-dir; printf again > file-to-dir",
          `test "$(cat 'one,: two')" = odd`,
          String.raw`test "$(cat "$(printf '\377\376')")" = raw`,
        ].join("\n"),
      );
      const secondResult = fileId();
      expect((await files.publish(second.execution, secondResult)).ok).toBe(true);
      expect((await files.takeBack(secondResult, second.execution)).ok).toBe(true);
      expect((await files.takeBack(secondResult, second.execution)).ok).toBe(true);

      const resumed = launch();
      resumed.files.goOnWith = second.execution;
      await run(
        resumed,
        'test "$(cat /workspace/file-to-dir)" = again; test ! -e /workspace/opaque/hidden',
      );
      const final = fileId();
      expect((await files.publish(resumed.execution, final)).ok).toBe(true);

      await files.remove({ files: [input, result] });
      expect(await files.hasWorkspace(input)).toBe(true);
      await files.remove({ execution: second.execution, privateOnly: false });
      expect(await files.hasWorkspace(result)).toBe(true);
      await files.remove({ execution: first.execution, privateOnly: false });
      await files.remove({ execution: resumed.execution, privateOnly: false });
      await makeStepFiles(configured, helper).remove({ files: [final] });
      expect(await files.hasWorkspace(result)).toBe(false);
      expect(await files.hasWorkspace(input)).toBe(false);
    });
  },
  60_000,
);

dockerTest(
  "a no-op and a one-file edit each add at most 1 MB to a 100 MB workspace",
  async () => {
    await withDocker(async () => {
      const configured = { ...settings, dockerSocket: "/var/run/docker.sock" };
      const { helper } = makeContainers(configured, testImage);
      const files = makeStepFiles(configured, helper);
      const checkout = launch();
      const data = join(root, "attempts", checkout.execution, "copy", "workspace", "large");
      const allocated = () =>
        Number(Bun.spawnSync(["du", "-sx", "-B1", root]).stdout.toString().split(/\s/)[0]);
      expect((await files.prepare(checkout, [])).ok).toBe(true);
      const written = Bun.spawnSync([
        "dd",
        "if=/dev/zero",
        `of=${data}`,
        "bs=1000000",
        "count=98",
        "status=none",
      ]);
      expect(written.exitCode).toBe(0);
      await truncate(data, 100_000_000);
      let input = fileId();
      expect((await files.publish(checkout.execution, input)).ok).toBe(true);
      let before = allocated();
      expect(before).toBeGreaterThanOrEqual(98_000_000);
      for (const [command, description] of [
        ["true", "no-op"],
        ["printf x > /workspace/small", "one-file edit"],
      ]) {
        const step = launch();
        step.limits.diskMb = 102;
        step.files.from = input;
        const prepared = await files.prepare(step, []);
        if (!prepared.ok || !command) throw new Error("Could not prepare overlay.");
        expect(prepared.value.mounts.find(({ at }) => at === "/workspace")?.volume).not.toBe(
          settings.filesVolume,
        );
        expect(
          await helper({
            mounts: prepared.value.mounts,
            command: ["sh", "-ec", command],
            seconds: 20,
          }),
        ).toMatchObject({ code: 0 });
        await files.sync(step.execution);
        input = fileId();
        expect((await files.publish(step.execution, input)).ok).toBe(true);
        const after = allocated();
        console.log(`${description} added ${after - before} bytes`);
        expect(after - before).toBeLessThanOrEqual(1_000_000);
        const entries = await readdir(join(root, "generations", input, "upper"));
        expect(entries).toEqual(command === "true" ? [] : ["small"]);
        before = after;
      }
    });
  },
  60_000,
);

dockerTest(
  "compacts more than twenty Docker layers by linking files and keeping deletions",
  async () => {
    await withDocker(async () => {
      const configured = { ...settings, dockerSocket: "/var/run/docker.sock" };
      const { helper } = makeContainers(configured, testImage);
      const files = makeStepFiles(configured, helper);
      const checkout = launch();
      const workspace = join(root, "attempts", checkout.execution, "copy", "workspace");
      expect((await files.prepare(checkout, [])).ok).toBe(true);
      await mkdir(join(workspace, "directory"));
      await writeFile(join(workspace, "directory", "gone"), "old");
      await writeFile(join(workspace, "removed"), "old");
      let input = fileId();
      expect((await files.publish(checkout.execution, input)).ok).toBe(true);
      let inode = 0;
      let compacted = false;
      for (let index = 0; index < 22; index++) {
        const step = launch();
        step.files.from = input;
        const prepared = await files.prepare(step, []);
        if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
        expect(prepared.value.mounts.find(({ at }) => at === "/workspace")?.volume).not.toBe(
          settings.filesVolume,
        );
        const command =
          index === 0
            ? "rm -rf /workspace/directory; mkdir /workspace/directory; rm /workspace/removed; printf keep > /workspace/linked"
            : 'test ! -e /workspace/directory/gone; test ! -e /workspace/removed; test "$(cat /workspace/linked)" = keep';
        expect(
          await helper({
            mounts: prepared.value.mounts,
            command: ["sh", "-ec", command],
            seconds: 20,
          }),
        ).toMatchObject({ code: 0 });
        await files.sync(step.execution);
        const previous = input;
        input = fileId();
        expect((await files.publish(step.execution, input)).ok).toBe(true);
        const folder = join(root, "generations", input);
        if (index === 0) inode = (await stat(join(folder, "upper", "linked"))).ino;
        const joined = await stat(join(folder, "squashed", "linked")).catch(() => undefined);
        if (joined) {
          expect(joined.ino).toBe(inode);
          compacted = true;
        }
        await files.remove({ execution: step.execution, privateOnly: false });
        await files.remove({ files: [previous] });
      }
      expect(compacted).toBe(true);
    });
  },
  120_000,
);

dockerTest(
  "Docker falls back to a private copy when the source path cannot be used in overlay options",
  async () => {
    const device = `${root},old-volume`;
    await symlink(root, device);
    try {
      await withDocker(
        async () => {
          const configured = { ...settings, dockerSocket: "/var/run/docker.sock" };
          const { helper } = makeContainers(configured, testImage);
          const files = makeStepFiles(configured, helper);
          const checkout = launch();
          const input = fileId();
          const preparedCheckout = await files.prepare(checkout, []);
          if (!preparedCheckout.ok) throw new Error(preparedCheckout.problems[0]?.text);
          expect(
            await helper({
              mounts: preparedCheckout.value.mounts,
              command: ["sh", "-ec", "printf 'old content' > /workspace/data"],
              seconds: 20,
            }),
          ).toMatchObject({ code: 0 });
          expect((await files.publish(checkout.execution, input)).ok).toBe(true);
          const step = launch();
          step.files.from = input;
          const prepared = await files.prepare(step, []);
          expect(prepared).toMatchObject({
            ok: true,
            value: {
              mounts: expect.arrayContaining([
                expect.objectContaining({ volume: settings.filesVolume, at: "/workspace" }),
              ]),
            },
          });
          const copied = join(root, "attempts", step.execution, "copy", "workspace", "data");
          expect(await readFile(copied, "utf8")).toBe("old content");
          const original = join(root, "generations", input, "workspace", "data");
          expect((await stat(copied)).ino).not.toBe((await stat(original)).ino);
          const output = fileId();
          expect((await files.publish(step.execution, output)).ok).toBe(true);
          expect((await stat(join(root, "generations", output, "workspace", "data"))).ino).toBe(
            (await stat(original)).ino,
          );
        },
        [],
        false,
        device,
      );
    } finally {
      await unlink(device);
    }
  },
  60_000,
);

dockerTest(
  "collector refuses links, named pipes, oversized files, and hard links",
  async () => {
    await withDocker(async (helper) => {
      const files = makeStepFiles(settings, helper);
      const spec = launch();
      expect((await files.prepare(spec, [])).ok).toBe(true);
      const results = join(root, "attempts", spec.execution, "results");
      const output = join(results, "output");
      const report = join(results, "artifacts", "report");
      const elsewhere = join(root, "outside");
      await writeFile(elsewhere, "outside the step");
      await symlink(elsewhere, output);
      expect(await files.collect(spec.execution)).toMatchObject({
        ok: false,
        problems: [{ text: 'Cannot use "output".' }],
      });
      await unlink(output);
      await link(elsewhere, report);
      expect(await files.collect(spec.execution)).toMatchObject({
        ok: false,
        problems: [{ text: 'Cannot use "report".' }],
      });
      await unlink(report);
      expect(Bun.spawnSync(["mkfifo", report]).exitCode).toBe(0);
      expect(await files.collect(spec.execution)).toMatchObject({
        ok: false,
        problems: [{ text: 'Cannot use "report".' }],
      });
      await unlink(report);
      const invalidName = Buffer.concat([
        Buffer.from(`${results}/artifacts/`),
        Buffer.from([0xff]),
      ]);
      await writeFile(invalidName, "invalid name");
      expect((await files.collect(spec.execution)).ok).toBe(false);
      await unlink(invalidName);
      await writeFile(output, "");
      await truncate(output, 1_000_001);
      expect(await files.collect(spec.execution)).toMatchObject({
        ok: false,
        problems: [{ text: "The output is larger than the limit of 1000000 bytes." }],
      });
    });
  },
  120_000,
);

dockerTest(
  "collector refuses a character device",
  async () => {
    await withDocker(
      async (helper) => {
        const files = makeStepFiles(settings, helper);
        const spec = launch();
        expect((await files.prepare(spec, [])).ok).toBe(true);
        await writeFile(join(root, "attempts", spec.execution, "results", "output"), "");
        expect(await files.collect(spec.execution)).toMatchObject({
          ok: false,
          problems: [{ text: 'Cannot use "output".' }],
        });
      },
      ["--mount", "type=bind,src=/dev/null,dst=/source/output,readonly"],
    );
  },
  60_000,
);

dockerTest.each(["hard link", "byte-valued name"])(
  "publishes and copies a workspace with a %s",
  async (kind) => {
    await withDocker(async (helper) => {
      const files = makeStepFiles(settings, helper);
      const spec = launch();
      expect((await files.prepare(spec, [])).ok).toBe(true);
      const source = join(root, "attempts", spec.execution, "copy", "workspace");
      const rawName = Buffer.from([0xff, 0xfe]);
      const rawPath = (folder: string) => Buffer.concat([Buffer.from(`${folder}/`), rawName]);
      const data = join(source, "data");
      await writeFile(data, "keep");
      if (kind === "hard link") await link(data, join(source, "linked"));
      else await writeFile(rawPath(source), "raw name");
      await files.sync(spec.execution);
      const generation = fileId();
      const published = await files.publish(spec.execution, generation);
      if (!published.ok) throw new Error(published.problems[0]?.text);
      const next = launch();
      next.files.from = generation;
      const prepared = await files.prepare(next, []);
      if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
      const destination = join(root, "attempts", next.execution, "copy", "workspace");
      if (kind === "hard link") {
        const copied = await stat(join(destination, "linked"));
        expect(copied.nlink).toBe(2);
        expect(copied.ino).toBe((await stat(join(destination, "data"))).ino);
        expect(copied.ino).not.toBe(
          (await stat(join(root, "generations", generation, "workspace", "data"))).ino,
        );
      } else {
        expect(await readFile(rawPath(destination), "utf8")).toBe("raw name");
      }
      const nextGeneration = fileId();
      expect(await files.publish(next.execution, nextGeneration)).toEqual(published);
      if (kind === "hard link") return;
      // Unchanged files take their room once, however many steps go by, and also after a Resume.
      const resumed = launch();
      resumed.files.goOnWith = (await prepareNext(files, nextGeneration)).execution;
      expect((await files.prepare(resumed, [])).ok).toBe(true);
      await writeFile(
        join(root, "attempts", resumed.execution, "copy", "workspace", "data"),
        "changed",
      );
      const last = fileId();
      expect((await files.publish(resumed.execution, last)).ok).toBe(true);
      const at = (file: string) => join(root, "generations", file, "workspace");
      const inode = async (path: string | Buffer) => (await stat(path)).ino;
      expect(await inode(rawPath(at(last)))).toBe(await inode(rawPath(at(nextGeneration))));
      await files.remove({ files: [nextGeneration] });
      expect(await readFile(rawPath(at(last)), "utf8")).toBe("raw name");
      expect(await readFile(join(at(generation), "data"), "utf8")).toBe("keep");
      expect(await readFile(join(at(last), "data"), "utf8")).toBe("changed");
    });
  },
  60_000,
);

dockerTest(
  "copies published and resumed files, keeps workspace links, and streams collected artifacts",
  async () => {
    await withDocker(async (helper) => {
      const files = makeStepFiles(settings, helper);
      const original = launch();
      const { execution } = original;
      expect((await files.prepare(original, [])).ok).toBe(true);
      const base = join(root, "attempts", execution);
      const workspace = join(base, "copy", "workspace");
      const results = join(base, "results");
      await writeFile(join(workspace, "data"), "original");
      await symlink("data", join(workspace, "link"));
      await writeFile(join(results, "output"), "result");
      await mkdir(join(results, "artifacts", "folder"));
      const data = Buffer.from("artifact".repeat(25_000));
      await writeFile(join(results, "artifacts", "folder", "report"), data);
      const collected = await files.collect(execution);
      if (!collected.ok) throw new Error(collected.problems[0]?.text);
      expect(collected.value).toMatchObject({
        output: "result",
        artifacts: [{ name: "folder/report", size: data.length }],
      });
      const [artifact] = collected.value.artifacts;
      if (!artifact) throw new Error("missing artifact");
      expect(await files.collect(execution)).toEqual(collected);

      const generation = fileId();
      const published = await files.publish(execution, generation);
      expect(published).toMatchObject({
        ok: true,
        value: { hash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
      expect(await files.publish(execution, generation)).toEqual(published);
      const next = launch();
      next.files = { from: generation, siblings: { prior: generation } };
      const prepared = await files.prepare(next, []);
      if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
      expect(prepared.value.mounts).toContainEqual(
        expect.objectContaining({ at: "/siblings/prior", readOnly: true }),
      );
      const nextWorkspace = join(root, "attempts", next.execution, "copy", "workspace");
      expect(await readFile(join(nextWorkspace, "data"), "utf8")).toBe("original");
      expect(await readlink(join(nextWorkspace, "link"))).toBe("data");
      await writeFile(join(nextWorkspace, "data"), "next");
      expect(
        await readFile(join(root, "generations", generation, "workspace", "data"), "utf8"),
      ).toBe("original");

      const resumed = launch();
      resumed.files.goOnWith = next.execution;
      expect((await files.prepare(resumed, [])).ok).toBe(true);
      expect(
        await readFile(
          join(root, "attempts", resumed.execution, "copy", "workspace", "data"),
          "utf8",
        ),
      ).toBe("next");
      await files.remove({ execution, privateOnly: false });
      const chunks: Buffer[] = [];
      for await (const chunk of files.artifact(artifact.id))
        chunks.push(Buffer.from(chunk, "base64"));
      expect(Buffer.concat(chunks)).toEqual(data);
      await files.remove({ files: [artifact.id, generation] });
      await expect(access(join(root, "artifacts", artifact.id))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
  120_000,
);

test("busy, cut-off and malformed helper replies leave collection retryable", async () => {
  const spec = launch();
  let call = 0;
  const files = makeStepFiles(settings, async ({ mounts }) => {
    call++;
    if (call === 1) throw Object.assign(new Error("staging busy"), { code: "EBUSY" });
    if (call === 2) return { code: 0, output: "" };
    const destination = mounts.find((mount) => mount.at === "/destination");
    if (!destination) throw new Error("missing destination");
    await writeFile(join(root, destination.subpath, "manifest"), call === 3 ? "[" : "[]");
    return { code: 0, output: "RUNVO_FILES_DONE" };
  });
  await files.prepare(spec, []);
  const collected = join(root, "attempts", spec.execution, "collected");
  for (let i = 0; i < 3; i++) {
    expect(await files.collect(spec.execution)).toMatchObject({
      ok: false,
      problems: [{ code: "unavailable" }],
    });
    await expect(access(collected)).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(await files.collect(spec.execution)).toEqual({
    ok: true,
    value: { artifacts: [], output: "" },
  });
});

dockerTest(
  "nested workspaces sync, publish and clean up",
  async () => {
    await withDocker(async (helper) => {
      const spec = launch();
      const files = makeStepFiles(settings, helper);
      await files.prepare(spec, []);
      const workspace = join(root, "attempts", spec.execution, "copy", "workspace");
      const make = Bun.spawnSync([
        "python3",
        "-c",
        `
import os, sys
os.chdir(sys.argv[1])
for name, levels in [("a" * 200, 30), ("b", 1500)]:
    work = os.open(".", os.O_RDONLY)
    for _ in range(levels):
        os.mkdir(name)
        os.chdir(name)
    with open("data", "w") as target:
        target.write("nested")
    os.fchdir(work)
    os.close(work)
`,
        workspace,
      ]);
      expect(make.exitCode).toBe(0);
      try {
        await files.sync(spec.execution);
        const generation = fileId();
        expect((await files.publish(spec.execution, generation)).ok).toBe(true);
        await files.remove({ files: [generation] });
      } finally {
        Bun.spawnSync(["rm", "-rf", "--", workspace]);
      }
    });
  },
  60_000,
);

dockerTest(
  "workspace copy reports its byte limit",
  async () => {
    await withDocker(async (helper) => {
      const spec = launch();
      const files = makeStepFiles(settings, helper);
      await files.prepare(spec, []);
      const data = join(root, "attempts", spec.execution, "copy", "workspace", "data");
      await writeFile(data, "");
      await truncate(data, 1_000_001);
      const resumed = launch();
      resumed.files.goOnWith = spec.execution;
      expect(await files.prepare(resumed, [])).toMatchObject({
        ok: false,
        problems: [{ text: "The files are larger than the limit of 1000000 bytes." }],
      });
    });
  },
  60_000,
);

test("publish syncs the tree before rename and both parent folders after", async () => {
  const spec = launch();
  const files = makeStepFiles(settings, async () => ({
    code: 0,
    output: `${hash}\nRUNVO_FILES_DONE`,
  }));
  await files.prepare(spec, []);
  const base = join(root, "attempts", spec.execution);
  const locked = join(base, "copy", "workspace", "locked");
  await mkdir(locked);
  await writeFile(join(locked, "data"), "safe");
  await chmod(locked, 0);
  await files.sync(spec.execution);
  expect((await stat(locked)).mode & 0o700).toBe(0o700);
  const events: string[] = [];
  const syncTree = tree.syncTree;
  const syncDirectory = tree.syncDirectory;
  const watchTree = spyOn(tree, "syncTree").mockImplementation(async (path) => {
    await syncTree(path);
    events.push(path.toString());
  });
  const watchDirectory = spyOn(tree, "syncDirectory").mockImplementation(async (path) => {
    await syncDirectory(path);
    events.push(path.toString());
  });
  onPoint((point) => {
    if (point === "runner.renamed") events.push("rename");
  });
  const published = fileId();
  try {
    expect((await files.publish(spec.execution, published)).ok).toBe(true);
    const rename = events.indexOf("rename");
    expect(events.slice(0, rename)).toContain(locked);
    expect(events.slice(rename - 1)).toEqual([
      join(base, "copy"),
      "rename",
      base,
      join(root, "generations"),
    ]);
    expect(
      await readFile(join(root, "generations", published, "workspace", "locked", "data"), "utf8"),
    ).toBe("safe");
  } finally {
    watchTree.mockRestore();
    watchDirectory.mockRestore();
  }
});

dockerTest(
  "copy onto a full 64 KiB destination reports that the disk is full",
  async () => {
    await withDocker(
      async (helper) => {
        const spec = launch();
        const files = makeStepFiles(settings, helper);
        await files.prepare(spec, []);
        await writeFile(
          join(root, "attempts", spec.execution, "copy", "workspace", "data"),
          Buffer.alloc(128 * 1024, 1),
        );
        const resumed = launch();
        resumed.files.goOnWith = spec.execution;
        expect(await files.prepare(resumed, [])).toMatchObject({
          ok: false,
          problems: [{ code: "unavailable", text: "The disk is full." }],
        });
      },
      [],
      true,
    );
  },
  60_000,
);

dockerTest(
  "copy leaves workspace sockets and pipes out, and collect allows missing artifacts",
  async () => {
    await withDocker(async (helper) => {
      const spec = launch();
      const files = makeStepFiles(settings, helper);
      await files.prepare(spec, []);
      const base = join(root, "attempts", spec.execution);
      const workspace = join(base, "copy", "workspace");
      const special = Bun.spawnSync([
        "python3",
        "-c",
        `
import os, socket, sys
os.chdir(sys.argv[1])
os.mkfifo("pipe")
s = socket.socket(socket.AF_UNIX)
s.bind("socket")
`,
        workspace,
      ]);
      expect(special.exitCode).toBe(0);
      const generation = fileId();
      const published = await files.publish(spec.execution, generation);
      expect(published.ok).toBe(true);
      const next = launch();
      next.files.from = generation;
      expect((await files.prepare(next, [])).ok).toBe(true);
      const copied = join(root, "attempts", next.execution, "copy", "workspace");
      await expect(access(join(copied, "socket"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(join(copied, "pipe"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await files.publish(next.execution, fileId())).toEqual(published);
      await rm(join(base, "results", "artifacts"), { recursive: true });
      expect(await files.collect(spec.execution)).toEqual({
        ok: true,
        value: { artifacts: [], output: "" },
      });
    });
  },
  60_000,
);

dockerTest(
  "artifact names count against the byte limit",
  async () => {
    await withDocker(async (helper) => {
      const spec = launch();
      const files = makeStepFiles(settings, helper);
      await files.prepare(spec, []);
      const path = join(root, "attempts", spec.execution, "results", "artifacts", "report");
      await writeFile(path, "");
      await truncate(path, 499_999_999);
      expect(await files.collect(spec.execution)).toMatchObject({
        ok: false,
        problems: [{ text: "The files are larger than the limit of 500000000 bytes." }],
      });
    });
  },
  60_000,
);

dockerTest(
  "explainer mounts the clean checkout read-only and never mounts failed-step files (row 68)",
  async () => {
    await withDocker(async (helper) => {
      const files = makeStepFiles(settings, helper);
      const checkout = launch();
      const clean = fileId();
      expect((await files.prepare(checkout, [])).ok).toBe(true);
      const workspace = (execution: string) =>
        join(root, "attempts", execution, "copy", "workspace");
      await writeFile(join(workspace(checkout.execution), "source.txt"), "commit source");
      expect((await files.publish(checkout.execution, clean)).ok).toBe(true);

      const failed = await prepareNext(files, clean);
      await writeFile(
        join(workspace(failed.execution), "step-output.txt"),
        "only on the failed step",
      );
      const explainer = launchSpec.parse({
        ...launch(),
        kind: "explainer",
        image: "agent",
        login: { id: Bun.randomUUIDv7(), folder: "test" },
        agent: { agent: "codex", permissions: "allow", explainer: true, callLimit: 50 },
        files: { from: clean, siblings: {} },
      });
      const prepared = await files.prepare(explainer, []);
      if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
      expect(prepared.value.mounts.find(({ at }) => at === "/workspace")).toMatchObject({
        subpath: `generations/${clean}/workspace`,
        readOnly: true,
      });
      const mounts = prepared.value.mounts.flatMap(({ volume, subpath, at, readOnly }) => [
        "--mount",
        `type=volume,src=${volume},dst=${at},volume-nocopy,volume-subpath=${subpath}${readOnly ? ",readonly" : ""}`,
      ]);
      expect(
        await docker(
          "run",
          "--rm",
          "--label",
          `runvo-test=${testLabel}`,
          "--network",
          "none",
          "--user",
          "1000:1000",
          "--read-only",
          ...mounts,
          "--entrypoint",
          "/bin/sh",
          testImage,
          "-ec",
          "test \"$(cat /workspace/source.txt)\" = 'commit source'; test ! -e /workspace/step-output.txt; if touch /workspace/other; then exit 8; fi; touch /tmp/scratch",
        ),
      ).toMatchObject({ code: 0 });
    });
  },
  30_000,
);

async function reuseLayers(
  work: (fixture: {
    checkout(lock?: string, name?: string, source?: string): Promise<ReturnType<typeof fileId>>;
    install(
      input: ReturnType<typeof fileId>,
      candidates?: Record<string, ReturnType<typeof fileId>>,
    ): ReturnType<typeof launch> & { reuse: NonNullable<ReturnType<typeof launch>["reuse"]> };
    run(spec: ReturnType<typeof launch>, command: string): Promise<void>;
    save(
      spec: ReturnType<typeof launch>,
      as?: ReturnType<typeof fileId>,
      candidates?: Record<string, ReturnType<typeof fileId>>,
    ): Promise<{
      file: ReturnType<typeof fileId>;
      key?: string;
      layer?: ReturnType<typeof fileId>;
    }>;
    files: ReturnType<typeof makeStepFiles>;
  }) => Promise<void>,
) {
  await withDocker(async () => {
    const configured = { ...settings, dockerSocket: "/var/run/docker.sock" };
    const { helper } = makeContainers(configured, testImage);
    const files = makeStepFiles(configured, helper);
    const project = id<"project">().parse(Bun.randomUUIDv7());
    const checkout = async (lock = "locked", name = "bun.lock", source = "first") => {
      const spec = launch();
      const generation = fileId();
      expect((await files.prepare(spec, [])).ok).toBe(true);
      const workspace = join(root, "attempts", spec.execution, "copy", "workspace");
      await writeFile(join(workspace, name), lock);
      await writeFile(join(workspace, "source"), source);
      expect((await files.publish(spec.execution, generation)).ok).toBe(true);
      return generation;
    };

    const install = (input: ReturnType<typeof fileId>, candidates = {}) => {
      const spec = launch();
      spec.files.from = input;
      spec.limits.diskMb = 10;
      spec.script = "install dependencies";
      return {
        ...spec,
        reuse: {
          project,
          definition: "install definition",
          files: ["*.lock"],
          trusted: true,
          candidates,
        },
      };
    };

    const run = async (spec: ReturnType<typeof launch>, command: string) => {
      const prepared = await files.prepare(spec, []);
      if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
      expect(prepared.value.reused).toBeUndefined();
      expect(
        await helper({
          mounts: prepared.value.mounts,
          command: ["sh", "-ec", command],
          seconds: 20,
        }),
      ).toMatchObject({ code: 0 });
      await files.sync(spec.execution);
    };

    const save = async (spec: ReturnType<typeof launch>, file = fileId(), candidates = {}) => {
      const published = await files.publish(
        spec.execution,
        file,
        spec.reuse ? candidates : undefined,
      );
      if (!published.ok) throw new Error(published.problems[0]?.text);
      const reuse = published.value.reuse;
      return {
        file,
        ...(reuse &&
          ("key" in reuse
            ? { key: reuse.key, layer: id<"file">().parse(spec.execution) }
            : { layer: reuse.from })),
      };
    };
    await work({ checkout, install, run, save, files });
  });
}

dockerTest(
  "reuse mounts the saved layer over a fresh checkout, adds at most 1 MB and isolates package edits",
  async () => {
    await reuseLayers(async ({ checkout, install, run, save, files }) => {
      const firstInput = await checkout();
      const first = install(firstInput);
      await run(
        first,
        "cd /workspace; mkdir node_modules; dd if=/dev/zero of=node_modules/large bs=1000000 count=4; echo original > node_modules/package",
      );
      const saved = await save(first);
      if (!saved.key || !saved.layer) throw new Error("Install did not save a key.");
      const candidates = { [saved.key]: saved.layer };
      await files.remove({ files: [saved.file, firstInput] });
      expect(await files.hasWorkspace(firstInput)).toBe(false);
      const allocated = () =>
        Number(Bun.spawnSync(["du", "-sx", "-B1", root]).stdout.toString().split(/\s/)[0]);
      const before = allocated();
      expect(before).toBeGreaterThan(4_000_000);
      const second = install(await checkout("locked", "bun.lock", "second"), candidates);
      expect(await files.prepare(second, [])).toMatchObject({
        ok: true,
        value: { reused: true, mounts: [] },
      });
      const reused = (await save(second)).file;
      expect(allocated() - before).toBeLessThanOrEqual(1_000_000);
      const edit = launch();
      edit.files.from = reused;
      edit.limits.diskMb = 10;
      await run(
        edit,
        'cd /workspace; test "$(cat source)" = second; test "$(cat node_modules/package)" = original; echo edited > node_modules/package',
      );
      const changed = await save(edit);
      const observer = launch();
      observer.limits.diskMb = 10;
      observer.files = { from: changed.file, readOnly: true, siblings: { original: reused } };
      await run(
        observer,
        'test "$(cat /workspace/node_modules/package)" = edited; test "$(cat /siblings/original/node_modules/package)" = original; if touch /siblings/original/node_modules/extra; then exit 1; fi',
      );
      expect(
        await readFile(
          join(root, "generations", saved.layer, "upper", "node_modules", "package"),
          "utf8",
        ),
      ).toBe("original\n");
    });
  },
  60_000,
);

dockerTest(
  "reuse misses when a key component changes and reports a missing glob",
  async () => {
    await reuseLayers(async ({ checkout, install, run, save, files }) => {
      const input = await checkout();
      const original = install(input);
      await run(original, "echo dependency > /workspace/dependency");
      const saved = await save(original);
      if (!saved.key || !saved.layer) throw new Error("Install did not save a key.");
      const candidates = { [saved.key]: saved.layer };
      const same = () => install(input, candidates);
      const variants = [
        install(await checkout("changed"), candidates),
        install(await checkout("locked", "renamed.lock"), candidates),
        { ...same(), image: `test@sha256:${"b".repeat(64)}` },
        { ...same(), script: "different script" },
        { ...same(), env: { MODE: "different" } },
        { ...same(), limits: { ...original.limits, cpu: 2 } },
        {
          ...same(),
          reuse: {
            ...original.reuse,
            candidates,
            project: id<"project">().parse(Bun.randomUUIDv7()),
          },
        },
        { ...same(), reuse: { ...original.reuse, candidates, trusted: false } },
        { ...same(), reuse: { ...original.reuse, candidates, definition: "changed definition" } },
      ];
      for (const step of variants) {
        await run(step, "test ! -e /workspace/dependency; echo changed > /workspace/dependency");
        expect((await save(step)).key).not.toBe(saved.key);
      }
      const missing = install(await checkout("locked", "other.txt"), candidates);
      expect(await files.prepare(missing, [])).toMatchObject({
        ok: false,
        problems: [{ text: 'Reuse file or pattern "*.lock" did not match a file.' }],
      });
    });
  },
  90_000,
);

dockerTest(
  "attaching a reused upper compacts a long stack without dropping workspace edits",
  async () => {
    await reuseLayers(async ({ checkout, install, run, save, files }) => {
      let input = await checkout();
      const original = install(input);
      await run(original, "echo installed > /workspace/dependency");
      const saved = await save(original);
      if (!saved.key || !saved.layer) throw new Error("Install did not save a layer.");
      for (let i = 0; i < 19; i++) {
        const edit = launch();
        edit.files.from = input;
        await run(edit, `echo ${i} >> /workspace/edits`);
        input = (await save(edit)).file;
      }
      const hit = install(input, { [saved.key]: saved.layer });
      expect(await files.prepare(hit, [])).toMatchObject({ ok: true, value: { reused: true } });
      const published = await save(hit);
      expect(await readdir(join(root, "generations", published.file, "squashed"))).toContain(
        "edits",
      );
      const reader = launch();
      reader.files = { from: published.file, readOnly: true, siblings: {} };
      await run(
        reader,
        'test "$(cat /workspace/dependency)" = installed; test "$(wc -l < /workspace/edits)" -eq 19',
      );
    });
  },
  120_000,
);

dockerTest(
  "concurrent installs and a crash during publication leave old reuse readers safe through replacement and removal",
  async () => {
    await reuseLayers(async ({ checkout, install, run, save, files }) => {
      const input = await checkout();
      const first = install(input);
      const second = install(input);
      const allocated = () =>
        Number(Bun.spawnSync(["du", "-sx", "-B1", root]).stdout.toString().split(/\s/)[0]);
      const initial = allocated();
      const addPackage = "dd if=/dev/zero of=/workspace/package bs=1000000 count=4";
      await Promise.all([
        run(first, `${addPackage}; echo first > /workspace/dependency`),
        run(second, `${addPackage}; echo second > /workspace/dependency`),
      ]);
      const old = await save(first);
      if (!old.key || !old.layer) throw new Error("Install did not save a key.");
      const candidates = { [old.key]: old.layer };
      const loser = await save(second, undefined, candidates);
      expect(loser.layer).toBe(old.layer);
      expect(allocated() - initial).toBeLessThanOrEqual(5_000_000);
      const useOld = install(input, candidates);
      expect(await files.prepare(useOld, [])).toMatchObject({ ok: true, value: { reused: true } });
      const reader = await save(useOld);

      const restarted = install(input);
      await run(restarted, "echo second > /workspace/dependency");
      const replacement = fileId();
      onPoint((point) => {
        if (point === "runner.renamed") throw new Error("crashed before the server saved success");
      });
      await expect(save(restarted, replacement)).rejects.toThrow(
        "crashed before the server saved success",
      );
      onPoint(() => {});
      const beforeRetry = install(input, candidates);
      expect(await files.prepare(beforeRetry, [])).toMatchObject({
        ok: true,
        value: { reused: true },
      });
      await files.remove({ execution: beforeRetry.execution, privateOnly: false });
      const newLayer = (await save(restarted, replacement)).layer;
      if (!newLayer) throw new Error("Restart did not save a layer.");
      expect(newLayer).not.toBe(old.layer);
      const useNew = install(input, { [old.key]: newLayer });
      expect(await files.prepare(useNew, [])).toMatchObject({ ok: true, value: { reused: true } });
      const newest = await save(useNew);

      await files.remove({ files: [old.layer, old.file] });
      expect((await stat(join(root, "generations", old.layer, "upper"))).isDirectory()).toBe(true);
      for (const [file, value] of [
        [reader.file, "first"],
        [newest.file, "second"],
      ] as const) {
        const step = launch();
        step.files = { from: file, readOnly: true, siblings: {} };
        step.limits.diskMb = 10;
        await run(step, `test "$(cat /workspace/dependency)" = ${value}`);
        await files.remove({ execution: step.execution, privateOnly: false });
      }
      await files.remove({ files: [reader.file, loser.file] });
      await expect(access(join(root, "generations", old.layer, "upper"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
  90_000,
);

test("a retained workspace download uses its read-only mount and ends when the files are gone", async () => {
  const { execution } = launch();
  const workspace = join("attempts", execution, "copy", "workspace");
  await mkdir(join(root, workspace), { recursive: true });
  await writeFile(join(root, workspace, "old.txt"), "old attempt");
  const files = makeStepFiles(
    settings,
    async () => {
      throw new Error("A workspace download should not stage a copy.");
    },
    async (mount, output) => {
      expect(mount).toEqual({
        volume: settings.filesVolume,
        subpath: workspace,
        at: "/workspace",
        readOnly: true,
      });
      const writer = output.getWriter();
      await writer.write(await readFile(join(root, mount.subpath, "old.txt")));
      await writer.close();
    },
  );
  const downloaded = await Array.fromAsync(files.workspace(execution));
  expect(Buffer.concat(downloaded.map((part) => Buffer.from(part, "base64"))).toString()).toBe(
    "old attempt",
  );
  await rm(join(root, workspace), { recursive: true });
  await expect(Array.fromAsync(files.workspace(execution))).rejects.toThrow(
    "The workspace is no longer available.",
  );
});
