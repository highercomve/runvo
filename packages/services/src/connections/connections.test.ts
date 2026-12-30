import { expect, test } from "bun:test";
import { id } from "@runvo/core";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs, fakeStore, fakeVault } from "@runvo/fakes";
import { makeServices } from "..";
import { makeWorld, pipeline, request, savePipeline, script, who } from "../runs/world.test";
import { trustedReposKey } from "../starts/check";

function setup() {
  const store = fakeStore();
  const backend = fakeBackend();
  const services = makeServices({
    store,
    clock: fakeClock(),
    files: fakeFiles(),
    logs: fakeLogs(),
    backend,
    vault: fakeVault(),
  });
  return { store, backend, services };
}

test("secret values are sealed, scoped, replaced, and never returned by list", async () => {
  const { store, services } = setup();
  const value = "test-only-value-42";
  const first = await services.connections["secret.save"](
    who,
    { name: "API_KEY", value },
    request("save"),
  );
  if (!first.ok) throw new Error("Could not save a secret.");
  const list = await services.connections["secret.list"](who, {}, request("list"));
  expect(JSON.stringify(list)).not.toContain(value);
  expect(JSON.stringify(store.everything())).not.toContain(value);
  const row = store.read((tx) => tx.table("secrets").get(first.value.id));
  if (!row) throw new Error("The secret row is missing.");
  expect(row?.sealed).not.toContain(value);
  const second = await services.connections["secret.save"](
    who,
    { name: "API_KEY", value: "test-only-value-43" },
    request("replace"),
  );
  expect(second).toMatchObject({ ok: true, value: { id: row?.id, version: 2 } });
  expect(store.read((tx) => tx.table("secrets").get(row.id)?.old)).toHaveLength(0);
  const project = id<"project">().parse("01900000-0000-7000-8000-000000000001");
  const selected = store.change((tx) =>
    services.connections.forStep(tx, project, ["API_KEY"], "trusted"),
  );
  expect(selected).toMatchObject({ ok: true, value: [{ id: row?.id, version: 2, as: "API_KEY" }] });
  const off = await services.connections["secret.switch"](
    who,
    { id: row.id, on: false },
    request("off"),
  );
  expect(off).toMatchObject({ ok: true, value: { on: false } });
  expect(
    store.change((tx) => services.connections.forStep(tx, project, ["API_KEY"], "trusted")).ok,
  ).toBe(false);
});

test("a project secret shadows the installation secret in use lists", async () => {
  const world = makeWorld(undefined, undefined, fakeVault());
  const program = world.live();
  const pipelineId = await savePipeline(
    program,
    pipeline(script("one", "    secrets: [API_KEY]\n")),
  );
  const project = world.store.read((tx) => tx.table("pipelines").get(pipelineId)?.project);
  if (!project) throw new Error("Missing project.");
  const global = await program.services.connections["secret.save"](
    who,
    { name: "API_KEY", value: "global-value" },
    request("global secret"),
  );
  const scoped = await program.services.connections["secret.save"](
    who,
    { project, name: "API_KEY", value: "project-value" },
    request("project secret"),
  );
  if (!global.ok || !scoped.ok) throw new Error("Could not save secrets.");
  const listed = await program.services.connections["secret.list"](
    who,
    {},
    request("list secrets"),
  );
  if (!listed.ok) throw new Error("Could not list secrets.");
  expect(listed.value.find(({ id }) => id === global.value.id)?.usedBy).toEqual([]);
  expect(listed.value.find(({ id }) => id === scoped.value.id)?.usedBy).toEqual([
    { id: pipelineId, name: "Build" },
  ]);
  expect(
    world.store.change((tx) =>
      program.services.connections.forStep(tx, project, ["API_KEY"], "trusted"),
    ),
  ).toMatchObject({
    ok: true,
    value: [{ id: scoped.value.id }],
  });
});

test("a private repository connection opens only for its named host and returns no token", async () => {
  const { store, services } = setup();
  const token = "test-only-token-42";
  const saved = await services.connections["connection.save"](
    who,
    { kind: "gitlab", name: "my-gitlab", settings: { address: "https://gitlab.example", token } },
    request("connection"),
  );
  expect(saved).toMatchObject({ ok: true, value: { kind: "gitlab", name: "my-gitlab" } });
  expect(JSON.stringify(saved)).not.toContain(token);
  expect(JSON.stringify(store.everything())).not.toContain(token);
  expect(
    store.read((tx) => services.connections.forCheckout(tx, "my-gitlab", "https://another.example"))
      .ok,
  ).toBe(false);
  expect(
    store.read((tx) => services.connections.forCheckout(tx, "my-gitlab", "https://gitlab.example")),
  ).toMatchObject({ ok: true, value: { value: token, version: 1 } });
});

test("switching a blocked secret or connection back on makes a new version", async () => {
  const { services, store } = setup();
  const secret = await services.connections["secret.save"](
    who,
    { name: "TOKEN", value: "saved-value" },
    request("secret"),
  );
  const connection = await services.connections["connection.save"](
    who,
    {
      kind: "github",
      name: "github",
      settings: { address: "https://github.com", token: "saved-token" },
    },
    request("connection"),
  );
  if (!secret.ok || !connection.ok) throw new Error("Could not save.");
  await services.connections["secret.switch"](
    who,
    { id: secret.value.id, on: false },
    request("secret off"),
  );
  await services.connections["connection.switch"](
    who,
    { id: connection.value.id, on: false },
    request("connection off"),
  );
  const secretOn = await services.connections["secret.switch"](
    who,
    { id: secret.value.id, on: true },
    request("secret on"),
  );
  const connectionOn = await services.connections["connection.switch"](
    who,
    { id: connection.value.id, on: true },
    request("connection on"),
  );
  expect(secretOn).toMatchObject({ ok: true, value: { version: 2 } });
  expect(
    store.read((tx) => tx.table("connections").get(connection.value.id as never)?.version),
  ).toBe(2);
  expect(connectionOn).toMatchObject({ ok: true, value: { on: true } });
});

test("a provider account name cannot echo the connection token", async () => {
  const { services } = setup();
  const token = "provider-token-42";
  const saved = await services.connections["connection.save"](
    who,
    { kind: "github", name: "github", settings: { address: "https://github.com", token } },
    request("save provider"),
  );
  if (!saved.ok) throw new Error("Could not save connection.");
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => Response.json({ login: token }), {
    preconnect: original.preconnect,
  });
  try {
    const tested = await services.connections["connection.test"](
      who,
      { id: saved.value.id },
      request("test provider"),
    );
    expect(JSON.stringify(tested)).not.toContain(token);
  } finally {
    globalThis.fetch = original;
  }
});

test("provider test stops reading after 64 KB", async () => {
  const { services } = setup();
  const saved = await services.connections["connection.save"](
    who,
    {
      kind: "github",
      name: "github",
      settings: { address: "https://github.com", token: "test-token" },
    },
    request("save large provider"),
  );
  if (!saved.ok) throw new Error("Could not save connection.");
  let pulled = 0;
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(32 * 1024));
            if (pulled === 4) controller.close();
          },
        }),
      ),
    { preconnect: original.preconnect },
  );
  try {
    const checked = await services.connections["connection.test"](
      who,
      { id: saved.value.id },
      request("test large provider"),
    );
    expect(pulled).toBeLessThan(4);
    expect(checked.ok && checked.value.problem).toContain("too large");
  } finally {
    globalThis.fetch = original;
  }
});

test("a private connection reaches source check and checkout", async () => {
  const token = "private-test-token-42";
  const repo = "https://gitlab.example/team/repo";
  const world = makeWorld(undefined, undefined, fakeVault());
  const program = world.live();
  const saved = await program.services.connections["connection.save"](
    who,
    { kind: "gitlab", name: "private", settings: { address: "https://gitlab.example", token } },
    request("connection"),
  );
  expect(saved.ok).toBe(true);
  const pipelineId = await savePipeline(
    program,
    `${pipeline(script("one"))}workspace: { connection: private, repo: "${repo}", ref: main }\n`,
  );
  const listed = await program.services.connections["connection.list"](
    who,
    {},
    request("list connections"),
  );
  expect(listed).toMatchObject({
    ok: true,
    value: [{ usedBy: [{ id: pipelineId, name: "Build" }] }],
  });
  const project = world.store.read((tx) => tx.table("pipelines").get(pipelineId)?.project);
  if (!project) throw new Error("Missing project.");
  world.store.change((tx) =>
    tx.table("settings").add({ id: trustedReposKey(project), value: [repo] }),
  );
  const launched: { kind: string; secrets: { as: string; value: string }[] }[] = [];
  const original = world.runner.launch;
  world.runner.launch = async (spec) => {
    launched.push({ kind: spec.kind, secrets: spec.secrets });
    const answer = await original(spec);
    if (spec.kind === "source_check")
      world.runner.say(spec.execution, JSON.stringify({ commit: "a".repeat(40), onBranch: true }));
    if (spec.kind === "source_check" || spec.kind === "checkout")
      world.runner.end(spec.execution, { success: true, output: "" });
    return answer;
  };
  const started = await program.services.starts["start.now"](
    who,
    { pipeline: pipelineId, inputs: {} },
    request("start"),
  );
  expect(started).toMatchObject({ ok: true, value: { checking: expect.any(String) } });
  for (let i = 0; i < 8; i++) await program.services.starts.check("page:start");
  expect(
    launched.filter((item) => item.kind === "source_check" || item.kind === "checkout"),
  ).toMatchObject([
    { kind: "source_check", secrets: [{ as: "RUNVO_GIT_TOKEN", value: token }] },
    { kind: "checkout", secrets: [{ as: "RUNVO_GIT_TOKEN", value: token }] },
  ]);
  expect(JSON.stringify(world.store.everything())).not.toContain(token);
});
