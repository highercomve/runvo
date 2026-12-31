import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CSRF_HEADER, pathOf } from "@runvo/api";
import { id } from "@runvo/core";
import { createStore, openStore } from "@runvo/db";
import { fakeAgents, fakeBackend, fakeClock, fakeFiles, fakeLogs, fakeVault } from "@runvo/fakes";
import { makeServices } from "@runvo/services";
import { serve } from "./web";

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "runvo-export-"));
  const file = join(root, "app.db");
  const pages = join(root, "pages");
  mkdirSync(pages);
  createStore(file, undefined, 1024 * 1024);
  const store = openStore(file, undefined, 1024 * 1024);
  const clock = fakeClock(Date.UTC(2026, 10, 15));
  const files = fakeFiles();
  const backend = fakeBackend();
  const vault = fakeVault();
  const services = makeServices({
    agents: fakeAgents,
    store,
    clock,
    files,
    backend,
    logs: fakeLogs(),
    vault,
  });
  const address = "http://localhost:8080";
  const server = await serve(
    { services, store, files, pages, clock, backend },
    { listener: "local", address, port: 0, hostname: "127.0.0.1" },
  );
  const base = `http://127.0.0.1:${server.port}`;
  const setup = await fetch(base + pathOf("person.set_up"), {
    method: "POST",
    headers: { origin: address },
    body: JSON.stringify({
      input: { name: "Owner", code: services.people.setUpCode(), password: "test setup phrase" },
    }),
  });
  const cookie = setup.headers.get("set-cookie")?.split(";")[0];
  const owner = store.read((tx) => tx.table("users").find()[0]);
  if (!cookie || !owner) throw new Error("The test owner could not sign in.");
  const {
    value: { csrf },
  } = await (await fetch(base + pathOf("person.me"), { headers: { cookie } })).json();
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(base + path, { headers: { cookie, ...headers } });

  const post = (path: string, input: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: address, [CSRF_HEADER]: csrf, ...headers },
      body: JSON.stringify({ input, request: clock.newId() }),
    });
  return {
    services,
    store,
    vault,
    clock,
    get,
    post,
    root,
    actor: { user: owner.id },
    close() {
      server.stop();
      store.close();
      rmSync(root, { recursive: true });
    },
  };
}

const exportPath = (project: string | null, includeArchived = false) =>
  `${pathOf("knowledge.export")}?input=${encodeURIComponent(JSON.stringify({ project, includeArchived }))}`;

function readZip(bytes: ArrayBuffer) {
  const end = new DataView(bytes, bytes.byteLength - 22);
  expect(end.getUint32(0, true)).toBe(0x06054b50);
  const count = end.getUint16(10, true);
  let offset = end.getUint32(16, true);
  const decode = new TextDecoder();
  const files = new Map<string, string>();
  for (let n = 0; n < count; n++) {
    const central = new DataView(bytes, offset);
    if (central.getUint32(0, true) !== 0x02014b50) throw new Error("Invalid ZIP directory");
    // Debian's unzip garbles names unless the archive says that it was made on Unix.
    expect([central.getUint8(5), central.getUint32(38, true) >>> 16]).toEqual([3, 0o100644]);
    const localAt = central.getUint32(42, true);
    const local = new DataView(bytes, localAt);
    if (local.getUint32(0, true) !== 0x04034b50 || local.getUint16(8, true) !== 0)
      throw new Error("Invalid stored ZIP entry");
    const length = local.getUint16(26, true);
    const path = decode.decode(new Uint8Array(bytes, localAt + 30, length));
    expect(decode.decode(new Uint8Array(bytes, offset + 46, central.getUint16(28, true)))).toBe(
      path,
    );
    expect(files.has(path)).toBe(false);
    const data = new Uint8Array(bytes, localAt + 30 + length, local.getUint32(22, true));
    expect(Bun.hash.crc32(data)).toBe(central.getUint32(16, true));
    files.set(path, decode.decode(data));
    offset += 46 + length;
  }
  expect(offset).toBe(bytes.byteLength - 22);
  return files;
}

test("owner downloads deterministic Markdown by scope, with safe paths, sources, masking and audit", async () => {
  const app = await setup();
  try {
    const { store, clock, actor, get, post } = app;
    const project = id<"project">().parse(
      (await (await post("project.save", { name: "Docs" })).json()).value.id,
    );
    const other = id<"project">().parse(
      (await (await post("project.save", { name: "Other" })).json()).value.id,
    );
    const active = id<"knowledge">().parse(clock.newId());
    const duplicate = id<"knowledge">().parse(clock.newId());
    const retired = id<"knowledge">().parse(clock.newId());
    const rejected = id<"knowledge">().parse(clock.newId());
    const suggested = id<"knowledge">().parse(clock.newId());
    const global = id<"knowledge">().parse(clock.newId());
    const elsewhere = id<"knowledge">().parse(clock.newId());
    const putAside = id<"knowledge">().parse(clock.newId());
    const fixture = ["fixture", "mask", "value"].join("-");
    const token = ["ghp_", "a".repeat(30)].join("");
    const secret = id<"secret">().parse(clock.newId());
    store.change((tx) => {
      tx.table("secrets").add({
        id: secret,
        name: "fixture",
        version: 1,
        sealed: app.vault.seal(fixture, secret, 1),
        old: [],
        on: true,
        createdAt: clock.now(),
        createdBy: actor,
      });
      for (const [id, scope, state, title] of [
        [active, project, "in_use", "CON"],
        [duplicate, project, "in_use", "con"],
        [retired, project, "retired", "Retired note"],
        [rejected, project, "rejected", "Rejected note"],
        [suggested, project, "suggested", "Waiting note"],
        [putAside, project, "still_true", "Old finding"],
        [global, null, "in_use", "Global note 缓存"],
        [elsewhere, other, "in_use", "Outside note"],
      ] as const) {
        tx.table("knowledge_items").add({
          id,
          project_id: scope,
          state,
          kind: "finding",
          version: 1,
          created_at: clock.now(),
          topic: `C:\\../../Aux ${fixture}`,
        });
        tx.table("knowledge_versions").add({
          id: `${id}/1`,
          item_id: id,
          version: 1,
          title,
          applies_when: `test\n- State: spoof ${fixture}`,
          body: id === active ? `---\n- State: spoof\n~~~~\n${fixture} ${token}` : "Test note.",
          actor,
          created_at: clock.now(),
        });
      }
      for (const [item_id, decision, reason] of [
        [retired, "retire", "Expired"],
        [rejected, "reject", `Duplicate ${fixture}`],
      ] as const) {
        tx.table("knowledge_decisions").add({
          id: clock.newId(),
          item_id,
          version: 1,
          decision,
          actor,
          reason,
          at: clock.now(),
        });
      }
      for (const ref of [
        "https://example.test/a_(b)",
        "mailto:owner@example.test",
        "javascript:alert(1)",
        "https://user:pass@example.test/",
        `https://example.test/${fixture}`,
      ]) {
        tx.table("knowledge_sources").add({
          id: clock.newId(),
          item_id: active,
          version: 1,
          kind: "link",
          ref,
          seen_at: clock.now(),
        });
      }
    });
    const filesBefore = readdirSync(app.root);
    const path = exportPath(project);
    expect((await get(path, { cookie: "" })).status).toBe(401);
    const { key } = (
      await (await post("person.make_key", { name: "Reader", may: "read", projects: "all" })).json()
    ).value;
    expect((await get(path, { authorization: `Bearer ${key}` })).status).toBe(403);
    expect(
      (
        await post(
          "knowledge.decide",
          { decision: "approve", items: [{ id: suggested, version: 1 }] },
          { authorization: `Bearer ${key}` },
        )
      ).status,
    ).toBe(403);
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="knowledge.zip"',
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    const bytes = await response.arrayBuffer();
    clock.pass(1234);
    expect(Buffer.from(await (await get(path)).arrayBuffer()).equals(Buffer.from(bytes))).toBe(
      true,
    );
    const files = readZip(bytes);
    expect(files.size).toBe(3);
    const index = files.get("index.md");
    const paths = [...files.keys()].filter((name) => name !== "index.md");
    expect(new Set(paths.map((name) => name.toLowerCase())).size).toBe(2);
    for (const name of paths) {
      expect(name).toMatch(/^topic-[a-z0-9-]+\/con-\d+\.md$/);
      expect(index).toContain(`](${name})`);
    }
    const rendered = [...files.values()].join("\n");
    expect(rendered).toContain("- Kind: finding");
    expect(rendered).toContain("- State: In use");
    expect(rendered).toContain("2026-11-15");
    expect(rendered).toContain("<https://example.test/a_(b)>");
    expect(rendered).toContain("<mailto:owner@example.test>");
    expect(rendered).toContain("javascript\\:alert");
    expect(rendered).not.toContain("user");
    expect(rendered).not.toContain(fixture);
    expect(rendered).not.toContain(token);
    expect(rendered).toContain("\n\n~~~~~\n---\n- State: spoof\n~~~~\n");
    expect(rendered.match(/^- State: spoof/gm)?.length).toBe(1);
    const all = [
      ...readZip(await (await get(exportPath(project, true))).arrayBuffer()).values(),
    ].join("\n");
    expect(all).toContain("Retired note");
    expect(all).toContain("Rejected note");
    expect(all).toContain("Reason: Expired");
    expect(all).toContain("Reason: Duplicate");
    for (const title of ["Waiting note", "Old finding", "Global note", "Outside note", fixture])
      expect(all).not.toContain(title);
    const globals = readZip(await (await get(exportPath(null))).arrayBuffer());
    expect(globals.size).toBe(2);
    expect(globals.get("index.md")).toContain("Global note 缓存");
    expect([...globals.keys()].some((name) => name.includes("global-note-缓存-"))).toBe(true);
    expect(readdirSync(app.root)).toEqual(filesBefore);
    const audit = (await (await get(`${pathOf("system.audit")}?input=%7B%7D`)).json()).value.items;
    expect(audit).toContainEqual(
      expect.objectContaining({ action: "knowledge.export", about: project, at: clock.now() }),
    );
  } finally {
    app.close();
  }
});

test("a 5,000-entry knowledge export yields while the server answers another request", async () => {
  const app = await setup();
  try {
    app.store.change((tx) => {
      for (let i = 0; i < 5000; i++) {
        const entry = id<"knowledge">().parse(app.clock.newId());
        tx.table("knowledge_items").add({
          id: entry,
          project_id: null,
          state: "in_use",
          kind: "lesson",
          version: 1,
          created_at: app.clock.now(),
        });
        tx.table("knowledge_versions").add({
          id: `${entry}/1`,
          item_id: entry,
          version: 1,
          title: `Entry ${i}`,
          applies_when: "When building.",
          body: "A saved instruction. ".repeat(90),
          actor: app.actor,
          created_at: app.clock.now(),
        });
      }
    });
    const download = app.services.knowledge["knowledge.export"](
      { actor: app.actor, entry: "app" },
      { project: null },
      id<"request">().parse(app.clock.newId()),
    );
    const status = app.get("/api/project.list").then((r) => r.status);
    expect(await Promise.race([download.then(() => "export"), status])).toBe(200);
    const zip = await download;
    if (!zip.ok) throw new Error(zip.problems[0]?.text);
    const end = zip.value.at(-1);
    if (!end) throw new Error("The ZIP is empty");
    expect(new DataView(end.buffer).getUint16(10, true)).toBe(5001);
    app.store.change((tx) => {
      for (let i = 0; i < 5001; i++) {
        const entry = id<"knowledge">().parse(app.clock.newId());
        tx.table("knowledge_items").add({
          id: entry,
          project_id: null,
          state: "in_use",
          kind: "lesson",
          version: 1,
          created_at: app.clock.now(),
        });
        tx.table("knowledge_versions").add({
          id: `${entry}/1`,
          item_id: entry,
          version: 1,
          title: "Extra note",
          applies_when: "When building.",
          body: "Note.",
          actor: app.actor,
          created_at: app.clock.now(),
        });
      }
    });
    const tooLarge = await app.get(exportPath(null));
    expect(tooLarge.status).toBe(400);
    expect(await tooLarge.json()).toMatchObject({
      ok: false,
      problems: [{ text: expect.stringContaining("10,000 entries") }],
    });
  } finally {
    app.close();
  }
});

test("export masks text inherited from a run whose log secret version was pruned", async () => {
  const app = await setup();
  try {
    const { store, clock, actor, vault } = app;
    const run = id<"run">().parse(clock.newId());
    const execution = id<"execution">().parse(clock.newId());
    const secret = id<"secret">().parse(clock.newId());
    const item = id<"knowledge">().parse(clock.newId());
    const pruned = ["fixture", "pruned", "value"].join("-");
    const now = clock.now();
    store.change((tx) => {
      tx.table("secrets").add({
        id: secret,
        name: "fixture",
        version: 2,
        sealed: vault.seal("replacement fixture", secret, 2),
        old: [],
        on: true,
        createdAt: now,
        createdBy: actor,
      });
      tx.table("executions").add({
        id: execution,
        run,
        step: "review",
        attempt: execution,
        epoch: 1,
        generation: 1,
        position: 0,
        logOver: true,
        cleaned: true,
        begin: now,
        secretRefs: [{ id: secret, version: 1, as: "FIXTURE" }],
      });
      tx.table("knowledge_items").add({
        id: item,
        kind: "lesson",
        project_id: null,
        state: "retired",
        version: 2,
        created_at: now,
        topic: pruned,
      });
      for (const version of [1, 2]) {
        tx.table("knowledge_versions").add({
          id: `${item}/${version}`,
          item_id: item,
          version,
          title: pruned,
          applies_when: pruned,
          body: pruned,
          actor,
          created_at: now,
          ...(version === 1 && { run_id: run, step_id: "review" }),
        });
      }
      tx.table("knowledge_sources").add({
        id: clock.newId(),
        item_id: item,
        version: 2,
        kind: "link",
        ref: `https://example.test/${pruned}`,
        seen_at: now,
      });
      tx.table("knowledge_decisions").add({
        id: clock.newId(),
        item_id: item,
        version: 2,
        decision: "retire",
        actor,
        at: now,
        reason: pruned,
      });
    });
    const response = await app.get(exportPath(null, true));
    expect(response.status).toBe(200);
    const files = readZip(await response.arrayBuffer());
    expect(files.size).toBe(2);
    expect(JSON.stringify([...files])).not.toContain(pruned);
    expect([...files.values()].join("\n")).toContain("Hidden");
  } finally {
    app.close();
  }
});
