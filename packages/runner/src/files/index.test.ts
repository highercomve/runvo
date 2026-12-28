import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { access, chmod, link, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, onPoint } from "@runvo/core";
import { launchSpec } from "@runvo/protocol";
import type { RunnerSettings, StartHelper } from "../interfaces";
import { makeStepFiles } from "./index";
import * as tree from "./tree";

const executionId = () => id<"execution">().parse(Bun.randomUUIDv7());
const fileId = () => id<"file">().parse(Bun.randomUUIDv7());
let root: string;
let settings: RunnerSettings;
const hash = "a".repeat(64);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "runvo-r6-"));
  settings = {
    installation: "R6",
    dockerSocket: "",
    database: "",
    filesFolder: root,
    filesVolume: `runvo-r6-${Bun.randomUUIDv7()}`,
    proxySocket: "",
    proxyContainer: "",
    labels: { "runvo-test": "R6" },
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

async function docker(...args: string[]) {
  const command = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, error, code] = await Promise.all([new Response(command.stdout).text(), new Response(command.stderr).text(), command.exited]);
  return { code, output, error };
}

async function withDocker(work: (helper: StartHelper) => Promise<void>, fixtureMounts: string[] = [], fullDestination = false) {
  const { filesVolume } = settings;
  const created = await docker("volume", "create", "--label", "runvo-test=R6", "--driver", "local", "--opt", "type=none", "--opt", "o=bind", "--opt", `device=${root}`, filesVolume);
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
        "runvo-test=R6",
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
      if (code && !output) throw new Error(error);
      return { code, output };
    } finally {
      clearTimeout(stop);
      const label = await docker("inspect", "--format", '{{index .Config.Labels "runvo-test"}}', container);
      if (label.code === 0 && label.output.trim() === "R6") {
        const removed = await docker("rm", "-f", container);
        expect(removed).toMatchObject({ code: 0 });
      }
    }
  };
  try {
    await work(helper);
  } finally {
    const removed = await docker("volume", "rm", filesVolume);
    expect(removed).toMatchObject({ code: 0 });
  }
}

const dockerTest = process.env.RUNVO_DOCKER === "1" ? test : test.skip;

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
    events.push(path);
  });
  const watchDirectory = spyOn(tree, "syncDirectory").mockImplementation(async (path) => {
    await syncDirectory(path);
    events.push(path);
  });
  onPoint((point) => {
    if (point === "runner.renamed") events.push("rename");
  });
  const published = fileId();
  try {
    expect((await files.publish(spec.execution, published)).ok).toBe(true);
    expect(events).toEqual([root, join(base, "copy"), "rename", base, join(root, "generations")]);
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
      const mounts = prepared.value.mounts.flatMap(({ volume, subpath, at, readOnly }) => [
        "--mount",
        `type=volume,src=${volume},dst=${at},volume-nocopy,volume-subpath=${subpath}${readOnly ? ",readonly" : ""}`,
      ]);
      expect(
        await docker(
          "run",
          "--rm",
          "--label",
          "runvo-test=R6",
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
