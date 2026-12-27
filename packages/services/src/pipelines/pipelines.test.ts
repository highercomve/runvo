import { expect, test } from "bun:test";
import { type Caller, pipelineText, type RequestId, type UserId } from "@runvo/core";
import { fakeBackend, fakeClock, fakeStore } from "@runvo/fakes";
import type { Ports } from "@runvo/ports";
import { makeServices, prepareImage } from "..";
import { examples } from "./examples";

const who: Caller = { actor: { user: "01890000-0000-7000-8000-000000000009" as UserId }, entry: "app" };
const request = "r" as RequestId;
const yaml = (image: string, name = "Build") => `version: 1\nname: ${name}\nsteps:\n  - id: one\n    type: script\n    image: ${image}\n    run: ls\n`;

async function start() {
  const ports = { store: fakeStore(), clock: fakeClock(), backend: fakeBackend() };
  const services = makeServices(ports as Partial<Ports> as Ports);
  const project = await services.projects["project.save"](who, { name: "site" }, request);
  if (!project.ok) throw new Error("no project");
  const save = (image: string, before?: { id: never; version: number }) =>
    services.pipelines["pipeline.save"](who, { project: project.value.id, yaml: yaml(image), ...(before && { id: before.id, basedOn: before.version }) }, request);
  const jobs = () => ports.store.everything().jobs.map((job) => job.job);
  return { ...ports, services, project: project.value.id, save, jobs };
}

test("saving makes a version and asks for each new image once", async () => {
  const { services, store, backend, clock, save, jobs } = await start();
  const first = await save("alpine:3");
  if (!first.ok) throw new Error("not saved");
  expect(first.value).toMatchObject({ name: "Build", version: 1, images: [{ name: "alpine:3", state: "fetching" }] });
  expect(jobs()).toEqual([{ do: "prepare_image", version: `${first.value.id}/1`, image: "alpine:3" }]);
  expect(services.pipelines.compiled(first.value.id)).toMatchObject({ ok: true, value: { images: [] } });

  await prepareImage({ store, backend, clock }, `${first.value.id}/1`, "alpine:3");
  expect(services.pipelines.compiled(first.value.id)).toMatchObject({ ok: true, value: { version: 1, images: ["alpine:3"] } });
  expect(backend.asked.at(-1)).toEqual({ request: "set_allowed_images", what: [[`alpine@sha256:${"a".repeat(64)}`], 1] });

  const second = await save("alpine:3", first.value as never);
  expect(second).toMatchObject({ ok: true, value: { version: 2, images: [{ state: "ready" }] } });
  expect(jobs()).toHaveLength(1);
});

test("an image that can't be fetched shows why, and saving again tries again", async () => {
  const { services, store, backend, clock, save, jobs } = await start();
  const first = await save("missing:1");
  if (!first.ok) throw new Error("not saved");
  await prepareImage({ store, backend, clock }, `${first.value.id}/1`, "missing:1");
  expect(await services.pipelines["pipeline.get"](who, { id: first.value.id }, request)).toMatchObject({ ok: true, value: { images: [{ state: "failed", problem: "There is no image missing:1." }] } });
  await save("missing:1", first.value as never);
  expect(jobs()).toHaveLength(2);
});

test("a page that is behind can't save over a newer version", async () => {
  const { save } = await start();
  const first = await save("alpine:3");
  if (!first.ok) throw new Error("not saved");
  await save("alpine:3", first.value as never);
  expect(await save("busybox:1", first.value as never)).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
});

test("an older version shows its own name, number and images", async () => {
  const { services, project, save } = await start();
  const first = await save("alpine:3");
  if (!first.ok) throw new Error("not saved");
  const { id } = first.value;
  await services.pipelines["pipeline.save"](who, { project, id, basedOn: 1, yaml: yaml("busybox:1", "Renamed") }, request);
  expect(await services.pipelines["pipeline.get"](who, { id, version: 1 }, request)).toMatchObject({ ok: true, value: { name: "Build", version: 1, images: [{ name: "alpine:3" }] } });
  expect(await services.pipelines["pipeline.get"](who, { id }, request)).toMatchObject({ ok: true, value: { name: "Renamed", version: 2, images: [{ name: "busybox:1" }] } });
});

test("a broken pipeline is explained and not saved", async () => {
  const { services, project, jobs } = await start();
  const checked = await services.pipelines["pipeline.check"](who, { project, yaml: "version: 1\nname: x\nsteps: []\n" }, request);
  expect(checked.ok && checked.value.problems.length).toBeGreaterThan(0);
  expect(await services.pipelines["pipeline.save"](who, { project, yaml: "nonsense" }, request)).toMatchObject({ ok: false });
  expect(jobs()).toEqual([]);
});

test("a project with a run that isn't over stays", async () => {
  const { services, store, project, save } = await start();
  const saved = await save("alpine:3");
  if (!saved.ok) throw new Error("not saved");
  store.change((tx) => tx.table("runs").add({ id: "run" as never, project, pipeline: saved.value.id, state: "running", by: who.actor, begin: 1, trust: "trusted" } as never));
  expect(await services.projects["project.delete"](who, { id: project }, request)).toMatchObject({ ok: false });
  expect(await services.pipelines["pipeline.delete"](who, { id: saved.value.id }, request)).toMatchObject({ ok: false });
  expect(await services.projects["project.list"](who, {}, request)).toMatchObject({ ok: true, value: [{ name: "site", running: 1 }] });
  expect(await services.pipelines["pipeline.list"](who, {}, request)).toMatchObject({ ok: true, value: { items: [{ lastRun: { state: "running" } }] } });

  store.change((tx) => tx.table("runs").remove("run" as never));
  expect(await services.projects["project.delete"](who, { id: project }, request)).toMatchObject({ ok: true });
  expect(await services.pipelines["pipeline.list"](who, {}, request)).toMatchObject({ ok: true, value: { items: [] } });
});

test("every example is a good pipeline", () => {
  for (const { yaml } of examples) {
    const read = pipelineText.read(yaml);
    expect(read.ok && pipelineText.compile(read.value).ok).toBe(true);
  }
});
