import { expect, test } from "bun:test";
import type { Caller, RequestId, UserId } from "@runvo/core";
import { fakeBackend, fakeClock, fakeStore } from "@runvo/fakes";
import type { Ports } from "@runvo/ports";
import { makeServices } from "..";

const user = "01890000-0000-7000-8000-000000000009" as UserId;
const who: Caller = { actor: { user }, entry: "app" };
const stranger: Caller = { actor: { service: "app", id: "visitor" }, entry: "app" };
const request = "r" as RequestId;
const facts = {
  build: { version: "0.1.0" },
  schema: 38,
  bun: "1.5.0",
  sqlite: "3.51.0",
  system: "Linux 6.18",
  processor: "x64",
  updatedAt: 5,
};

function start(change: Partial<ReturnType<typeof fakeBackend>> = {}) {
  const fake = fakeBackend();
  const backend: typeof fake = new Proxy(fake, {
    get: (target, name) => Reflect.get(change, name) ?? Reflect.get(target, name),
  });
  const clock = fakeClock();
  const ports: Partial<Ports> = { store: fakeStore(), clock, backend, about: facts };
  const { system } = makeServices(ports as Ports);
  return { system, fake, ports, clock };
}

test("the versions come from the server itself and once from the runner", async () => {
  const { system, fake, ports } = start();
  const first = await system["system.about"](who, {}, request);
  expect(first).toEqual({
    ok: true,
    value: {
      updatedAt: 5,
      parts: {
        server: { version: "0.1.0", updatedAt: 5 },
        runner: { version: "1.0.0" },
        proxy: { version: "1.0.0" },
      },
      schema: 38,
      agents: [
        { name: "Claude Code", version: { version: "1.0.1" } },
        { name: "Codex", version: { version: "1.0.2" } },
        { name: "Antigravity", version: { version: "1.0.3" } },
      ],
      tools: [
        { name: "gh", image: "sha256:gh", version: { version: "1.0.4" } },
        { name: "glab", image: "sha256:glab", version: { version: "1.0.5" } },
      ],
      added: [],
      underneath: [
        { name: "Bun", version: { version: "1.5.0" } },
        { name: "SQLite", version: { version: "3.51.0" } },
        { name: "Docker engine", version: { version: "1.0.6" } },
        { name: "Tailscale", version: { version: "1.0.7" } },
        { name: "System", version: { version: "Linux 6.18" } },
        { name: "Processor", version: { version: "x64" } },
      ],
    },
  });
  // An added tool is seen at once, although the runner isn't asked again.
  ports.store?.change((tx) =>
    tx.table("tool_definitions").add({
      id: "jq",
      image: "registry.example/jq:1",
      commands: ["jq"],
      hosts: [],
      digest: `registry.example/jq@sha256:${"a".repeat(64)}`,
      enabled: true,
    }),
  );
  expect(await system["system.about"](who, {}, request)).toMatchObject({
    ok: true,
    value: {
      added: [
        {
          name: "jq",
          image: `registry.example/jq@sha256:${"a".repeat(64)}`,
          version: { unknown: "this image has no verified version" },
        },
      ],
    },
  });
  expect(fake.asked.map((one) => one.request)).toEqual(["versions"]);
});

test("a runner that can't be asked reports unknown and can answer again", async () => {
  const { system, fake, clock } = start();
  fake.power(false);
  const unknown = { unknown: "the runner didn't answer, or is too old to say it" };
  const seen = {
    ok: true,
    value: { parts: { server: { version: "0.1.0" }, runner: unknown, proxy: unknown }, schema: 38 },
  };
  expect(await system["system.about"](who, {}, request)).toMatchObject(seen);
  fake.power(true);
  expect(await system["system.about"](who, {}, request)).toMatchObject(seen);
  clock.pass(5_000);
  expect(await system["system.about"](who, {}, request)).toMatchObject({
    ok: true,
    value: { parts: { runner: { version: "1.0.0" } } },
  });
});

test("the page gets local facts immediately and is told when the runner times out", async () => {
  let calls = 0;
  const { system, ports } = start({
    versions: () => {
      calls++;
      return new Promise(() => {});
    },
  });
  const events = () => ports.store?.read((tx) => tx.events.after(0, 10));
  expect(events()).toEqual([]);
  const begin = performance.now();
  expect(await system["system.about"](who, { wait: false }, request)).toMatchObject({
    ok: true,
    value: {
      parts: { server: { version: "0.1.0" }, runner: { unknown: "asking the runner" } },
      schema: 38,
    },
  });
  expect(performance.now() - begin).toBeLessThan(500);
  expect(await system["system.about"](who, {}, request)).toMatchObject({
    ok: true,
    value: { parts: { runner: { unknown: "the runner didn't answer in time" } } },
  });
  const first = performance.now();
  expect(first - begin).toBeLessThan(3500);
  expect(events()).toMatchObject([{ is: "changed", data: { what: "system" } }]);
  expect(await system["system.about"](who, { wait: false }, request)).toMatchObject({
    ok: true,
    value: { parts: { runner: { unknown: "the runner didn't answer in time" } } },
  });
  expect(calls).toBe(1);
  expect(performance.now() - first).toBeLessThan(100);
});

test("a stranger doesn't learn the version from the status", async () => {
  const { system } = start();
  expect(await system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { version: "0.1.0" },
  });
  expect(JSON.stringify(await system["system.status"](stranger, {}, request))).not.toContain(
    "0.1.0",
  );
});
