import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { access, chmod, link, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, onPoint } from "@runvo/core";
import { launchSpec } from "@runvo/protocol";
import type { RunnerSettings, StartHelper } from "../interfaces";
import { makeContainers } from "../start/containers";
import { Refused } from "../start/docker";
import { makeStepFiles } from "./index";
import * as tree from "./tree";

const executionId = () => id<"execution">().parse(Bun.randomUUIDv7());
const fileId = () => id<"file">().parse(Bun.randomUUIDv7());
let root: string;
let settings: RunnerSettings;
const hash = "a".repeat(64);
const testLabel = "layers-implementation";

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

async function prepareNext(files: ReturnType<typeof makeStepFiles>, from: ReturnType<typeof fileId>) {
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
  const helper: StartHelper = async () => (failHash ? { code: 1, output: '"data"' } : { code: 0, output: `${hash}\nRUNVO_FILES_DONE` });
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
  expect(await makeStepFiles(settings, helper).takeBack(generation, execution)).toEqual({ ok: true, value: null });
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
  expect(folders.value.mounts.map((mount) => mount.at)).toEqual(["/runvo", "/workspace", "/tmp", "/home/agent", "/cache"]);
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

function volumeServer() {
  const volumes = new Map<string, object>();
  const socket = join(root, "docker.sock");
  const server = Bun.serve({
    unix: socket,
    async fetch(request) {
      const name = new URL(request.url).pathname.split("/").at(-1) ?? "";
      if (request.method === "POST" && name === "create") {
        const body = await request.json();
        const volume = { ...body, Options: body.DriverOpts };
        volumes.set(body.Name, volume);
        return Response.json(volume);
      }
      if (name === settings.filesVolume) return Response.json({ Driver: "local", Mountpoint: root, Options: null });
      if (request.method === "DELETE" && volumes.delete(name)) return new Response(null, { status: 204 });
      const volume = volumes.get(name);
      return volume ? Response.json(volume) : new Response(null, { status: 404 });
    },
  });
  return { server, volumes, configured: { ...settings, dockerSocket: socket } };
}

async function publishedInput() {
  const file = fileId();
  const workspace = join(root, "generations", file, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "data"), "published");
  return file;
}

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
    value: { mounts: expect.arrayContaining([{ volume: settings.filesVolume, subpath: `generations/${input}/workspace`, at: "/workspace", readOnly: true }]) },
  });
  await expect(access(join(root, "attempts", spec.execution, "copy", "workspace", "data"))).rejects.toMatchObject({ code: "ENOENT" });
});

test.each(["limit", "mount"] as const)("a %s failure while checking an overlay discards the provisional volume", async (failure) => {
  const { server, volumes, configured } = volumeServer();
  try {
    const spec = launch();
    spec.files.from = await publishedInput();
    const files = makeStepFiles(configured, async ({ command }) => {
      if (command[3] === "scan") return { code: 0, output: `${failure === "limit" ? 1_000_001 : 9} 2\nRUNVO_FILES_DONE` };
      if (command[3] === "probe") throw new Refused(500, "mount failed");
      expect(command[3]).toBe("copy");
      return { code: 0, output: "RUNVO_FILES_DONE" };
    });
    const prepared = await files.prepare(spec, []);
    if (failure === "mount") {
      expect(prepared).toMatchObject({ ok: true, value: { mounts: expect.arrayContaining([expect.objectContaining({ volume: settings.filesVolume, at: "/workspace" })]) } });
    } else {
      expect(prepared).toMatchObject({ ok: false, problems: [{ text: expect.stringContaining("1000000 bytes") }] });
    }
    expect(volumes.size).toBe(0);
    await expect(access(join(root, "attempts", spec.execution, "overlay"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    server.stop(true);
  }
});

async function docker(...args: string[]) {
  const command = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, error, code] = await Promise.all([new Response(command.stdout).text(), new Response(command.stderr).text(), command.exited]);
  return { code, output, error };
}

async function withDocker(work: (helper: StartHelper) => Promise<void>, fixtureMounts: string[] = [], fullDestination = false, device = root) {
  const { filesVolume } = settings;
  const created = await docker("volume", "create", "--label", `runvo-test=${testLabel}`, "--driver", "local", "--opt", "type=none", "--opt", "o=bind", "--opt", `device=${device}`, filesVolume);
  if (created.code) throw new Error(created.error);
  const helper: StartHelper = async ({ command, mounts, seconds }) => {
    expect(seconds).toBe(1_800);
    const container = `runvo-r6-${Bun.randomUUIDv7()}`;
    const flags = mounts
      .filter(({ at }) => !fullDestination || at !== "/destination")
      .flatMap(({ volume, subpath, at, readOnly }) => ["--mount", `type=volume,src=${volume},dst=${at},volume-subpath=${subpath}${readOnly ? ",readonly" : ""}`]);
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
        ...(fullDestination ? ["--mount", "type=tmpfs,dst=/destination,tmpfs-size=65536,tmpfs-mode=0777"] : []),
        "--entrypoint",
        command[0] ?? "bun",
        fullDestination ? "oven/bun:1.5.0-slim" : "harnessnitor-m0",
        ...command.slice(1),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const stop = setTimeout(() => running.kill(), Math.min(seconds, 30) * 1_000);
    try {
      const [output, error, code] = await Promise.all([new Response(running.stdout).text(), new Response(running.stderr).text(), running.exited]);
      if (code && !output && error.trim()) throw new Error(error);
      return { code, output };
    } finally {
      clearTimeout(stop);
      const label = await docker("inspect", "--format", '{{index .Config.Labels "runvo-test"}}', container);
      if (label.code === 0 && label.output.trim() === testLabel) {
        const removed = await docker("rm", "-f", container);
        expect(removed).toMatchObject({ code: 0 });
      }
    }
  };
  try {
    await work(helper);
  } finally {
    const names = await docker("volume", "ls", "-q", "--filter", `label=runvo-test=${testLabel}`, "--filter", `label=runvo.installation=${settings.installation}`);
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
      "--mount",
      `type=bind,src=${root},dst=/test-files`,
      "debian:stable-slim",
      "sh",
      "-ec",
      "rm -rf /test-files/attempts /test-files/generations",
    );
    expect(wiped).toMatchObject({ code: 0 });
  }
}

const dockerTest = process.env.RUNVO_DOCKER === "1" ? test : test.skip;

dockerTest(
  "Docker layers preserve edits through siblings, interrupted publication, take back and Resume",
  async () => {
    await withDocker(async () => {
      const configured = { ...settings, dockerSocket: "/var/run/docker.sock" };
      const { helper } = makeContainers(configured, "oven/bun:1.5.0-slim");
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
      await link(join(root, "generations", input, "workspace", "data"), join(root, "external-link"));

      const run = async (spec: ReturnType<typeof launch>, command: string) => {
        const prepared = await files.prepare(spec, []);
        if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
        expect(prepared.value.mounts.find(({ at }) => at === "/workspace")?.volume).not.toBe(settings.filesVolume);
        const answer = await helper({ mounts: prepared.value.mounts, command: ["/bin/sh", "-ec", command], seconds: 20 });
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
        if (request.command[3] === "delta" && beforeRename) throw new Error("interrupted before rename");
        return helper(request);
      });
      await expect(files.publish(first.execution, result)).rejects.toThrow("interrupted before rename");
      beforeRename = false;
      onPoint((point) => {
        if (point === "runner.renamed") throw new Error("interrupted after rename");
      });
      await expect(files.publish(first.execution, result)).rejects.toThrow("interrupted after rename");
      onPoint(() => {});
      files = makeStepFiles(configured, helper);
      expect((await files.publish(first.execution, result)).ok).toBe(true);
      expect((await stat(join(root, "generations", result, "upper", "data"))).ino).toBe(original.ino);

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
      await run(resumed, 'test "$(cat /workspace/file-to-dir)" = again; test ! -e /workspace/opaque/hidden');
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
      const { helper } = makeContainers(configured, "oven/bun:1.5.0-slim");
      const files = makeStepFiles(configured, helper);
      const checkout = launch();
      const data = join(root, "attempts", checkout.execution, "copy", "workspace", "large");
      const allocated = () => Number(Bun.spawnSync(["du", "-sx", "-B1", root]).stdout.toString().split(/\s/)[0]);
      expect((await files.prepare(checkout, [])).ok).toBe(true);
      const written = Bun.spawnSync(["dd", "if=/dev/zero", `of=${data}`, "bs=1000000", "count=98", "status=none"]);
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
        expect(prepared.value.mounts.find(({ at }) => at === "/workspace")?.volume).not.toBe(settings.filesVolume);
        expect(await helper({ mounts: prepared.value.mounts, command: ["sh", "-ec", command], seconds: 20 })).toMatchObject({ code: 0 });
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
      const { helper } = makeContainers(configured, "oven/bun:1.5.0-slim");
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
        expect(prepared.value.mounts.find(({ at }) => at === "/workspace")?.volume).not.toBe(settings.filesVolume);
        const command =
          index === 0
            ? "rm -rf /workspace/directory; mkdir /workspace/directory; rm /workspace/removed; printf keep > /workspace/linked"
            : 'test ! -e /workspace/directory/gone; test ! -e /workspace/removed; test "$(cat /workspace/linked)" = keep';
        expect(await helper({ mounts: prepared.value.mounts, command: ["sh", "-ec", command], seconds: 20 })).toMatchObject({ code: 0 });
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
          const { helper } = makeContainers(configured, "oven/bun:1.5.0-slim");
          const files = makeStepFiles(configured, helper);
          const checkout = launch();
          const input = fileId();
          const preparedCheckout = await files.prepare(checkout, []);
          if (!preparedCheckout.ok) throw new Error(preparedCheckout.problems[0]?.text);
          expect(await helper({ mounts: preparedCheckout.value.mounts, command: ["sh", "-ec", "printf 'old content' > /workspace/data"], seconds: 20 })).toMatchObject({ code: 0 });
          expect((await files.publish(checkout.execution, input)).ok).toBe(true);
          const step = launch();
          step.files.from = input;
          const prepared = await files.prepare(step, []);
          expect(prepared).toMatchObject({ ok: true, value: { mounts: expect.arrayContaining([expect.objectContaining({ volume: settings.filesVolume, at: "/workspace" })]) } });
          const copied = join(root, "attempts", step.execution, "copy", "workspace", "data");
          expect(await readFile(copied, "utf8")).toBe("old content");
          const original = join(root, "generations", input, "workspace", "data");
          expect((await stat(copied)).ino).not.toBe((await stat(original)).ino);
          const output = fileId();
          expect((await files.publish(step.execution, output)).ok).toBe(true);
          expect((await stat(join(root, "generations", output, "workspace", "data"))).ino).toBe((await stat(original)).ino);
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
      expect(await files.collect(spec.execution)).toMatchObject({ ok: false, problems: [{ text: 'Cannot use "output".' }] });
      await unlink(output);
      await link(elsewhere, report);
      expect(await files.collect(spec.execution)).toMatchObject({ ok: false, problems: [{ text: 'Cannot use "report".' }] });
      await unlink(report);
      expect(Bun.spawnSync(["mkfifo", report]).exitCode).toBe(0);
      expect(await files.collect(spec.execution)).toMatchObject({ ok: false, problems: [{ text: 'Cannot use "report".' }] });
      await unlink(report);
      const invalidName = Buffer.concat([Buffer.from(`${results}/artifacts/`), Buffer.from([0xff])]);
      await writeFile(invalidName, "invalid name");
      expect((await files.collect(spec.execution)).ok).toBe(false);
      await unlink(invalidName);
      await writeFile(output, "");
      await truncate(output, 1_000_001);
      expect(await files.collect(spec.execution)).toMatchObject({ ok: false, problems: [{ text: "The output is larger than the limit of 1000000 bytes." }] });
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
        expect(await files.collect(spec.execution)).toMatchObject({ ok: false, problems: [{ text: 'Cannot use "output".' }] });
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
        expect(copied.ino).not.toBe((await stat(join(root, "generations", generation, "workspace", "data"))).ino);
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
      await writeFile(join(root, "attempts", resumed.execution, "copy", "workspace", "data"), "changed");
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
      expect(collected.value).toMatchObject({ output: "result", artifacts: [{ name: "folder/report", size: data.length }] });
      const [artifact] = collected.value.artifacts;
      if (!artifact) throw new Error("missing artifact");
      expect(await files.collect(execution)).toEqual(collected);

      const generation = fileId();
      const published = await files.publish(execution, generation);
      expect(published).toMatchObject({ ok: true, value: { hash: expect.stringMatching(/^[a-f0-9]{64}$/) } });
      expect(await files.publish(execution, generation)).toEqual(published);
      const next = launch();
      next.files = { from: generation, siblings: { prior: generation } };
      const prepared = await files.prepare(next, []);
      if (!prepared.ok) throw new Error(prepared.problems[0]?.text);
      expect(prepared.value.mounts).toContainEqual(expect.objectContaining({ at: "/siblings/prior", readOnly: true }));
      const nextWorkspace = join(root, "attempts", next.execution, "copy", "workspace");
      expect(await readFile(join(nextWorkspace, "data"), "utf8")).toBe("original");
      expect(await readlink(join(nextWorkspace, "link"))).toBe("data");
      await writeFile(join(nextWorkspace, "data"), "next");
      expect(await readFile(join(root, "generations", generation, "workspace", "data"), "utf8")).toBe("original");

      const resumed = launch();
      resumed.files.goOnWith = next.execution;
      expect((await files.prepare(resumed, [])).ok).toBe(true);
      expect(await readFile(join(root, "attempts", resumed.execution, "copy", "workspace", "data"), "utf8")).toBe("next");
      await files.remove({ execution, privateOnly: false });
      const chunks: Buffer[] = [];
      for await (const chunk of files.artifact(artifact.id)) chunks.push(Buffer.from(chunk, "base64"));
      expect(Buffer.concat(chunks)).toEqual(data);
      await files.remove({ files: [artifact.id, generation] });
      await expect(access(join(root, "artifacts", artifact.id))).rejects.toMatchObject({ code: "ENOENT" });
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
    expect(await files.collect(spec.execution)).toMatchObject({ ok: false, problems: [{ code: "unavailable" }] });
    await expect(access(collected)).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(await files.collect(spec.execution)).toEqual({ ok: true, value: { artifacts: [], output: "" } });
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
  const files = makeStepFiles(settings, async () => ({ code: 0, output: `${hash}\nRUNVO_FILES_DONE` }));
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
    expect(events.slice(rename - 1)).toEqual([join(base, "copy"), "rename", base, join(root, "generations")]);
    expect(await readFile(join(root, "generations", published, "workspace", "locked", "data"), "utf8")).toBe("safe");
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
        await writeFile(join(root, "attempts", spec.execution, "copy", "workspace", "data"), Buffer.alloc(128 * 1024, 1));
        const resumed = launch();
        resumed.files.goOnWith = spec.execution;
        expect(await files.prepare(resumed, [])).toMatchObject({ ok: false, problems: [{ code: "unavailable", text: "The disk is full." }] });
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
      expect(await files.collect(spec.execution)).toEqual({ ok: true, value: { artifacts: [], output: "" } });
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
      const workspace = (execution: string) => join(root, "attempts", execution, "copy", "workspace");
      await writeFile(join(workspace(checkout.execution), "source.txt"), "commit source");
      expect((await files.publish(checkout.execution, clean)).ok).toBe(true);

      const failed = await prepareNext(files, clean);
      await writeFile(join(workspace(failed.execution), "step-output.txt"), "only on the failed step");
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
      expect(prepared.value.mounts.find(({ at }) => at === "/workspace")).toMatchObject({ subpath: `generations/${clean}/workspace`, readOnly: true });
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
          "harnessnitor-m0",
          "-ec",
          "test \"$(cat /workspace/source.txt)\" = 'commit source'; test ! -e /workspace/step-output.txt; if touch /workspace/other; then exit 8; fi; touch /tmp/scratch",
        ),
      ).toMatchObject({ code: 0 });
    });
  },
  30_000,
);
