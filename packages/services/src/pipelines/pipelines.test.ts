import { expect, test } from "bun:test";
import { type Caller, pipelineText, type RequestId, type UserId } from "@runvo/core";
import { fakeBackend, fakeClock, fakeStore } from "@runvo/fakes";
import type { Ports } from "@runvo/ports";
import { makeServices, prepareImage } from "..";
import { examples } from "./examples";

const who: Caller = {
  actor: { user: "01890000-0000-7000-8000-000000000009" as UserId },
  entry: "app",
};

const request = "r" as RequestId;

const yaml = (image: string, name = "Build") =>
  `version: 1\nname: ${name}\nsteps:\n  - id: one\n    type: script\n    image: ${image}\n    run: ls\n`;

async function start() {
  const ports = { store: fakeStore(), clock: fakeClock(), backend: fakeBackend() };
  const services = makeServices(ports as Partial<Ports> as Ports);
  const project = await services.projects["project.save"](who, { name: "site" }, request);
  if (!project.ok) throw new Error("no project");
  const save = (image: string, before?: { id: never; version: number }) =>
    services.pipelines["pipeline.save"](
      who,
      {
        project: project.value.id,
        yaml: yaml(image),
        ...(before && { id: before.id, basedOn: before.version }),
      },
      request,
    );
  const jobs = () => ports.store.everything().jobs.map((job) => job.job);
  return { ...ports, services, project: project.value.id, save, jobs };
}

test("saving makes a version and asks for each new image once", async () => {
  const { services, store, backend, clock, save, jobs } = await start();
  const first = await save("alpine:3");
  if (!first.ok) throw new Error("not saved");
  expect(first.value).toMatchObject({
    name: "Build",
    version: 1,
    images: [{ name: "alpine:3", state: "fetching" }],
  });
  expect(jobs()).toEqual([
    { do: "prepare_image", version: `${first.value.id}/1`, image: "alpine:3" },
  ]);
  expect(services.pipelines.compiled(first.value.id)).toMatchObject({
    ok: true,
    value: { images: [] },
  });

  await prepareImage({ store, backend, clock }, `${first.value.id}/1`, "alpine:3");
  expect(services.pipelines.compiled(first.value.id)).toMatchObject({
    ok: true,
    value: { version: 1, images: ["alpine:3"] },
  });
  expect(backend.asked.at(-1)).toEqual({
    request: "set_allowed_images",
    what: [[`alpine@sha256:${"a".repeat(64)}`], 1],
  });

  const second = await save("alpine:3", first.value as never);
  expect(second).toMatchObject({ ok: true, value: { version: 2, images: [{ state: "ready" }] } });
  expect(jobs()).toHaveLength(1);
});

test("an image that can't be fetched shows why, and saving again tries again", async () => {
  const { services, store, backend, clock, save, jobs } = await start();
  const first = await save("missing:1");
  if (!first.ok) throw new Error("not saved");
  await prepareImage({ store, backend, clock }, `${first.value.id}/1`, "missing:1");
  expect(
    await services.pipelines["pipeline.get"](who, { id: first.value.id }, request),
  ).toMatchObject({
    ok: true,
    value: { images: [{ state: "failed", problem: "There is no image missing:1." }] },
  });
  await save("missing:1", first.value as never);
  expect(jobs()).toHaveLength(2);
});

test("a page that is behind can't save over a newer version", async () => {
  const { save } = await start();
  const first = await save("alpine:3");
  if (!first.ok) throw new Error("not saved");
  await save("alpine:3", first.value as never);
  expect(await save("busybox:1", first.value as never)).toMatchObject({
    ok: false,
    problems: [{ code: "changed_meanwhile" }],
  });
});

test("an older version shows its own name, number and images", async () => {
  const { services, project, save } = await start();
  const first = await save("alpine:3");
  if (!first.ok) throw new Error("not saved");
  const { id } = first.value;
  await services.pipelines["pipeline.save"](
    who,
    { project, id, basedOn: 1, yaml: yaml("busybox:1", "Renamed") },
    request,
  );
  expect(await services.pipelines["pipeline.get"](who, { id, version: 1 }, request)).toMatchObject({
    ok: true,
    value: { name: "Build", version: 1, images: [{ name: "alpine:3" }] },
  });
  expect(await services.pipelines["pipeline.get"](who, { id }, request)).toMatchObject({
    ok: true,
    value: { name: "Renamed", version: 2, images: [{ name: "busybox:1" }] },
  });
});

test("a broken pipeline is explained and not saved", async () => {
  const { services, project, jobs } = await start();
  const checked = await services.pipelines["pipeline.check"](
    who,
    { project, yaml: "version: 1\nname: x\nsteps: []\n" },
    request,
  );
  expect(checked.ok && checked.value.problems.length).toBeGreaterThan(0);
  expect(
    await services.pipelines["pipeline.save"](who, { project, yaml: "nonsense" }, request),
  ).toMatchObject({ ok: false });
  expect(jobs()).toEqual([]);
});

test("a project with a run that isn't over stays", async () => {
  const { services, store, project, save } = await start();
  const saved = await save("alpine:3");
  if (!saved.ok) throw new Error("not saved");
  store.change((tx) =>
    tx.table("runs").add({
      id: "run" as never,
      project,
      pipeline: saved.value.id,
      state: "running",
      by: who.actor,
      begin: 1,
      trust: "trusted",
      facts: { compiled: { pipeline: { name: "Build" }, steps: [] }, inputs: {}, attempts: [] },
    } as never),
  );
  expect(await services.projects["project.delete"](who, { id: project }, request)).toMatchObject({
    ok: false,
  });
  expect(
    await services.pipelines["pipeline.delete"](who, { id: saved.value.id }, request),
  ).toMatchObject({ ok: false });
  expect(await services.projects["project.list"](who, {}, request)).toMatchObject({
    ok: true,
    value: [{ name: "site", running: 1 }],
  });
  expect(await services.pipelines["pipeline.list"](who, {}, request)).toMatchObject({
    ok: true,
    value: { items: [{ lastRun: { state: "running" } }] },
  });

  store.change((tx) => tx.table("runs").remove("run" as never));
  expect(
    await services.pipelines["pipeline.delete"](who, { id: saved.value.id }, request),
  ).toMatchObject({ ok: true });
  expect(await services.pipelines["pipeline.list"](who, {}, request)).toMatchObject({
    ok: true,
    value: { items: [] },
  });
  expect(store.read((tx) => tx.table("audit").find({ action: "pipeline.delete" }))).toEqual([
    expect.objectContaining({ about: `Build (${saved.value.id})`, by: who.actor, allowed: true }),
  ]);
  expect(await services.projects["project.delete"](who, { id: project }, request)).toMatchObject({
    ok: true,
  });
  expect(await services.pipelines["pipeline.list"](who, {}, request)).toMatchObject({
    ok: true,
    value: { items: [] },
  });
});

test("every example is a good pipeline", () => {
  for (const { yaml } of examples({ agent: "claude" }, "public", () => false)) {
    const read = pipelineText.read(yaml);
    expect(read.ok && pipelineText.compile(read.value).ok).toBe(true);
  }
});

test("saved inputs persist outside YAML, mark incomplete on newer versions, start runs, and delete with the pipeline", async () => {
  const { services, store, project } = await start();
  const yamlWithInputs = (inputs: string, name = "Deploy") =>
    `version: 1\nname: ${name}\ninputs:\n${inputs}\nsteps:\n  - id: one\n    type: script\n    image: alpine:3\n    run: echo ok\n`;

  const created = await services.pipelines["pipeline.save"](
    who,
    { project, yaml: yamlWithInputs("  target:\n    type: string\n    required: true") },
    request,
  );
  if (!created.ok) throw new Error("not saved");
  const other = await services.pipelines["pipeline.save"](
    who,
    { project, yaml: yamlWithInputs("  target:\n    type: string\n    required: true", "Other") },
    request,
  );
  if (!other.ok) throw new Error("not saved");

  // Save a named set without changing version.
  const savedSet = await services.pipelines["pipeline.save_inputs"](
    who,
    { id: created.value.id, name: "website", values: { target: "web" } },
    request,
  );
  expect(savedSet).toMatchObject({
    ok: true,
    value: {
      version: 1,
      savedInputs: [{ name: "website", values: { target: "web" }, complete: true }],
    },
  });
  // Scoped per pipeline.
  const otherView = await services.pipelines["pipeline.get"](who, { id: other.value.id }, request);
  expect(otherView).toMatchObject({ ok: true, value: { savedInputs: [] } });

  // Bad input type or unknown field is refused.
  expect(
    await services.pipelines["pipeline.save_inputs"](
      who,
      { id: created.value.id, name: "bad", values: { extra: "x" } },
      request,
    ),
  ).toMatchObject({ ok: false });

  // Start with saved set works and merges overrides.
  const started = await services.starts["start.now"](
    who,
    { pipeline: created.value.id, inputs: {}, saved: "website" },
    "req-saved-1" as RequestId,
  );
  expect(started.ok && Boolean(started.value.run)).toBe(true);
  const runId = started.ok ? started.value.run : undefined;
  expect(
    store.read((tx) => (runId ? tx.table("runs").get(runId)?.facts.inputs : undefined)),
  ).toEqual({ target: "web" });

  // Unknown saved set name is refused.
  expect(
    await services.starts["start.now"](
      who,
      { pipeline: created.value.id, inputs: {}, saved: "missing" },
      "req-saved-2" as RequestId,
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ code: "not_found" }],
  });

  // Newer version adds a required input -> saved set becomes incomplete and cannot start alone.
  await services.pipelines["pipeline.save"](
    who,
    {
      project,
      id: created.value.id,
      basedOn: 1,
      yaml: yamlWithInputs(
        "  target:\n    type: string\n    required: true\n  region:\n    type: string\n    required: true",
      ),
    },
    request,
  );
  const updatedView = await services.pipelines["pipeline.get"](
    who,
    { id: created.value.id },
    request,
  );
  expect(updatedView).toMatchObject({
    ok: true,
    value: {
      version: 2,
      savedInputs: [{ name: "website", values: { target: "web" }, complete: false }],
    },
  });
  expect(
    await services.starts["start.now"](
      who,
      { pipeline: created.value.id, inputs: {}, saved: "website" },
      "req-saved-3" as RequestId,
    ),
  ).toMatchObject({ ok: false });
  // Filling in the missing input lets it start.
  const filled = await services.starts["start.now"](
    who,
    { pipeline: created.value.id, inputs: { region: "eu" }, saved: "website" },
    "req-saved-4" as RequestId,
  );
  expect(filled.ok && Boolean(filled.value.run)).toBe(true);

  // Deleting with null is idempotent.
  const deleted = await services.pipelines["pipeline.save_inputs"](
    who,
    { id: created.value.id, name: "website", values: null },
    request,
  );
  expect(deleted).toMatchObject({ ok: true, value: { savedInputs: [] } });
  const deletedAgain = await services.pipelines["pipeline.save_inputs"](
    who,
    { id: created.value.id, name: "website", values: null },
    request,
  );
  expect(deletedAgain).toMatchObject({ ok: true, value: { savedInputs: [] } });

  // Saved inputs are deleted with the pipeline.
  await services.pipelines["pipeline.save_inputs"](
    who,
    { id: other.value.id, name: "api", values: { target: "api" } },
    request,
  );
  await services.pipelines["pipeline.delete"](who, { id: other.value.id }, request);
  expect(
    store.read((tx) => tx.table("settings").get(`saved_inputs:${other.value.id}`)),
  ).toBeUndefined();
});

test("repeated start.now with saved returns original run even after saved set is deleted", async () => {
  const { services, project } = await start();
  const yaml =
    "version: 1\nname: Deploy\ninputs:\n  target:\n    type: string\n    required: true\nsteps:\n  - id: one\n    type: script\n    image: alpine:3\n    run: echo ok\n";
  const created = await services.pipelines["pipeline.save"](who, { project, yaml }, request);
  if (!created.ok) throw new Error("not saved");

  await services.pipelines["pipeline.save_inputs"](
    who,
    { id: created.value.id, name: "web", values: { target: "web" } },
    request,
  );
  const first = await services.starts["start.now"](
    who,
    { pipeline: created.value.id, inputs: {}, saved: "web" },
    "req-repeat" as RequestId,
  );
  expect(first.ok && Boolean(first.value.run)).toBe(true);
  const runId = first.ok ? first.value.run : undefined;

  await services.pipelines["pipeline.save_inputs"](
    who,
    { id: created.value.id, name: "web", values: null },
    request,
  );
  const repeated = await services.starts["start.now"](
    who,
    { pipeline: created.value.id, inputs: {}, saved: "web" },
    "req-repeat" as RequestId,
  );
  expect(repeated).toEqual({ ok: true, value: { run: runId } });
});

test("saved sets named __proto__, constructor, or toString save, start, and delete properly", async () => {
  const { services, project } = await start();
  const yaml =
    "version: 1\nname: Deploy\ninputs:\n  target:\n    type: string\n    required: true\nsteps:\n  - id: one\n    type: script\n    image: alpine:3\n    run: echo ok\n";
  const created = await services.pipelines["pipeline.save"](who, { project, yaml }, request);
  if (!created.ok) throw new Error("not saved");

  for (const dangerous of ["__proto__", "constructor", "toString"]) {
    const saved = await services.pipelines["pipeline.save_inputs"](
      who,
      { id: created.value.id, name: dangerous, values: { target: dangerous } },
      request,
    );
    expect(saved.ok).toBe(true);
    const list = await services.pipelines["pipeline.get"](who, { id: created.value.id }, request);
    expect(
      list.ok &&
        list.value.savedInputs.some((s) => s.name === dangerous && s.values.target === dangerous),
    ).toBe(true);

    const started = await services.starts["start.now"](
      who,
      { pipeline: created.value.id, inputs: {}, saved: dangerous },
      `req-${dangerous}` as RequestId,
    );
    expect(started.ok && Boolean(started.value.run)).toBe(true);

    const deleted = await services.pipelines["pipeline.save_inputs"](
      who,
      { id: created.value.id, name: dangerous, values: null },
      request,
    );
    expect(deleted.ok && !deleted.value.savedInputs.some((s) => s.name === dangerous)).toBe(true);
  }
});
