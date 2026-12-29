import { expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FOOTER, footerLine, id, type Result } from "@runvo/core";
import { createBackup, createStore, openStore, openVault, prepareRestoredStore, verifyBackup } from "@runvo/db";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs } from "@runvo/fakes";
import { makeServices } from "@runvo/services";
import { realClock } from "./clock";
import { serveHooks } from "./hooks";

const host = "127.0.0.1";
const hour = 60 * 60_000;
const subject = { id: 42, number: 7, node_id: "PR_42", title: "A change", body: "Some details" };
const alice = { id: 1, login: "alice", type: "User" };
const bob = { id: 2, login: "bob", type: "User" };
const commit = (n: number) => n.toString(16).padStart(40, "0");
const value = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.problems[0]?.text ?? "Action failed.");
  return result.value;
};

async function fixture(root: string, workspace = false) {
  let source: number | undefined = 5;
  let editor: typeof bob | null = null;
  let allowed = true;
  let tokenUser = bob;
  let userUnavailable = false;
  let repoFailure = false;
  let repositoryId = 5;
  let unnamedEditor = false;
  let lastComment = "/run build";
  let head = commit(23);
  let commentEditor: typeof alice | undefined;
  let reads = 0;
  let hold: Promise<void> | undefined;
  const authSeen: boolean[] = [];
  const github = Bun.serve({
    hostname: host,
    port: 0,
    async fetch(request) {
      reads++;
      await hold;
      authSeen.push(request.headers.has("authorization"));
      const path = new URL(request.url).pathname;
      if (path === "/api/v3/user") return userUnavailable ? new Response(null, { status: 502 }) : Response.json(tokenUser);
      if (path === "/api/v3/repos/team/repo") {
        if (repoFailure) {
          repoFailure = false;
          return new Response(null, { status: 502 });
        }
        return Response.json({ id: repositoryId });
      }
      if (path === "/api/v3/repos/team/repo/pulls/7") {
        return Response.json({ head: { ref: "feature", sha: head, repo: source ? { id: source } : null } });
      }
      if (path.endsWith("/permission") && allowed) {
        const user = path.endsWith("/alice/permission") ? alice : bob;
        return Response.json({ user, permission: user.id === 1 || !editor ? "write" : "read" });
      }
      if (path === "/api/graphql" && request.method === "POST") {
        const author = { login: alice.login, databaseId: alice.id };
        const edit = editor ? { login: editor.login, databaseId: editor.id } : null;
        const parent = { ...subject, author, editor: edit, lastEditedAt: editor || unnamedEditor ? "2026-12-28T12:00:00Z" : null, timelineItems: { nodes: [] } };
        return Response.json({
          data: {
            subject: parent,
            comment: {
              ...parent,
              body: lastComment,
              editor: commentEditor ? { login: commentEditor.login, databaseId: commentEditor.id } : null,
              lastEditedAt: commentEditor ? "2026-12-28T12:00:00.123Z" : null,
            },
          },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  const local = `http://${host}:${github.port}`;
  const address = workspace ? "https://git.example" : local;
  const db = join(root, "app.db");
  const keys = join(root, "keys");
  mkdirSync(keys, { mode: 0o700 });
  createStore(db, "github-test", 0);
  const store = openStore(db, "github-test", 0);
  const clock = { ...fakeClock(), secret: realClock.secret };
  const req = () => id<"request">().parse(clock.newId());
  const vault = value(openVault(store, keys));
  const ports = { store, clock, vault, backend: fakeBackend(), files: fakeFiles(), logs: fakeLogs(), hooksAddress: "https://runvo-hooks.example.ts.net" };
  const services = makeServices(ports);
  const opened = value(await services.people.open({ code: services.people.setUpCode(), name: "Owner", password: clock.secret() }, "local", host));
  const who = value(services.people.callerOf({ cookie: opened.cookie, write: false }, "local"));
  const visitor = { caller: who, address: host, listener: "local" as const, session: opened.cookie };
  const project = value(await services.projects["project.save"](who, { name: "Build" }, req())).id;
  const pipeline = value(
    await services.pipelines["pipeline.save"](
      who,
      {
        project,
        yaml: `version: 1
name: Build a pull request
inputs:
  pull_request: {type: number, default: 0}
  revision: {type: string}
${workspace ? `workspace: { connection: public, repo: "${address}/team/repo", ref: main }\n` : ""}steps:
  - id: build
    type: script
    image: alpine:3
    run: echo build
`,
      },
      req(),
    ),
  ).id;
  const connection = id<"secret">().parse(clock.newId());
  const access = clock.secret();
  store.change((tx) =>
    tx.table("connections").add({
      id: connection,
      kind: "github",
      name: "github",
      address,
      on: true,
      version: 1,
      old: [],
      sealed: vault.seal(access, connection, 1),
      createdAt: clock.now(),
      createdBy: who.actor,
    }),
  );
  const server = await serveHooks(services.triggers, clock, { hostname: host, port: 0 });
  const settings = { name: "GitHub builds", repository: "team/repo", connection: "github", filter: { kinds: ["pr"], actions: ["opened", "updated"] }, paths: { pull_request: "pr.number" } };
  const save = (changes: Record<string, unknown> = {}, trigger?: Parameters<(typeof services.triggers)["trigger.save"]>[1]["id"]) =>
    services.door.handle(visitor, "trigger.save", { id: trigger, pipeline, kind: "github", on: true, settings: { ...settings, ...changes } }, req()).then(value);
  const base = { repository: { id: 5, full_name: "team/repo", html_url: `${address}/team/repo` }, sender: alice };
  const pr = (n: number, action = "opened", user = alice) => ({
    ...base,
    action,
    sender: user,
    pull_request: {
      ...subject,
      html_url: `${address}/team/repo/pull/7`,
      user,
      labels: [{ name: "ready" }],
      updated_at: "2026-12-28T12:00:00Z",
      head: { ref: "feature", sha: commit(n), repo: { id: 5 } },
    },
  });
  let deliveryId = 1_000_000_000_000_000_000n;
  const nextDelivery = () => String(++deliveryId);
  const send = async (trigger: string, key: string | undefined, body: unknown, name = "pull_request", delivery = nextDelivery(), port = server.port) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const signed = createHmac("sha256", key ?? "")
      .update(payload)
      .digest("hex");
    return fetch(`http://${host}:${port}/hooks/${trigger}`, {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${signed}`, "x-github-event": name, "x-github-delivery": delivery },
      body: payload,
    });
  };
  const accept = async (...args: Parameters<typeof send>) => {
    const response = await send(...args);
    expect(response.status).toBe(202);
    expect(response.headers.get("set-cookie")).toBeNull();
    const reply: { id: string } = await response.json();
    return reply.id;
  };
  const list = () => services.door.handle(visitor, "trigger.list", { pipeline, kind: "github" }, req()).then(value);
  const row = (start: string) => store.read((tx) => tx.table("start_requests").get(start));
  return {
    server,
    github,
    services,
    store,
    ports,
    who,
    visitor,
    req,
    nextDelivery,
    setHead: (value: number) => {
      head = commit(value);
    },
    setCommentEditor: (user: typeof alice) => {
      commentEditor = user;
    },
    clock,
    root,
    pipeline,
    project,
    settings,
    save,
    pr,
    send,
    accept,
    list,
    row,
    base,
    access,
    address,
    local,
    failUser: () => {
      userUnavailable = true;
    },
    failRepoOnce: () => {
      repoFailure = true;
    },
    changeRepository: (id: number) => {
      repositoryId = id;
    },
    unnameEditor: () => {
      unnamedEditor = true;
    },
    setSource: (id: number | undefined) => {
      source = id;
    },
    setEditor: (user: typeof bob) => {
      editor = user;
    },
    setTokenUser: (user: typeof alice) => {
      tokenUser = user;
    },
    setAllowed: (value: boolean) => {
      allowed = value;
    },
    setComment: (value: string) => {
      lastComment = value;
    },
    setHold: (value: Promise<void>) => {
      hold = value;
    },
    reads: () => reads,
    authSeen,
    dispatch: services.triggers.dispatchGitHub,
    runs: () => store.read((tx) => tx.table("runs").find()),
  };
}

async function use(work: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, workspace = false) {
  const root = mkdtempSync(join(tmpdir(), "runvo-github-"));
  try {
    const f = await fixture(root, workspace);
    try {
      await work(f);
    } finally {
      f.server.stop();
      f.github.stop(true);
      f.store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("GitHub shows a secret once, verifies raw bytes, records a ping and replaces the secret", () =>
  use(async (f) => {
    const trigger = await f.save();
    expect(!!trigger.credential).toBe(true);
    expect(trigger.address).toBe(`https://runvo-hooks.example.ts.net/hooks/${trigger.id}`);
    expect((await f.list()).items[0]?.credential).toBeUndefined();
    const delivery = f.nextDelivery();
    const ping = await f.accept(trigger.id, trigger.credential, f.base, "ping", delivery);
    expect(f.row(ping)?.state).toBe("pending");
    await f.dispatch(ping);
    expect((await f.list()).items[0]).toMatchObject({ connected: true, calls: [{ reason: "Connected." }] });
    const rotated = await f.save({ rotate: true }, trigger.id);
    expect(!!rotated.credential && rotated.credential !== trigger.credential).toBe(true);
    const missing = await f.send(f.clock.newId(), rotated.credential, f.pr(1));
    const old = await f.send(trigger.id, trigger.credential, f.pr(1));
    expect(old.status).toBe(missing.status);
    expect(await old.text()).toBe(await missing.text());

    const body = JSON.stringify(f.pr(1));
    const signature = createHmac("sha256", rotated.credential ?? "")
      .update(body)
      .digest("hex");
    const tampered = await fetch(`http://${host}:${f.server.port}/hooks/${trigger.id}`, {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${signature}`, "x-github-event": "pull_request", "x-github-delivery": f.nextDelivery() },
      body: `${body} `,
    });
    expect(tampered.status).toBe(401);
    expect(f.reads()).toBe(0);
    expect((await f.list()).items[0]?.connected).toBe(false);
    const event = await f.accept(trigger.id, rotated.credential, f.pr(1));
    expect((await f.list()).items[0]?.connected).toBe(true);
    await f.dispatch(event);
    const rotatedAgain = await f.save({ rotate: true }, trigger.id);
    expect(await f.accept(trigger.id, rotatedAgain.credential, f.base, "ping", delivery)).toBe(ping);
    expect((await f.list()).items[0]?.connected).toBe(true);
  }));

test("the saved job dispatches once for the same delivery and the same PR commit", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["pr"], branches: ["feat*"], labels: ["ready"], authors: [1] } });
    const delivery = f.nextDelivery();
    const first = await f.accept(t.id, t.credential, f.pr(1), "pull_request", delivery);
    const repeated = await f.accept(t.id, t.credential, f.pr(1), "pull_request", delivery);
    const synchronize = await f.accept(t.id, t.credential, f.pr(1, "synchronize"));
    const next = await f.accept(t.id, t.credential, f.pr(2, "synchronize"));
    const newer = await f.accept(t.id, t.credential, f.pr(3, "synchronize"));
    expect(repeated).toBe(first);
    const jobs = f.store.change((tx) => {
      const taken = [];
      let item = tx.jobs.take(f.clock.now(), 60);
      while (item) {
        if (item.job.do === "github_dispatch") taken.push(item.job.start);
        tx.jobs.done(item.id, item.lease);
        item = tx.jobs.take(f.clock.now(), 60);
      }
      return taken;
    });
    expect(jobs.sort()).toEqual([first, synchronize, next, newer].sort());
    for (const job of [first, synchronize, next, newer]) await f.dispatch(job);
    expect(f.row(synchronize)).toMatchObject({ state: "skipped", problem: "This pull request commit or event already started or is being checked." });
    expect(f.runs()).toHaveLength(3);
    expect(f.row(first)).toMatchObject({ state: "started", inputs: { pull_request: 7 }, githubEvent: "Pull request opened · PR #7" });
    expect(f.authSeen.every(Boolean)).toBe(true);
  }));

test("an event of another repository, or one that a filter doesn't name, starts nothing", () =>
  use(async (f) => {
    const event = f.pr(1);
    const cases: [Record<string, unknown>, unknown, "held" | "skipped"][] = [
      [{ filter: { kinds: ["pr"], labels: ["urgent"] } }, event, "skipped"],
      [{ filter: { kinds: ["pr"], authors: [2] } }, event, "skipped"],
      [{ filter: { kinds: ["pr"], branches: ["release"] } }, event, "skipped"],
      [{ filter: { kinds: ["pr"], actions: ["closed"] } }, event, "skipped"],
      [{}, { ...event, repository: { id: 6, full_name: "team/other", html_url: `${f.address}/team/other` } }, "held"],
    ];
    for (const [settings, body, state] of cases) {
      const t = await f.save(settings);
      const start = await f.accept(t.id, t.credential, body);
      await f.dispatch(start);
      expect(f.row(start)?.state).toBe(state);
    }
    expect(f.reads()).toBe(0);
    expect(f.runs()).toHaveLength(0);
  }));

test("a PR opened by Runvo's pipeline through a shared human account starts with unmapped text and respects the branch brake", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const t = await f.save();
    const ids = [];
    for (let n = 1; n <= 4; n++) {
      const start = await f.accept(t.id, t.credential, f.pr(n, n === 1 ? "opened" : "synchronize"));
      await f.dispatch(start);
      ids.push(start);
    }
    expect(f.runs()).toHaveLength(3);
    expect(f.row(ids[0] ?? "")?.origin.text).toEqual([]);
    expect(f.row(ids[3] ?? "")).toMatchObject({ state: "held", reason: "Three runs already started on this branch in the last hour." });
    value(await f.services.starts["start.release"](f.who, { ids: [ids[3] ?? ""], start: true }, f.req()));
    await f.dispatch(ids[3] ?? "");
    expect(f.runs()).toHaveLength(4);
    f.clock.pass(hour + 1);
    const later = await f.accept(t.id, t.credential, f.pr(5, "synchronize"));
    await f.dispatch(later);
    expect(f.runs()).toHaveLength(5);
  }));

test("the provider's source repository wins, and a fork can only be discarded", () =>
  use(async (f) => {
    const t = await f.save();
    f.setSource(9);
    const start = await f.accept(t.id, t.credential, f.pr(1));
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({ state: "held", reason: "This pull request is from a fork." });
    const release = (startIt: boolean) => f.services.starts["start.release"](f.who, { ids: [start], start: startIt }, f.req());
    expect((await release(true)).ok).toBe(false);
    expect((await release(false)).ok).toBe(true);
    expect(f.row(start)).toMatchObject({ state: "refused", problem: "Discarded." });
    expect(f.runs()).toHaveLength(0);
  }));

test("a comment uses the provider's branch and commit and honors comment and author filters", () =>
  use(async (f) => {
    const t = await f.save({
      filter: { kinds: ["comment"], branches: ["feat*"], labels: ["ready"], authors: [1], commentBeginsWith: "/run" },
      paths: { pull_request: "pr.number", revision: "commit" },
    });
    const comment = (body: string, number: number) => ({
      ...f.base,
      action: "created",
      issue: { ...subject, user: alice, labels: [{ name: "ready" }], html_url: `${f.base.repository.html_url}/issues/7`, pull_request: { html_url: `${f.base.repository.html_url}/pull/7` } },
      comment: { id: number, node_id: "IC_12", user: alice, body },
    });
    const start = await f.accept(t.id, t.credential, comment("/run build", 12), "issue_comment");
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({ state: "started", inputs: { pull_request: 7, revision: commit(23) } });
    f.setComment("/runner build");
    const skipped = await f.accept(t.id, t.credential, comment("/runner build", 13), "issue_comment");
    await f.dispatch(skipped);
    expect(f.row(skipped)?.state).toBe("skipped");
  }));

test("an editor without write access and missing provider answers never start a run", () =>
  use(async (f) => {
    const t = await f.save();
    f.setEditor(bob);
    const edited = await f.accept(t.id, t.credential, f.pr(2, "synchronize"));
    await f.dispatch(edited);
    expect(f.row(edited)?.state).toBe("held");
    f.setAllowed(false);
    const unknown = await f.accept(t.id, t.credential, f.pr(3, "synchronize"));
    await f.dispatch(unknown);
    expect(f.row(unknown)?.state).toBe("held");
    expect(f.runs()).toHaveLength(0);
  }));

test("pause holds at receipt and Stop everything fences an in-flight GitHub check", () =>
  use(async (f) => {
    const t = await f.save();
    const pause = (on: boolean) => f.services.system["system.pause"](f.who, { on, project: f.project }, f.req());
    value(await pause(true));
    const held = await f.accept(t.id, t.credential, f.pr(1));
    f.clock.pass(10);
    value(await pause(false));
    await f.dispatch(held);
    expect(f.reads()).toBe(0);
    expect(f.row(held)).toMatchObject({ state: "held", reason: "Runvo was paused." });
    value(await f.services.starts["start.release"](f.who, { ids: [held], start: true }, f.req()));
    await f.dispatch(held);
    expect(f.row(held)?.state).toBe("started");

    const pending = await f.accept(t.id, t.credential, f.pr(2, "synchronize"));
    const gate = Promise.withResolvers<void>();
    f.setHold(gate.promise);
    const dispatching = f.dispatch(pending);
    try {
      value(await f.services.system["system.stop_everything"](f.who, {}, f.req()));
    } finally {
      gate.resolve();
      await dispatching;
    }
    expect(f.row(pending)).toMatchObject({ state: "refused", problem: "Stopped." });
    expect(f.runs()).toHaveLength(1);
    await f.services.system.lock("Locked for the test.");
    expect((await f.send(t.id, t.credential, f.pr(3))).status).toBe(401);
  }));

test("saved GitHub deliveries contain no credentials, expire and are disabled on restore", () =>
  use(async (f) => {
    const t = await f.save();
    const pr = f.pr(1);
    const start = await f.accept(t.id, t.credential, { ...pr, pull_request: { ...pr.pull_request, node_id: f.access } });
    expect(f.store.read((tx) => tx.table("trigger_events").get(start))).toMatchObject({ problem: "The event contains a credential and cannot be saved." });
    const pending = await f.accept(t.id, t.credential, f.pr(2, "synchronize"));
    const rows = f.store.read((tx) => JSON.stringify([tx.table("trigger_events").find(), tx.table("audit").find(), tx.table("requests").find()]));
    expect(rows.includes(f.access) || rows.includes(t.credential ?? "")).toBe(false);
    expect(rows.includes(subject.body)).toBe(false);
    f.clock.pass(14 * 24 * hour);
    f.services.triggers.expireGitHub(start);
    expect(f.store.read((tx) => tx.table("trigger_events").get(start))).toBeUndefined();
    expect(f.row(start)?.state).toBe("refused");

    f.store.change((tx) => tx.table("confirmed_texts").add({ id: "old confirmation", project: f.project, fingerprint: "a".repeat(64) }));
    const files = join(f.root, "files");
    const logs = join(f.root, "logs");
    mkdirSync(files);
    mkdirSync(logs);
    const backup = join(f.root, "backup.rvb");
    await createBackup({ to: backup, snapshot: (to) => f.store.snapshot(to), filesDir: files, logsDir: logs, hooksEnabled: true });
    const copy = join(f.root, "copy");
    const { manifest } = value(verifyBackup(backup, { allowUnsealed: true, extractTo: copy }));
    expect(manifest.hooksEnabled).toBe(true);
    const database = join(copy, "app", "app.db");
    const keysDir = join(f.root, "new-keys");
    value(prepareRestoredStore({ database, installation: "restored", keysDir, manifest, now: f.clock.now() }));
    const store = openStore(database, "restored", 0);
    const restored = makeServices({ ...f.ports, store, vault: value(openVault(store, keysDir)), publicHooksAddress: () => undefined });
    const server = await serveHooks(restored.triggers, f.clock, { hostname: host, port: 0 });
    try {
      const list = value(await restored.triggers["trigger.list"](f.who, { pipeline: f.pipeline, kind: "github" }, f.req()));
      expect(list.items[0]).toMatchObject({ id: t.id, on: false, connected: false, settings: t.settings });
      expect(list.items[0]?.address).toBeUndefined();
      expect(store.read((tx) => tx.table("start_requests").get(pending)?.state)).toBe("refused");
      expect(store.read((tx) => tx.table("confirmed_texts").find())).toEqual([]);
      expect((await f.send(t.id, t.credential, f.pr(3), "pull_request", f.nextDelivery(), server.port)).status).toBe(401);
      expect((await restored.triggers["trigger.switch"](f.who, { id: t.id, on: true }, f.req())).ok).toBe(false);
    } finally {
      server.stop();
      store.close();
    }
  }));

test("only the configured Funnel peer can supply the sender address", async () => {
  const clock = fakeClock();
  const address = id<"trigger">().parse(clock.newId());
  for (const { trusted, chain } of [
    { trusted: false, chain: false },
    { trusted: true, chain: false },
    { trusted: true, chain: true },
  ]) {
    const server = await serveHooks({ hasHttp: () => true, http: () => undefined }, clock, { hostname: host, port: 0, funnelPeer: () => trusted });
    try {
      const url = `http://${host}:${server.port}`;
      for (let i = 1; i <= 121; i++) {
        const forwarded = chain ? `192.0.2.${i}, 192.0.2.250` : `192.0.2.${i}`;
        const response = await fetch(`${url}/hooks/${address}`, { method: "POST", headers: { "x-forwarded-for": forwarded, "tailscale-funnel-request": "?1" }, body: "{}" });
        expect(response.status).toBe(i === 121 && (!trusted || chain) ? 429 : 401);
        await response.text();
      }
      for (const path of ["/", "/api", "/api/person.me"]) {
        expect((await fetch(url + path, { method: "POST", headers: { "x-forwarded-for": "192.0.2.121" } })).status).toBe(404);
      }
    } finally {
      server.stop();
    }
  }
});

test("the running worker dispatches a saved GitHub event", () =>
  use(async (f) => {
    const t = await f.save();
    const start = await f.accept(t.id, t.credential, f.pr(1));
    const worker = f.services.runs.work();
    try {
      for (let i = 0; i < 50 && f.row(start)?.state === "pending"; i++) {
        f.clock.pass(500);
        await Bun.sleep(2);
      }
      expect(f.row(start)?.state).toBe("started");
      expect(f.runs()).toHaveLength(1);
    } finally {
      await worker.stop();
    }
  }));

type Fixture = Awaited<ReturnType<typeof fixture>>;

function issue(f: Fixture, pull = false) {
  return {
    ...subject,
    user: alice,
    html_url: `${f.base.repository.html_url}/issues/7`,
    ...(pull && { pull_request: { html_url: `${f.base.repository.html_url}/pull/7` } }),
  };
}

function comment(f: Fixture, body: string, pull = false) {
  return { ...f.base, action: "created", issue: issue(f, pull), comment: { id: 12, node_id: "IC_12", user: alice, body } };
}

const release = (f: Fixture, ...ids: string[]) => f.services.starts["start.release"](f.who, { ids, start: true }, f.req());

test("a skipped delivery leaves the commit available and concurrent matches claim it once", () =>
  use(async (f) => {
    const pushes = await f.save({ filter: { kinds: ["push"], branches: ["release"] }, paths: {} });
    const push = (branch: string) => ({ ...f.base, ref: `refs/heads/${branch}`, after: commit(10) });
    const main = await f.accept(pushes.id, pushes.credential, push("main"), "push");
    await f.dispatch(main);
    expect(f.row(main)?.state).toBe("skipped");
    const first = await f.accept(pushes.id, pushes.credential, push("release"), "push");
    const repeated = await f.accept(pushes.id, pushes.credential, push("release"), "push");
    await Promise.all([f.dispatch(first), f.dispatch(repeated)]);
    expect([f.row(first)?.state, f.row(repeated)?.state].sort()).toEqual(["skipped", "started"]);

    const prs = await f.save({ filter: { kinds: ["pr"], actions: ["reopened"] } });
    const opened = await f.accept(prs.id, prs.credential, f.pr(1));
    await f.dispatch(opened);
    expect(f.row(opened)?.state).toBe("skipped");
    const reopened = await f.accept(prs.id, prs.credential, f.pr(1, "reopened"));
    await f.dispatch(reopened);
    expect(f.row(reopened)?.state).toBe("started");
  }));

test("a second delivery of the same comment matches its object key", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const body = comment(f, "/run build");
    const first = await f.accept(t.id, t.credential, body, "issue_comment");
    const second = await f.accept(t.id, t.credential, body, "issue_comment");
    await f.dispatch(first);
    await f.dispatch(second);
    expect(f.row(first)?.state).toBe("started");
    expect(f.row(second)).toMatchObject({ state: "skipped", problem: "This pull request commit or event already started or is being checked." });
  }));

test("a failed account lookup cannot let a shared account start a comment", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const t = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const body = comment(f, "/run build");
    const shared = await f.accept(t.id, t.credential, body, "issue_comment");
    await f.dispatch(shared);
    expect(f.row(shared)?.reason).toBe("Text from an account shared with Runvo needs confirmation.");
    f.failUser();
    const start = await f.accept(t.id, t.credential, body, "issue_comment");
    await f.dispatch(start);
    f.clock.pass(10_000);
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({ state: "held", reason: "GitHub did not identify the connected account." });
    expect(f.runs()).toHaveLength(0);
  }));

test("a GitHub Enterprise event uses shared tool accounts from its host", () =>
  use(async (f) => {
    f.store.change((tx) => tx.table("tool_accounts").add({ id: "gh/1", account: "alice", host }));
    const t = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const start = await f.accept(t.id, t.credential, comment(f, "/run build"), "issue_comment");
    await f.dispatch(start);
    expect(f.row(start)?.reason).toBe("Text from an account shared with Runvo needs confirmation.");
  }));

test("a temporary repository failure retries the saved event without another delivery", () =>
  use(async (f) => {
    const t = await f.save();
    const start = await f.accept(t.id, t.credential, f.pr(1));
    await f.dispatch(start);
    const pending = await f.accept(t.id, t.credential, f.pr(2, "synchronize"));
    f.failRepoOnce();
    await f.dispatch(pending);
    expect(f.row(pending)).toMatchObject({ state: "pending", reason: "GitHub did not verify this repository." });
    f.clock.pass(10_000);
    const jobs = f.store.change((tx) => {
      const keys = [];
      for (let job = tx.jobs.take(f.clock.now(), 60); job; job = tx.jobs.take(f.clock.now(), 60)) {
        keys.push(job.key);
        tx.jobs.done(job.id, job.lease);
      }
      return keys;
    });
    expect(jobs).toContain(`github_retry:${pending}`);
    await f.dispatch(pending);
    expect(f.row(pending)?.state).toBe("started");
  }));

test("a paused PR comment can be released after an edit and switch, with fork detection deferred to release", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["comment"] }, paths: { revision: "commit" } });
    const pause = (on: boolean) => f.services.system["system.pause"](f.who, { on, project: f.project }, f.req());
    value(await pause(true));
    const body = comment(f, "/run build", true);
    const same = await f.accept(t.id, t.credential, body, "issue_comment");
    const fork = await f.accept(t.id, t.credential, { ...body, comment: { ...body.comment, id: 13 } }, "issue_comment");
    await f.dispatch(same);
    await f.dispatch(fork);
    expect(f.reads()).toBe(0);
    expect(f.row(fork)?.reason).toBe("Runvo was paused.");
    await f.save({ name: "Edited", filter: { kinds: ["comment"] }, paths: { revision: "commit" } }, t.id);
    const toggle = (on: boolean) => f.services.triggers["trigger.switch"](f.who, { id: t.id, on }, f.req());
    value(await toggle(false));
    expect((await release(f, same)).ok).toBe(false);
    value(await toggle(true));
    value(await pause(false));
    value(await release(f, same));
    await f.dispatch(same);
    expect(f.row(same)).toMatchObject({ state: "started", inputs: { revision: commit(23) } });
    f.setSource(9);
    value(await release(f, fork));
    await f.dispatch(fork);
    expect(f.row(fork)?.reason).toBe("This pull request is from a fork.");
    expect((await release(f, fork)).ok).toBe(false);
  }));

test("owner releases during a pause do not count toward the automatic branch brake", () =>
  use(async (f) => {
    const t = await f.save();
    value(await f.services.system["system.pause"](f.who, { on: true, project: f.project }, f.req()));
    const pending = [];
    for (let n = 1; n <= 4; n++) {
      const start = await f.accept(t.id, t.credential, f.pr(n, "synchronize"));
      await f.dispatch(start);
      pending.push(start);
    }
    value(await release(f, ...pending));
    for (const start of pending) await f.dispatch(start);
    expect(f.runs()).toHaveLength(4);
    value(await f.services.system["system.pause"](f.who, { on: false, project: f.project }, f.req()));
    const automatic = await f.accept(t.id, t.credential, f.pr(5, "synchronize"));
    await f.dispatch(automatic);
    expect(f.row(automatic)?.state).toBe("started");
  }));

test("mapped credentials, a missing last editor and a Runvo footer each prevent a start", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["comment", "pr"] }, paths: { revision: "comment.text" } });
    const content = `Review this ${f.access}`;
    f.setComment(content);
    const masked = await f.accept(t.id, t.credential, comment(f, content), "issue_comment");
    await f.dispatch(masked);
    expect(f.row(masked)).toMatchObject({ state: "held", reason: "A mapped input contains a credential.", inputs: {} });
    expect(f.store.read((tx) => tx.table("start_requests").find()).some((row) => JSON.stringify(row).includes(f.access))).toBe(false);

    value(await f.services.projects["project.footer.save"](f.who, { project: f.project, ...DEFAULT_FOOTER, comments: true }, f.req()));
    const written = `A reply\n${footerLine(DEFAULT_FOOTER.template, { pipeline: "Review", step: "report", run: "7f3a" })}`;
    f.setComment(written);
    const marked = await f.accept(t.id, t.credential, comment(f, written), "issue_comment");
    await f.dispatch(marked);
    expect(f.row(marked)).toMatchObject({ state: "skipped", reason: "This event's text ends with a Runvo footer." });

    f.unnameEditor();
    const edited = await f.accept(t.id, t.credential, f.pr(1, "synchronize"));
    await f.dispatch(edited);
    expect(f.row(edited)).toMatchObject({ state: "held", reason: "GitHub did not identify the last editor." });
    expect(f.runs()).toHaveLength(0);
  }));

test("issue events use the fixed ref, PRs use the exact commit, and repository trust survives only for the approved identity", () =>
  use(async (f) => {
    const originalFetch = fetch;
    const localFetch = Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => originalFetch(String(input).replace(f.address, f.local), init), {
      preconnect: originalFetch.preconnect,
    });
    const redirect = spyOn(globalThis, "fetch").mockImplementation(localFetch);
    try {
      const repo = f.base.repository.html_url;
      const saveTrust = () => f.services.projects["project.trusted_repos.set"](f.who, { project: f.project, repos: [repo] }, f.req());
      const t = await f.save({ filter: { kinds: ["issue", "comment", "pr"] }, paths: {} });
      f.store.change((tx) => tx.table("settings").add({ id: `trusted_repos:${f.project}`, value: [repo] }));
      const legacy = await f.accept(t.id, t.credential, f.pr(3, "synchronize"));
      await f.dispatch(legacy);
      await f.services.starts.check(legacy);
      expect(f.row(legacy)).toMatchObject({ state: "held", reason: expect.stringContaining("trusted") });
      value(await saveTrust());
      const refs: (string | undefined)[] = [];
      const launch = f.ports.backend.launch;
      f.ports.backend.launch = async (spec) => {
        if (spec.kind === "source_check") refs.push(spec.env.RUNVO_GIT_REF);
        return launch(spec);
      };
      const opened = await f.accept(t.id, t.credential, { ...f.base, action: "opened", issue: issue(f) }, "issues");
      const replied = await f.accept(t.id, t.credential, comment(f, "/run build"), "issue_comment");
      const pr = await f.accept(t.id, t.credential, f.pr(11));
      for (const start of [opened, replied, pr]) {
        await f.dispatch(start);
        expect(f.row(start)?.state).toBe("checking");
        await f.services.starts.check(start);
      }
      expect(refs).toEqual(["main", "main", commit(11)]);

      const raced = await f.accept(t.id, t.credential, f.pr(13, "synchronize"));
      await f.dispatch(raced);
      expect(f.row(raced)?.state).toBe("checking");
      f.changeRepository(9);
      await f.services.starts.check(raced);
      expect(f.row(raced)).toMatchObject({ state: "held", reason: "GitHub did not verify the trusted repository." });
      f.setSource(9);
      value(await saveTrust());
      const replacement = await f.accept(t.id, t.credential, { ...f.pr(12), repository: { ...f.base.repository, id: 9 } });
      await f.dispatch(replacement);
      await f.services.starts.check(replacement);
      expect(f.row(replacement)).toMatchObject({ state: "held" });
      expect(refs).toHaveLength(3);
    } finally {
      redirect.mockRestore();
    }
  }, true));

test("GitHub text approval is fetched on open and used once, and unchanged subject text carries across comments", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const send = (number: number, body: string, suffix: string) =>
      f.accept(
        trigger.id,
        trigger.credential,
        { ...comment(f, body), comment: { ...comment(f, body).comment, id: number, updated_at: "2026-12-28T12:00:00.123Z" } },
        "issue_comment",
        `123456789012345678${suffix}`,
      );
    const call = f.services.door.handle;
    const open = (id: string) => call(f.visitor, "trigger.text_review", { id }, f.req()).then(value);
    const answer = (id: string, basis: string | undefined) => call(f.visitor, "trigger.decide_text", { id, basis }, f.req());
    const content = `<b>Whole text</b> ${"x".repeat(700)}\u202E`;
    f.setComment(content);
    const first = await send(12, content, "1");
    await f.dispatch(first);
    const before = f.reads();
    const inbox = value(await call(f.visitor, "inbox.list", {}, f.req()));
    expect(inbox.textReviews?.map(({ id }) => id)).toEqual([first]);
    expect(JSON.stringify(inbox)).not.toContain(content);
    expect(f.reads()).toBe(before);
    expect((await f.list()).items[0]?.calls).toContainEqual(expect.objectContaining({ id: first, textReview: true, canStart: false }));
    expect((await release(f, first)).ok).toBe(false);
    const card = await open(first);
    expect(card.texts).toHaveLength(3);
    expect(card.texts.at(-1)).toEqual({ name: "comment", author: "alice (#1)", editor: null, value: content });
    expect(card.original?.endsWith("/issues/7#issuecomment-12")).toBe(true);
    expect(f.reads()).toBeGreaterThan(before);
    expect(f.authSeen.every(Boolean)).toBe(true);
    expect(card.basis).toBeDefined();
    expect(f.store.read((tx) => JSON.stringify(tx.table("requests").find()))).not.toContain(content);

    const [left, right, repeated] = await Promise.all([answer(first, card.basis), answer(first, card.basis), send(12, content, "1")]);
    expect([left.ok, right.ok].filter(Boolean)).toHaveLength(1);
    expect(repeated).toBe(first);
    await f.dispatch(repeated);
    expect(f.runs()).toHaveLength(1);
    const audit = value(await call(f.visitor, "system.audit", {}, f.req()));
    expect(audit.items).toContainEqual(expect.objectContaining({ action: "trigger.decide_text", about: card.original }));
    expect(f.store.read((tx) => JSON.stringify(tx.table("confirmed_texts").find()))).not.toContain(content);

    f.setComment("Second comment");
    const second = await send(13, "Second comment", "2");
    await f.dispatch(second);
    expect((await open(second)).texts.map(({ name }) => name)).toEqual(["comment"]);
    value(await answer(second, undefined));
    expect(f.runs()).toHaveLength(1);
  }));

test("GitHub rechecks text, the last editor, PR head and pipeline version before honoring a tap", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const start = await f.accept(trigger.id, trigger.credential, comment(f, "/run build", true), "issue_comment", "2222222222222222222");
    await f.dispatch(start);
    const open = () => f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()).then(value);
    const rejectChange = async (change: () => void | Promise<void>) => {
      const { basis } = await open();
      expect(basis).toBeDefined();
      await change();
      const result = await f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis }, f.req());
      expect(result).toMatchObject({ ok: false, problems: [expect.objectContaining({ code: "changed_meanwhile" })] });
      expect(f.runs()).toHaveLength(0);
    };
    await rejectChange(() => f.setComment("Changed text"));
    expect((await open()).texts.at(-1)?.value).toBe("Changed text");
    await rejectChange(() => f.setCommentEditor(alice));
    expect((await open()).texts.at(-1)?.editor).toBe("alice (#1)");
    await rejectChange(() => f.setHead(24));
    await rejectChange(async () => {
      const saved = f.store.read((tx) => tx.table("pipeline_versions").get(`${f.pipeline}/1`));
      if (!saved) throw new Error("Pipeline missing.");
      value(await f.services.pipelines["pipeline.save"](f.who, { id: f.pipeline, project: f.project, basedOn: 1, yaml: saved.yaml.replace("echo build", "echo review") }, f.req()));
    });
    f.failRepoOnce();
    expect(await open()).toMatchObject({ reason: "Runvo could not reach GitHub. Try again." });
    const latest = await open();
    expect(latest).toMatchObject({ commit: commit(24), pipelineVersion: 2 });
    expect(latest.basis).toBeDefined();
    f.clock.pass(14 * 24 * 60 * 60_000);
    expect(await f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis: latest.basis }, f.req())).toMatchObject({ ok: false });
    expect(value(await f.services.door.handle(f.visitor, "inbox.list", {}, f.req())).textReviews ?? []).toEqual([]);
  }));

test("GitHub labels always need a tap and a footer added before the tap still skips the event", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    value(await f.services.projects["project.footer.save"](f.who, { project: f.project, ...DEFAULT_FOOTER }, f.req()));
    const trigger = await f.save({ filter: { kinds: ["label", "comment"] }, paths: {} });
    const open = (id: string) => f.services.door.handle(f.visitor, "trigger.text_review", { id }, f.req()).then(value);
    const decide = (id: string, basis: string | undefined) => f.services.door.handle(f.visitor, "trigger.decide_text", { id, basis }, f.req());
    for (const name of ["ready", "build"]) {
      const payload = { ...f.pr(23, "labeled"), label: { name } };
      const start = await f.accept(trigger.id, trigger.credential, payload);
      await f.dispatch(start);
      const card = await open(start);
      expect(card.texts.map(({ name }) => name)).toEqual(["title", "body"]);
      expect(card.basis).toBeDefined();
      value(await decide(start, card.basis));
    }
    const start = await f.accept(trigger.id, trigger.credential, comment(f, "/run build"), "issue_comment");
    await f.dispatch(start);
    const card = await open(start);
    const footer = footerLine(DEFAULT_FOOTER.template, { pipeline: "Demo", step: "post", run: "abc" });
    f.setComment(`Changed\n${footer}`);
    expect(await decide(start, card.basis)).toMatchObject({ ok: false });
    expect(f.row(start)).toMatchObject({ state: "skipped" });
    expect(f.runs()).toHaveLength(2);
  }));

test("GitHub checks repository ancestry before offering text approval and deletes confirmations with the project", () =>
  use(async (f) => {
    const originalFetch = fetch;
    const localFetch = Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => originalFetch(String(input).replace(f.address, f.local), init), {
      preconnect: originalFetch.preconnect,
    });
    const redirect = spyOn(globalThis, "fetch").mockImplementation(localFetch);
    try {
      f.setTokenUser(alice);
      const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
      const send = (id: number) => {
        const body = comment(f, "/run build", true);
        return f.accept(trigger.id, trigger.credential, { ...body, comment: { ...body.comment, id } }, "issue_comment");
      };
      const open = (id: string) => f.services.door.handle(f.visitor, "trigger.text_review", { id }, f.req()).then(value);
      const unlisted = await send(11);
      await f.dispatch(unlisted);
      expect(await open(unlisted)).toMatchObject({ reason: "The repository isn't on the project's trusted list." });
      expect((await open(unlisted)).basis).toBeUndefined();
      value(await f.services.projects["project.trusted_repos.set"](f.who, { project: f.project, repos: [f.base.repository.html_url] }, f.req()));

      let onBranch = false;
      const backend = f.ports.backend;
      const launch = backend.launch;
      backend.launch = async (spec) => {
        const result = await launch(spec);
        if (spec.kind === "source_check") {
          backend.say(spec.execution, JSON.stringify({ commit: commit(23), onBranch }));
          backend.end(spec.execution, { success: true });
        } else if (spec.kind === "checkout") backend.end(spec.execution, { success: true });
        return result;
      };
      const off = await send(12);
      await f.dispatch(off);
      expect((await open(off)).basis).toBeUndefined();
      await f.services.starts.check(off);
      await f.services.starts.check(off);
      expect(await open(off)).toMatchObject({ reason: "The commit isn't on any branch of the repository." });
      expect((await open(off)).basis).toBeUndefined();

      const on = await send(13);
      onBranch = true;
      await f.dispatch(on);
      await f.services.starts.check(on);
      await f.services.starts.check(on);
      const card = await open(on);
      expect(card.basis).toBeDefined();
      expect(f.runs()).toHaveLength(0);
      value(await f.services.door.handle(f.visitor, "trigger.decide_text", { id: on, basis: card.basis }, f.req()));
      expect(f.store.read((tx) => tx.table("confirmed_texts").find({ project: f.project }))).toHaveLength(0);
      await f.services.starts.check(on);
      await f.services.starts.check(on);
      await f.services.starts.check(on);
      f.setComment("Changed while checking out the code");
      await f.services.starts.check(on);
      expect(f.runs()).toHaveLength(0);
      expect((await open(on)).texts.at(-1)?.value).toBe("Changed while checking out the code");
      await f.services.starts.check(on);
      await f.services.starts.check(on);
      const updated = await open(on);
      expect(updated.basis).toBeDefined();
      value(await f.services.door.handle(f.visitor, "trigger.decide_text", { id: on, basis: updated.basis }, f.req()));
      for (let i = 0; i < 4; i++) await f.services.starts.check(on);
      expect(f.runs()).toHaveLength(1);
      expect(f.store.read((tx) => tx.table("confirmed_texts").find({ project: f.project }))).toHaveLength(3);
      const run = f.runs()[0];
      if (!run) throw new Error("Run missing.");
      const getRun = value(await f.services.door.handle(f.visitor, "run.get", { id: run.id }, f.req()));
      value(await f.services.door.handle(f.visitor, "run.press", { id: run.id, button: "stop_run", basis: getRun.basis }, f.req()));
      value(await f.services.projects["project.delete"](f.who, { id: f.project }, f.req()));
      expect(f.store.read((tx) => tx.table("confirmed_texts").find({ project: f.project }))).toEqual([]);
    } finally {
      redirect.mockRestore();
    }
  }, true));

test("GitHub shared PR text approval still applies the automatic branch brake", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({ filter: { kinds: ["push", "pr"] }, paths: { revision: "pr.title" } });
    for (const n of [10, 11, 12]) {
      const start = await f.accept(trigger.id, trigger.credential, { ...f.base, ref: "refs/heads/feature", after: commit(n) }, "push");
      await f.dispatch(start);
    }
    expect(f.runs()).toHaveLength(3);
    const start = await f.accept(trigger.id, trigger.credential, f.pr(23));
    await f.dispatch(start);
    const open = () => f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()).then(value);
    expect(await open()).toMatchObject({ reason: "Three runs already started on this branch in the last hour." });
    expect((await open()).basis).toBeUndefined();
    f.clock.pass(hour + 1);
    const card = await open();
    expect(card.basis).toBeDefined();
    value(await f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis: card.basis }, f.req()));
    expect(f.runs()).toHaveLength(4);
  }));

test("a recovered GitHub comment uses the same Inbox review and a live redelivery cannot start it twice", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const body = comment(f, "/run build");
    const delivery = "3333333333333333333";
    const start = await f.services.triggers.repository(
      "github",
      trigger.id,
      { "x-github-event": "issue_comment", "x-github-delivery": delivery },
      new TextEncoder().encode(JSON.stringify(body)),
      (proof) => proof === trigger.credential,
      true,
    );
    if (!start) throw new Error("Recovered delivery was not saved.");
    await f.dispatch(start);
    expect(f.runs()).toHaveLength(0);
    const card = value(await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()));
    expect(card.basis).toBeDefined();
    const [decision, repeated] = await Promise.all([
      f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis: card.basis }, f.req()),
      f.accept(trigger.id, trigger.credential, body, "issue_comment", delivery),
    ]);
    value(decision);
    expect(repeated).toBe(start);
    await f.dispatch(repeated);
    expect(f.runs()).toHaveLength(1);
  }));

test("GitHub opens fresh shared text when the delivery text has already changed", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const start = await f.accept(trigger.id, trigger.credential, comment(f, "/run build"), "issue_comment");
    f.setComment("Changed after delivery");
    await f.dispatch(start);
    expect(f.runs()).toHaveLength(0);
    const card = value(await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()));
    expect(card.texts.at(-1)?.value).toBe("Changed after delivery");
    expect(card.basis).toBeDefined();
  }));

test("GitHub reviews a mapped PR text-only update", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    f.setEditor(alice);
    const trigger = await f.save({ paths: { revision: "pr.body" } });
    const start = await f.accept(trigger.id, trigger.credential, { ...f.pr(23, "edited"), changes: { body: { from: "Old" } } });
    await f.dispatch(start);
    const card = value(await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()));
    expect(card.texts.map(({ name }) => name)).toContain("body");
    expect(f.runs()).toHaveLength(0);
  }));

test("a new body on an empty GitHub review invalidates the tap and honors the footer", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    f.setComment("");
    value(await f.services.projects["project.footer.save"](f.who, { project: f.project, ...DEFAULT_FOOTER }, f.req()));
    const trigger = await f.save({ filter: { kinds: ["review"] }, paths: {} });
    const start = await f.accept(
      trigger.id,
      trigger.credential,
      {
        ...f.pr(23, "submitted"),
        review: { id: 12, node_id: "PRR_12", user: alice, body: null, submitted_at: "2026-12-28T12:00:00Z" },
      },
      "pull_request_review",
    );
    await f.dispatch(start);
    const card = value(await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()));
    expect(card.basis).toBeDefined();
    f.setComment(footerLine(DEFAULT_FOOTER.template, { pipeline: "Demo", step: "post", run: "abc" }));
    expect(await f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis: card.basis }, f.req())).toMatchObject({ ok: false });
    expect(f.runs()).toHaveLength(0);
  }));

for (const scenario of ["failed check", "paused check", "outage after tap", "moved ref"] as const) {
  test(`GitHub workspace text review recovers after: ${scenario}`, () =>
    use(async (f) => {
      const originalFetch = fetch;
      const redirect = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => originalFetch(String(input).replace(f.address, f.local), init), {
          preconnect: originalFetch.preconnect,
        }),
      );
      try {
        f.setTokenUser(alice);
        value(await f.services.projects["project.trusted_repos.set"](f.who, { project: f.project, repos: [f.base.repository.html_url] }, f.req()));
        const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
        let failing = scenario === "failed check";
        let tip = commit(23);
        const pause = (on: boolean) => f.services.system["system.pause"](f.who, { on, project: f.project }, f.req()).then(value);
        const backend = f.ports.backend;
        const launch = backend.launch;
        backend.launch = async (spec) => {
          const result = await launch(spec);
          if (spec.kind === "source_check") {
            if (!failing) backend.say(spec.execution, JSON.stringify({ commit: spec.env.RUNVO_GIT_REF === "main" ? tip : spec.env.RUNVO_GIT_REF, onBranch: true }));
            backend.end(spec.execution, failing ? { success: false, output: "Could not resolve host" } : { success: true });
          } else if (spec.kind === "checkout") backend.end(spec.execution, { success: true });
          return result;
        };
        const start = await f.accept(trigger.id, trigger.credential, comment(f, "/run build"), "issue_comment");
        const open = (refresh?: boolean) => f.services.door.handle(f.visitor, "trigger.text_review", { id: start, ...(refresh && { refresh }) }, f.req()).then(value);
        const check = async (count: number) => {
          for (let i = 0; i < count; i++) await f.services.starts.check(start);
        };
        await f.dispatch(start);
        if (scenario === "paused check") await pause(true);
        await check(6);
        if (scenario === "paused check") await pause(false);
        if (scenario === "failed check" || scenario === "paused check") {
          failing = false;
          expect((await open()).basis).toBeUndefined();
          await open(true);
          await check(2);
          expect((await open()).basis).toBeDefined();
          return;
        }

        const card = await open();
        expect(card.basis).toBeDefined();
        if (scenario === "moved ref") {
          f.clock.pass(10 * 24 * hour);
          tip = commit(24);
        }
        value(await f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis: card.basis }, f.req()));
        if (scenario === "outage after tap") {
          await check(3);
          const checkout = f.row(start)?.checkExecution;
          f.failRepoOnce();
          await check(1);
          const deletes = f.store.change((tx) => {
            const jobs = [];
            for (let item = tx.jobs.take(f.clock.now(), 60); item; item = tx.jobs.take(f.clock.now(), 60)) {
              if (item.job.do === "delete_check_file") jobs.push(item.job);
            }
            return jobs;
          });
          expect(deletes).toContainEqual(expect.objectContaining({ execution: checkout, owner: expect.stringContaining(`${start}/checkout/`), epoch: 1 }));
        }
        await check(3);
        expect(f.runs()).toHaveLength(0);
        expect((await open()).texts.at(-1)?.value).toBe("/run build");
        if (scenario === "moved ref") {
          await check(2);
          expect(await open()).toMatchObject({ commit: tip, basis: expect.any(String) });
          tip = commit(25);
          expect(await open(true)).toMatchObject({ checking: true });
          await check(2);
          expect(await open()).toMatchObject({ commit: tip, basis: expect.any(String) });
        }
      } finally {
        redirect.mockRestore();
      }
    }, true));
}

test("GitHub reviews workspace defaults and explains missing required inputs before the tap", () =>
  use(async (f) => {
    const originalFetch = fetch;
    const redirect = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => originalFetch(String(input).replace(f.address, f.local), init), {
        preconnect: originalFetch.preconnect,
      }),
    );
    try {
      f.setTokenUser(alice);
      value(await f.services.projects["project.trusted_repos.set"](f.who, { project: f.project, repos: [f.base.repository.html_url] }, f.req()));
      const saved = f.store.read((tx) => tx.table("pipeline_versions").get(`${f.pipeline}/1`));
      if (!saved) throw new Error("Pipeline missing.");
      const yaml = saved.yaml
        .replace("  revision:", `  repo: {type: string, default: "${f.base.repository.html_url}"}\n  revision:`)
        .replace(`repo: "${f.base.repository.html_url}"`, 'repo: "${{ inputs.repo }}"');
      const save = (basedOn: number, yaml: string) => f.services.pipelines["pipeline.save"](f.who, { id: f.pipeline, project: f.project, basedOn, yaml }, f.req()).then(value);
      await save(1, yaml);
      const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
      const start = await f.accept(trigger.id, trigger.credential, comment(f, "/run build"), "issue_comment");
      await f.dispatch(start);
      const open = () => f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()).then(value);
      expect(await open()).toMatchObject({ checking: true });
      const backend = f.ports.backend;
      const launch = backend.launch;
      backend.launch = async (spec) => {
        const result = await launch(spec);
        if (spec.kind === "source_check") {
          backend.say(spec.execution, JSON.stringify({ commit: commit(23), onBranch: true }));
          backend.end(spec.execution, { success: true });
        }
        return result;
      };
      await f.services.starts.check(start);
      await f.services.starts.check(start);
      expect((await open()).basis).toBeDefined();
      await save(2, yaml.replace("revision: {type: string}", "revision: {type: string, required: true}"));
      const incomplete = await open();
      expect(incomplete.basis).toBeUndefined();
      expect(incomplete.reason).toBe('Input "revision" is required');
    } finally {
      redirect.mockRestore();
    }
  }, true));
