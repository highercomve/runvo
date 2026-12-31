import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webhookHistory } from "@runvo/connectors";
import { DEFAULT_FOOTER, footerLine, id, type Result, WEBHOOK_BODY_LIMIT } from "@runvo/core";
import {
  createBackup,
  createStore,
  openStore,
  openVault,
  prepareRestoredStore,
  verifyBackup,
} from "@runvo/db";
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

/** The tests use short numbers and one address. GitHub numbers deliveries with 19 digits, and its links name the repository by number. */
const realForm = {
  asked: (path: string) =>
    path
      .replace("/repositories/1514421382/", "/repos/team/repo/")
      .replace(/\/deliveries\/38623321014(\d{8})(?=\/|$)/, (_, id) => `/deliveries/${Number(id)}`),
  request(request: Request) {
    const url = new URL(request.url);
    url.pathname = this.asked(url.pathname);
    return new Request(url, { method: request.method, headers: request.headers });
  },
  async answer(response: Response) {
    const headers = new Headers(response.headers);
    const link = headers.get("link");
    if (link) headers.set("link", link.replace("/repos/team/repo/", "/repositories/1514421382/"));
    const text = await response.text();
    // Only deliveries have a guid.
    return new Response(
      text &&
        text.replace(
          /"id":(\d+)(?=,"guid")/g,
          (_, id: string) => `"id":38623321014${id.padStart(8, "0")}`,
        ),
      { status: response.status, headers },
    );
  },
};

async function fixture(root: string, workspace = false) {
  let source: number | undefined = 5;
  let editor: typeof bob | null = null;
  let allowed = true;
  let permissionUnavailable = false;
  let tokenUser = bob;
  let userUnavailable = false;
  let repoFailure = false;
  let repositoryId: number | string = 5;
  let unnamedEditor = false;
  let lastComment = "/run build";
  let head = commit(23);
  let commentEditor: typeof alice | undefined;
  let description: string | undefined;
  let contentAuthor = alice;
  let reads = 0;
  let recoveryApi: ((request: Request) => Response | Promise<Response>) | undefined;
  let publicAddress: string | undefined = "https://runvo-hooks.example.ts.net";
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
      if (recoveryApi && realForm.asked(path).startsWith("/api/v3/repos/team/repo/hooks"))
        return realForm.answer(await recoveryApi(realForm.request(request)));
      if (path === "/api/v3/user")
        return userUnavailable ? new Response(null, { status: 502 }) : Response.json(tokenUser);
      if (path === "/api/v3/repos/team/repo") {
        if (repoFailure) {
          repoFailure = false;
          return new Response(null, { status: 502 });
        }
        return new Response(`{"id":${repositoryId}}`);
      }
      if (path === "/api/v3/repos/team/repo/pulls/7") {
        return Response.json({
          head: { ref: "feature", sha: head, repo: source ? { id: source } : null },
        });
      }
      if (path.endsWith("/permission") && allowed) {
        if (permissionUnavailable) return new Response(null, { status: 502 });
        const user = path.endsWith("/alice/permission") ? alice : bob;
        return Response.json({ user, permission: user.id === 1 || !editor ? "write" : "read" });
      }
      if (path === "/api/graphql" && request.method === "POST") {
        const { query } = await request.json();
        const bot = contentAuthor.type === "Bot";
        const author = {
          login: contentAuthor.login,
          __typename: contentAuthor.type,
          ...((!bot || query.includes("... on Bot { databaseId }")) && {
            databaseId: contentAuthor.id,
          }),
        };
        const edit = editor ? { login: editor.login, databaseId: editor.id } : null;
        const parent = {
          ...subject,
          body: description ?? subject.body,
          author,
          editor: edit,
          lastEditedAt: editor || unnamedEditor ? "2026-12-28T12:00:00Z" : null,
          timelineItems: { nodes: [] },
        };
        return Response.json({
          data: {
            subject: parent,
            comment: {
              ...parent,
              body: lastComment,
              editor: commentEditor
                ? { login: commentEditor.login, databaseId: commentEditor.id }
                : null,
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
  const ports = {
    store,
    clock,
    vault,
    backend: fakeBackend(),
    files: fakeFiles(),
    logs: fakeLogs(),
    hooksAddress: "https://runvo-hooks.example.ts.net",
    publicHooksAddress: () => publicAddress,
    repositoryRecovery: true,
    webhookHistory,
  };
  const services = makeServices(ports);
  const opened = value(
    await services.people.open(
      { code: services.people.setUpCode(), name: "Owner", password: clock.secret() },
      "local",
      host,
    ),
  );
  const who = value(services.people.callerOf({ cookie: opened.cookie, write: false }, "local"));
  const visitor = {
    caller: who,
    address: host,
    listener: "local" as const,
    session: opened.cookie,
  };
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
  const settings = {
    name: "GitHub builds",
    repository: "team/repo",
    connection: "github",
    filter: { kinds: ["pr"], actions: ["opened", "updated"] },
    paths: { pull_request: "pr.number" },
  };
  const save = (
    changes: Record<string, unknown> = {},
    trigger?: Parameters<(typeof services.triggers)["trigger.save"]>[1]["id"],
  ) =>
    services.door
      .handle(
        visitor,
        "trigger.save",
        { id: trigger, pipeline, kind: "github", on: true, settings: { ...settings, ...changes } },
        req(),
      )
      .then(value);
  const base = {
    repository: { id: 5, full_name: "team/repo", html_url: `${address}/team/repo` },
    sender: alice,
  };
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
  const send = async (
    trigger: string,
    key: string | undefined,
    body: unknown,
    name = "pull_request",
    delivery = nextDelivery(),
    port = server.port,
  ) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const signed = createHmac("sha256", key ?? "")
      .update(payload)
      .digest("hex");
    return fetch(`http://${host}:${port}/hooks/${trigger}`, {
      method: "POST",
      headers: {
        "x-hub-signature-256": `sha256=${signed}`,
        "x-github-event": name,
        "x-github-delivery": delivery,
      },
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

  const list = () =>
    services.door.handle(visitor, "trigger.list", { pipeline, kind: "github" }, req()).then(value);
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
    changeRepository: (id: number | string) => {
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
    setAuthor: (user: typeof alice) => {
      contentAuthor = user;
    },
    setTokenUser: (user: typeof alice) => {
      tokenUser = user;
    },
    setAllowed: (value: boolean) => {
      allowed = value;
    },
    setPermissionUnavailable: (value: boolean) => {
      permissionUnavailable = value;
    },
    setComment: (value: string) => {
      lastComment = value;
    },
    /** GitHub's hooks say null for an empty description, and its GraphQL answers "". */
    emptyDescription: () => {
      description = "";
    },
    setHold: (value: Promise<void>) => {
      hold = value;
    },
    reads: () => reads,
    authSeen,
    setRecovery: (api: NonNullable<typeof recoveryApi>) => {
      recoveryApi = api;
    },
    setPublic: (address: string | undefined) => {
      publicAddress = address;
    },
    dispatch: services.triggers.dispatchGitHub,
    runs: () => store.read((tx) => tx.table("runs").find()),
  };
}

async function use(
  work: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  workspace = false,
) {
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
    expect((await f.list()).items[0]).toMatchObject({
      connected: true,
      calls: [{ reason: "Connected." }],
    });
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
      headers: {
        "x-hub-signature-256": `sha256=${signature}`,
        "x-github-event": "pull_request",
        "x-github-delivery": f.nextDelivery(),
      },
      body: `${body} `,
    });
    expect(tampered.status).toBe(401);
    expect(f.reads()).toBe(0);
    expect((await f.list()).items[0]?.connected).toBe(false);
    const event = await f.accept(trigger.id, rotated.credential, f.pr(1));
    expect((await f.list()).items[0]?.connected).toBe(true);
    await f.dispatch(event);
    const rotatedAgain = await f.save({ rotate: true }, trigger.id);
    expect(await f.accept(trigger.id, rotatedAgain.credential, f.base, "ping", delivery)).toBe(
      ping,
    );
    expect((await f.list()).items[0]?.connected).toBe(true);
  }));

test("the saved job dispatches once for the same delivery and the same PR commit", () =>
  use(async (f) => {
    const t = await f.save({
      filter: { kinds: ["pr"], branches: ["feat*"], labels: ["ready"], authors: [1] },
    });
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
    expect(f.row(synchronize)).toMatchObject({
      state: "skipped",
      problem: "This pull request commit or event already started or is being checked.",
    });
    expect(f.runs()).toHaveLength(3);
    expect(f.row(first)).toMatchObject({
      state: "started",
      inputs: { pull_request: 7 },
      githubEvent: "Pull request opened · PR #7",
    });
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
      [
        {},
        {
          ...event,
          repository: { id: 6, full_name: "team/other", html_url: `${f.address}/team/other` },
        },
        "held",
      ],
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
    for (let n = 1; n <= 7; n++) {
      const start = await f.accept(t.id, t.credential, f.pr(n, n === 1 ? "opened" : "synchronize"));
      await f.dispatch(start);
      ids.push(start);
    }
    expect(f.runs()).toHaveLength(6);
    expect(f.row(ids[0] ?? "")?.origin.text).toEqual([]);
    expect(f.row(ids[6] ?? "")).toMatchObject({
      state: "held",
      reason: "Six runs already started on this branch in the last hour.",
    });
    value(
      await f.services.starts["start.release"](
        f.who,
        { ids: [ids[6] ?? ""], start: true },
        f.req(),
      ),
    );
    await f.dispatch(ids[6] ?? "");
    expect(f.runs()).toHaveLength(7);
    f.clock.pass(hour + 1);
    const later = await f.accept(t.id, t.credential, f.pr(8, "synchronize"));
    await f.dispatch(later);
    expect(f.runs()).toHaveLength(8);
  }));

test("the provider's source repository wins, and a fork is discarded from its Inbox card", () =>
  use(async (f) => {
    const t = await f.save();
    f.setSource(9);
    const start = await f.accept(t.id, t.credential, f.pr(1));
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({
      state: "held",
      reason: "This pull request is from a fork.",
    });
    const release = (startIt: boolean) =>
      f.services.starts["start.release"](f.who, { ids: [start], start: startIt }, f.req());
    expect((await release(true)).ok).toBe(false);
    expect((await release(false)).ok).toBe(false);
    value(await f.services.door.handle(f.visitor, "trigger.decide_text", { id: start }, f.req()));
    expect(f.row(start)).toMatchObject({ state: "refused", problem: "Discarded." });
    expect(f.runs()).toHaveLength(0);
  }));

test("a comment uses the provider's branch and commit and honors comment and author filters", () =>
  use(async (f) => {
    const t = await f.save({
      filter: {
        kinds: ["comment"],
        branches: ["feat*"],
        labels: ["ready"],
        authors: [1],
        commentBeginsWith: "/run",
      },
      paths: { pull_request: "pr.number", revision: "commit" },
    });
    const comment = (body: string, number: number) => ({
      ...f.base,
      action: "created",
      issue: {
        ...subject,
        user: alice,
        labels: [{ name: "ready" }],
        html_url: `${f.base.repository.html_url}/issues/7`,
        pull_request: { html_url: `${f.base.repository.html_url}/pull/7` },
      },
      comment: { id: number, node_id: "IC_12", user: alice, body },
    });
    const start = await f.accept(t.id, t.credential, comment("/run build", 12), "issue_comment");
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({
      state: "started",
      inputs: { pull_request: 7, revision: commit(23) },
    });
    f.setComment("/runner build");
    const skipped = await f.accept(
      t.id,
      t.credential,
      comment("/runner build", 13),
      "issue_comment",
    );
    await f.dispatch(skipped);
    expect(f.row(skipped)?.state).toBe("skipped");
  }));

test("an editor without write access and missing provider answers never start a run", () =>
  use(async (f) => {
    const t = await f.save();
    f.setEditor(bob);
    f.setHead(2);
    const edited = await f.accept(t.id, t.credential, f.pr(2, "synchronize"));
    await f.dispatch(edited);
    expect(f.row(edited)?.state).toBe("held");
    f.setAllowed(false);
    f.setHead(3);
    const unknown = await f.accept(t.id, t.credential, f.pr(3, "synchronize"));
    await f.dispatch(unknown);
    expect(f.row(unknown)?.state).toBe("held");
    expect(f.runs()).toHaveLength(0);
  }));

test("pause holds at receipt and Stop everything fences an in-flight GitHub check", () =>
  use(async (f) => {
    const t = await f.save();
    const pause = (on: boolean) =>
      f.services.system["system.pause"](f.who, { on, project: f.project }, f.req());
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
    const start = await f.accept(t.id, t.credential, {
      ...pr,
      pull_request: { ...pr.pull_request, node_id: f.access },
    });
    expect(f.store.read((tx) => tx.table("trigger_events").get(start))).toMatchObject({
      problem: "The event contains a credential and cannot be saved.",
    });
    const pending = await f.accept(t.id, t.credential, f.pr(2, "synchronize"));
    const rows = f.store.read((tx) =>
      JSON.stringify([
        tx.table("trigger_events").find(),
        tx.table("audit").find(),
        tx.table("requests").find(),
      ]),
    );
    expect(rows.includes(f.access) || rows.includes(t.credential ?? "")).toBe(false);
    expect(rows.includes(subject.body)).toBe(false);
    f.clock.pass(14 * 24 * hour);
    f.services.triggers.expireGitHub(start);
    expect(f.store.read((tx) => tx.table("trigger_events").get(start))).toBeUndefined();
    expect(f.row(start)?.state).toBe("refused");

    f.store.change((tx) =>
      tx
        .table("confirmed_texts")
        .add({ id: "old confirmation", project: f.project, fingerprint: "a".repeat(64) }),
    );
    const files = join(f.root, "files");
    const logs = join(f.root, "logs");
    mkdirSync(files);
    mkdirSync(logs);
    const backup = join(f.root, "backup.rvb");
    await createBackup({
      to: backup,
      snapshot: (to) => f.store.snapshot(to),
      filesDir: files,
      logsDir: logs,
      hooksEnabled: true,
    });
    const copy = join(f.root, "copy");
    const { manifest } = value(verifyBackup(backup, { allowUnsealed: true, extractTo: copy }));
    expect(manifest.hooksEnabled).toBe(true);
    const database = join(copy, "app", "app.db");
    const keysDir = join(f.root, "new-keys");
    value(
      prepareRestoredStore({
        database,
        installation: "restored",
        keysDir,
        manifest,
        now: f.clock.now(),
      }),
    );
    const store = openStore(database, "restored", 0);
    const restored = makeServices({
      ...f.ports,
      store,
      vault: value(openVault(store, keysDir)),
      publicHooksAddress: () => undefined,
    });
    const server = await serveHooks(restored.triggers, f.clock, { hostname: host, port: 0 });
    try {
      const list = value(
        await restored.triggers["trigger.list"](
          f.who,
          { pipeline: f.pipeline, kind: "github" },
          f.req(),
        ),
      );
      expect(list.items[0]).toMatchObject({
        id: t.id,
        on: false,
        connected: false,
        settings: t.settings,
      });
      expect(list.items[0]?.address).toBeUndefined();
      expect(store.read((tx) => tx.table("start_requests").get(pending)?.state)).toBe("refused");
      expect(store.read((tx) => tx.table("confirmed_texts").find())).toEqual([]);
      expect(
        (await f.send(t.id, t.credential, f.pr(3), "pull_request", f.nextDelivery(), server.port))
          .status,
      ).toBe(401);
      expect(
        (await restored.triggers["trigger.switch"](f.who, { id: t.id, on: true }, f.req())).ok,
      ).toBe(false);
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
    const server = await serveHooks({ hasHttp: () => true, http: () => undefined }, clock, {
      hostname: host,
      port: 0,
      funnelPeer: () => trusted,
    });
    try {
      const url = `http://${host}:${server.port}`;
      for (let i = 1; i <= 121; i++) {
        const forwarded = chain ? `192.0.2.${i}, 192.0.2.250` : `192.0.2.${i}`;
        const response = await fetch(`${url}/hooks/${address}`, {
          method: "POST",
          headers: { "x-forwarded-for": forwarded, "tailscale-funnel-request": "?1" },
          body: "{}",
        });
        expect(response.status).toBe(i === 121 && (!trusted || chain) ? 429 : 401);
        await response.text();
      }
      for (const path of ["/", "/api", "/api/person.me"]) {
        expect(
          (
            await fetch(url + path, {
              method: "POST",
              headers: { "x-forwarded-for": "192.0.2.121" },
            })
          ).status,
        ).toBe(404);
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
  return {
    ...f.base,
    action: "created",
    issue: issue(f, pull),
    comment: { id: 12, node_id: "IC_12", user: alice, body },
  };
}

const release = (f: Fixture, ...ids: string[]) =>
  f.services.starts["start.release"](f.who, { ids, start: true }, f.req());

test("a skipped delivery leaves the commit available and concurrent matches claim it once", () =>
  use(async (f) => {
    const pushes = await f.save({ filter: { kinds: ["push"], branches: ["release"] }, paths: {} });
    const push = (branch: string) => ({
      ...f.base,
      ref: `refs/heads/${branch}`,
      after: commit(10),
    });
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
    expect(f.row(second)).toMatchObject({
      state: "skipped",
      problem: "This pull request commit or event already started or is being checked.",
    });
  }));

test("a failed account lookup cannot let a shared account start a comment", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const t = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const body = comment(f, "/run build");
    const shared = await f.accept(t.id, t.credential, body, "issue_comment");
    await f.dispatch(shared);
    expect(f.row(shared)?.reason).toBe(
      "Text from an account shared with Runvo needs confirmation.",
    );
    f.failUser();
    const start = await f.accept(t.id, t.credential, body, "issue_comment");
    await f.dispatch(start);
    f.clock.pass(10_000);
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({
      state: "held",
      reason: "GitHub did not identify the connected account.",
    });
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
    expect(f.row(pending)).toMatchObject({
      state: "pending",
      reason: "GitHub did not verify this repository.",
    });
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
    const pause = (on: boolean) =>
      f.services.system["system.pause"](f.who, { on, project: f.project }, f.req());
    value(await pause(true));
    const body = comment(f, "/run build", true);
    const same = await f.accept(t.id, t.credential, body, "issue_comment");
    const fork = await f.accept(
      t.id,
      t.credential,
      { ...body, comment: { ...body.comment, id: 13 } },
      "issue_comment",
    );
    await f.dispatch(same);
    await f.dispatch(fork);
    expect(f.reads()).toBe(0);
    expect(f.row(fork)?.reason).toBe("Runvo was paused.");
    await f.save(
      { name: "Edited", filter: { kinds: ["comment"] }, paths: { revision: "commit" } },
      t.id,
    );
    const toggle = (on: boolean) =>
      f.services.triggers["trigger.switch"](f.who, { id: t.id, on }, f.req());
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
    value(
      await f.services.system["system.pause"](f.who, { on: true, project: f.project }, f.req()),
    );
    const pending = [];
    for (let n = 1; n <= 4; n++) {
      const start = await f.accept(t.id, t.credential, f.pr(n, "synchronize"));
      await f.dispatch(start);
      pending.push(start);
    }
    value(await release(f, ...pending));
    for (const start of pending) await f.dispatch(start);
    expect(f.runs()).toHaveLength(4);
    value(
      await f.services.system["system.pause"](f.who, { on: false, project: f.project }, f.req()),
    );
    const automatic = await f.accept(t.id, t.credential, f.pr(5, "synchronize"));
    await f.dispatch(automatic);
    expect(f.row(automatic)?.state).toBe("started");
  }));

test("mapped credentials, a missing last editor and a Runvo footer each prevent a start", () =>
  use(async (f) => {
    const t = await f.save({
      filter: { kinds: ["comment", "pr"] },
      paths: { revision: "comment.text" },
    });
    const content = `Review this ${f.access}`;
    f.setComment(content);
    const masked = await f.accept(t.id, t.credential, comment(f, content), "issue_comment");
    await f.dispatch(masked);
    expect(f.row(masked)).toMatchObject({
      state: "held",
      reason: "A mapped input contains a credential.",
      inputs: {},
    });
    expect(
      f.store
        .read((tx) => tx.table("start_requests").find())
        .some((row) => JSON.stringify(row).includes(f.access)),
    ).toBe(false);

    value(
      await f.services.projects["project.footer.save"](
        f.who,
        { project: f.project, ...DEFAULT_FOOTER, comments: true },
        f.req(),
      ),
    );
    const written = `A reply\n${footerLine(DEFAULT_FOOTER.template, { pipeline: "Review", step: "report", run: "7f3a" })}`;
    f.setComment(written);
    const marked = await f.accept(t.id, t.credential, comment(f, written), "issue_comment");
    await f.dispatch(marked);
    expect(f.row(marked)).toMatchObject({
      state: "skipped",
      reason: "This event's text ends with a Runvo footer.",
    });

    f.unnameEditor();
    const edited = await f.accept(t.id, t.credential, f.pr(1, "synchronize"));
    await f.dispatch(edited);
    expect(f.row(edited)).toMatchObject({
      state: "held",
      reason: "GitHub did not identify the last editor.",
    });
    expect(f.runs()).toHaveLength(0);
  }));

test("issue events use the fixed ref, PRs use the exact commit, and repository trust survives only for the approved identity", () =>
  use(async (f) => {
    const originalFetch = fetch;
    const localFetch = Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        originalFetch(String(input).replace(f.address, f.local), init),
      {
        preconnect: originalFetch.preconnect,
      },
    );
    const redirect = spyOn(globalThis, "fetch").mockImplementation(localFetch);
    try {
      const repo = f.base.repository.html_url;
      const saveTrust = () =>
        f.services.projects["project.trusted_repos.set"](
          f.who,
          { project: f.project, repos: [repo] },
          f.req(),
        );
      const t = await f.save({ filter: { kinds: ["issue", "comment", "pr"] }, paths: {} });
      f.store.change((tx) =>
        tx.table("settings").add({ id: `trusted_repos:${f.project}`, value: [repo] }),
      );
      const legacy = await f.accept(t.id, t.credential, f.pr(3, "synchronize"));
      await f.dispatch(legacy);
      await f.services.starts.check(legacy);
      expect(f.row(legacy)).toMatchObject({
        state: "held",
        reason: expect.stringContaining("trusted"),
      });
      value(await saveTrust());
      const refs: (string | undefined)[] = [];
      const launch = f.ports.backend.launch;
      f.ports.backend.launch = async (spec) => {
        if (spec.kind === "source_check") refs.push(spec.env.RUNVO_GIT_REF);
        return launch(spec);
      };
      const opened = await f.accept(
        t.id,
        t.credential,
        { ...f.base, action: "opened", issue: issue(f) },
        "issues",
      );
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
      expect(f.row(raced)).toMatchObject({
        state: "held",
        reason: "GitHub did not verify the trusted repository.",
      });
      f.setSource(9);
      value(await saveTrust());
      const replacement = await f.accept(t.id, t.credential, {
        ...f.pr(12),
        repository: { ...f.base.repository, id: 9 },
      });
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
        {
          ...comment(f, body),
          comment: {
            ...comment(f, body).comment,
            id: number,
            updated_at: "2026-12-28T12:00:00.123Z",
          },
        },
        "issue_comment",
        `123456789012345678${suffix}`,
      );
    const call = f.services.door.handle;
    const open = (id: string) =>
      call(f.visitor, "trigger.text_review", { id }, f.req()).then(value);

    const answer = (id: string, basis: string | undefined) =>
      call(f.visitor, "trigger.decide_text", { id, basis }, f.req());
    const content = `<b>Whole text</b> ${"x".repeat(700)}\u202E`;
    f.setComment(content);
    const first = await send(12, content, "1");
    await f.dispatch(first);
    const before = f.reads();
    const inbox = value(await call(f.visitor, "inbox.list", {}, f.req()));
    expect(inbox.textReviews?.map(({ id }) => id)).toEqual([first]);
    expect(JSON.stringify(inbox)).not.toContain(content);
    expect(f.reads()).toBe(before);
    expect((await f.list()).items[0]?.calls).toContainEqual(
      expect.objectContaining({ id: first, textReview: true, canStart: false }),
    );
    expect((await release(f, first)).ok).toBe(false);
    const card = await open(first);
    expect(card.texts).toHaveLength(3);
    expect(card.texts.at(-1)).toEqual({
      name: "comment",
      author: "alice (#1)",
      editor: null,
      value: content,
    });
    expect(card.original?.endsWith("/issues/7#issuecomment-12")).toBe(true);
    expect(f.reads()).toBeGreaterThan(before);
    expect(f.authSeen.every(Boolean)).toBe(true);
    expect(card.basis).toBeDefined();
    expect(f.store.read((tx) => JSON.stringify(tx.table("requests").find()))).not.toContain(
      content,
    );

    const [left, right, repeated] = await Promise.all([
      answer(first, card.basis),
      answer(first, card.basis),
      send(12, content, "1"),
    ]);
    expect([left.ok, right.ok].filter(Boolean)).toHaveLength(1);
    expect(repeated).toBe(first);
    await f.dispatch(repeated);
    expect(f.runs()).toHaveLength(1);
    const audit = value(await call(f.visitor, "system.audit", {}, f.req()));
    expect(audit.items).toContainEqual(
      expect.objectContaining({ action: "trigger.decide_text", about: card.original }),
    );
    expect(f.store.read((tx) => JSON.stringify(tx.table("confirmed_texts").find()))).not.toContain(
      content,
    );

    f.setComment("Second comment");
    const second = await send(13, "Second comment", "2");
    await f.dispatch(second);
    expect((await open(second)).texts.map(({ name }) => name)).toEqual(["comment"]);
    value(await answer(second, undefined));
    expect(f.row(second)).toMatchObject({ state: "refused", problem: "Discarded." });
    expect(value(await call(f.visitor, "inbox.list", {}, f.req())).textReviews ?? []).toEqual([]);
    expect((await answer(second, undefined)).ok).toBe(false);
    expect(f.runs()).toHaveLength(1);
  }));

test("a confirmed GitHub text counts only for its own issue and its own project", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const settings = { filter: { kinds: ["comment"] }, paths: {} };
    const trigger = await f.save(settings);
    const asked = async (to: Awaited<ReturnType<typeof f.save>>, number: number, id: number) => {
      const said = comment(f, "/run build");
      const start = await f.accept(
        to.id,
        to.credential,
        {
          ...said,
          issue: {
            ...said.issue,
            number,
            html_url: `${f.base.repository.html_url}/issues/${number}`,
          },
          comment: { ...said.comment, id },
        },
        "issue_comment",
      );
      await f.dispatch(start);
      const card = value(
        await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
      );
      return { start, basis: card.basis, names: card.texts.map(({ name }) => name) };
    };
    const first = await asked(trigger, 7, 12);
    value(
      await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: first.start, basis: first.basis },
        f.req(),
      ),
    );
    expect((await asked(trigger, 7, 13)).names).toEqual(["comment"]);
    expect((await asked(trigger, 8, 14)).names).toEqual(["title", "body", "comment"]);
    const project = value(
      await f.services.projects["project.save"](f.who, { name: "Another" }, f.req()),
    ).id;
    const yaml =
      "version: 1\nname: Another\nsteps:\n  - {id: build, type: script, image: alpine:3, run: echo build}\n";
    const pipeline = value(
      await f.services.pipelines["pipeline.save"](f.who, { project, yaml }, f.req()),
    ).id;
    const other = value(
      await f.services.door.handle(
        f.visitor,
        "trigger.save",
        { pipeline, kind: "github", on: true, settings: { ...f.settings, ...settings } },
        f.req(),
      ),
    );
    expect((await asked(other, 7, 15)).names).toEqual(["title", "body", "comment"]);
  }));

test("GitHub rechecks text, the last editor, PR head and pipeline version before honoring a tap", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const start = await f.accept(
      trigger.id,
      trigger.credential,
      comment(f, "/run build", true),
      "issue_comment",
      "2222222222222222222",
    );
    await f.dispatch(start);
    const open = () =>
      f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()).then(value);

    const rejectChange = async (change: () => void | Promise<void>) => {
      const { basis } = await open();
      expect(basis).toBeDefined();
      await change();
      const result = await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: start, basis },
        f.req(),
      );
      expect(result).toMatchObject({
        ok: false,
        problems: [expect.objectContaining({ code: "changed_meanwhile" })],
      });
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
      value(
        await f.services.pipelines["pipeline.save"](
          f.who,
          {
            id: f.pipeline,
            project: f.project,
            basedOn: 1,
            yaml: saved.yaml.replace("echo build", "echo review"),
          },
          f.req(),
        ),
      );
    });
    f.failRepoOnce();
    expect(await open()).toMatchObject({ reason: "Runvo could not reach GitHub. Try again." });
    const latest = await open();
    expect(latest).toMatchObject({ commit: commit(24), pipelineVersion: 2 });
    expect(latest.basis).toBeDefined();
    f.clock.pass(14 * 24 * 60 * 60_000);
    expect(
      await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: start, basis: latest.basis },
        f.req(),
      ),
    ).toMatchObject({ ok: false });
    expect(
      value(await f.services.door.handle(f.visitor, "inbox.list", {}, f.req())).textReviews ?? [],
    ).toEqual([]);
  }));

test("GitHub labels always need a tap and a footer added before the tap still skips the event", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    value(
      await f.services.projects["project.footer.save"](
        f.who,
        { project: f.project, ...DEFAULT_FOOTER },
        f.req(),
      ),
    );
    const trigger = await f.save({ filter: { kinds: ["label", "comment"] }, paths: {} });
    const open = (id: string) =>
      f.services.door.handle(f.visitor, "trigger.text_review", { id }, f.req()).then(value);

    const decide = (id: string, basis: string | undefined) =>
      f.services.door.handle(f.visitor, "trigger.decide_text", { id, basis }, f.req());
    for (const name of ["ready", "build"]) {
      const payload = { ...f.pr(23, "labeled"), label: { name } };
      const start = await f.accept(trigger.id, trigger.credential, payload);
      await f.dispatch(start);
      const card = await open(start);
      expect(card.texts.map(({ name }) => name)).toEqual(["title", "body"]);
      expect(card.basis).toBeDefined();
      value(await decide(start, card.basis));
    }
    const start = await f.accept(
      trigger.id,
      trigger.credential,
      comment(f, "/run build"),
      "issue_comment",
    );
    await f.dispatch(start);
    const card = await open(start);
    const footer = footerLine(DEFAULT_FOOTER.template, {
      pipeline: "Demo",
      step: "post",
      run: "abc",
    });
    f.setComment(`Changed\n${footer}`);
    expect(await decide(start, card.basis)).toMatchObject({ ok: false });
    expect(f.row(start)).toMatchObject({ state: "skipped" });
    expect(f.runs()).toHaveLength(2);
  }));

test("GitHub checks repository ancestry before offering text approval and deletes confirmations with the project", () =>
  use(async (f) => {
    const originalFetch = fetch;
    const localFetch = Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        originalFetch(String(input).replace(f.address, f.local), init),
      {
        preconnect: originalFetch.preconnect,
      },
    );
    const redirect = spyOn(globalThis, "fetch").mockImplementation(localFetch);
    try {
      f.setTokenUser(alice);
      const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
      const send = (id: number) => {
        const body = comment(f, "/run build", true);
        return f.accept(
          trigger.id,
          trigger.credential,
          { ...body, comment: { ...body.comment, id } },
          "issue_comment",
        );
      };

      const open = (id: string) =>
        f.services.door.handle(f.visitor, "trigger.text_review", { id }, f.req()).then(value);
      const unlisted = await send(11);
      await f.dispatch(unlisted);
      expect(await open(unlisted)).toMatchObject({
        reason: "The repository isn't on the project's trusted list.",
      });
      expect((await open(unlisted)).basis).toBeDefined();
      value(
        await f.services.projects["project.trusted_repos.set"](
          f.who,
          { project: f.project, repos: [f.base.repository.html_url] },
          f.req(),
        ),
      );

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
      f.clock.pass(1_000);
      await f.dispatch(off);
      expect(f.row(off)).toMatchObject({
        state: "checking",
        reason: "Runvo is checking the repository.",
        reasonSince: f.clock.now(),
      });
      expect((await open(off)).basis).toBeUndefined();
      await f.services.starts.check(off);
      await f.services.starts.check(off);
      expect(await open(off)).toMatchObject({
        reason: "The commit isn't on any branch of the repository.",
      });
      expect((await open(off)).basis).toBeDefined();

      const on = await send(13);
      onBranch = true;
      await f.dispatch(on);
      await f.services.starts.check(on);
      await f.services.starts.check(on);
      const card = await open(on);
      expect(card.basis).toBeDefined();
      expect(f.runs()).toHaveLength(0);
      value(
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id: on, basis: card.basis },
          f.req(),
        ),
      );
      expect(
        f.store.read((tx) => tx.table("confirmed_texts").find({ project: f.project })),
      ).toHaveLength(0);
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
      value(
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id: on, basis: updated.basis },
          f.req(),
        ),
      );
      for (let i = 0; i < 4; i++) await f.services.starts.check(on);
      expect(f.runs()).toHaveLength(1);
      expect(
        f.store.read((tx) => tx.table("confirmed_texts").find({ project: f.project })),
      ).toHaveLength(3);
      const run = f.runs()[0];
      if (!run) throw new Error("Run missing.");
      const getRun = value(
        await f.services.door.handle(f.visitor, "run.get", { id: run.id }, f.req()),
      );
      value(
        await f.services.door.handle(
          f.visitor,
          "run.press",
          { id: run.id, button: "stop_run", basis: getRun.basis },
          f.req(),
        ),
      );
      value(await f.services.projects["project.delete"](f.who, { id: f.project }, f.req()));
      expect(
        f.store.read((tx) => tx.table("confirmed_texts").find({ project: f.project })),
      ).toEqual([]);
    } finally {
      redirect.mockRestore();
    }
  }, true));

test("GitHub shared PR text approval still applies the automatic branch brake", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({
      filter: { kinds: ["push", "pr"] },
      paths: { revision: "pr.title" },
    });
    for (const n of [10, 11, 12, 13, 14, 15]) {
      const start = await f.accept(
        trigger.id,
        trigger.credential,
        { ...f.base, ref: "refs/heads/feature", after: commit(n) },
        "push",
      );
      await f.dispatch(start);
    }
    expect(f.runs()).toHaveLength(6);
    const start = await f.accept(trigger.id, trigger.credential, f.pr(23));
    await f.dispatch(start);
    const open = () =>
      f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()).then(value);
    expect(await open()).toMatchObject({
      reason: "Six runs already started on this branch in the last hour.",
    });
    expect((await open()).basis).toBeUndefined();
    f.clock.pass(hour + 1);
    const card = await open();
    expect(card.basis).toBeDefined();
    value(
      await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: start, basis: card.basis },
        f.req(),
      ),
    );
    expect(f.runs()).toHaveLength(7);
  }));

test("a recovered GitHub comment uses the same Inbox review and a live redelivery cannot start it twice", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const body = comment(f, "/run build");
    const delivery = "3333333333333333333";
    f.clock.pass(2 * hour);
    let start = "";
    f.setRecovery(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === recoveryPath)
        return Response.json([{ id: 8, config: { url: trigger.address } }]);
      if (path === `${recoveryPath}/8/deliveries`)
        return Response.json([
          {
            id: 40,
            guid: delivery,
            delivered_at: new Date(f.clock.now() - 90 * minute).toISOString(),
            status_code: 502,
          },
        ]);
      if (request.method !== "POST") return new Response(null, { status: 404 });
      start = await f.accept(trigger.id, trigger.credential, body, "issue_comment", delivery);
      return new Response(null, { status: 202 });
    });
    value(await f.services.door.handle(f.visitor, "trigger.check", { id: trigger.id }, f.req()));
    await f.dispatch(start);
    const recovered = () =>
      f.services.door
        .handle(f.visitor, "start.held", { recovered: true }, f.req())
        .then((result) => value(result).items);

    const asking = () =>
      f.services.door
        .handle(f.visitor, "inbox.list", {}, f.req())
        .then((result) => value(result).textReviews ?? []);
    expect(await recovered()).toMatchObject([{ id: start, canStart: true }]);
    expect(await asking()).toEqual([]);
    value(
      await f.services.door.handle(
        f.visitor,
        "start.release",
        { ids: [start], start: true },
        f.req(),
      ),
    );
    await f.dispatch(start);
    expect(f.runs()).toHaveLength(0);
    expect(await recovered()).toEqual([]);
    expect(await asking()).toMatchObject([{ id: start }]);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card.basis).toBeDefined();
    const [decision, repeated] = await Promise.all([
      f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: start, basis: card.basis },
        f.req(),
      ),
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
    const start = await f.accept(
      trigger.id,
      trigger.credential,
      comment(f, "/run build"),
      "issue_comment",
    );
    f.setComment("Changed after delivery");
    await f.dispatch(start);
    expect(f.runs()).toHaveLength(0);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card.texts.at(-1)?.value).toBe("Changed after delivery");
    expect(card.basis).toBeDefined();
  }));

test("events of a PR without a description start, also through a tap", () =>
  use(async (f) => {
    f.emptyDescription();
    const trigger = await f.save({
      filter: { kinds: ["pr", "comment"], actions: ["opened", "created"] },
    });
    const pr = f.pr(23);
    const opened = await f.accept(trigger.id, trigger.credential, {
      ...pr,
      pull_request: { ...pr.pull_request, body: null },
    });
    await f.dispatch(opened);
    expect(f.row(opened)).toMatchObject({ state: "started" });
    const bug = await f.save({ filter: { kinds: ["issue"], actions: ["opened"] }, paths: {} });
    const reported = await f.accept(
      bug.id,
      bug.credential,
      { ...f.base, action: "opened", issue: { ...issue(f), body: null } },
      "issues",
    );
    await f.dispatch(reported);
    expect(f.row(reported)).toMatchObject({ state: "started" });
    f.setTokenUser(alice);
    const said = comment(f, "/run build");
    const asked = await f.accept(
      trigger.id,
      trigger.credential,
      { ...said, issue: { ...said.issue, body: null } },
      "issue_comment",
    );
    await f.dispatch(asked);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: asked }, f.req()),
    );
    expect(card.texts.map(({ name }) => name)).not.toContain("body");
    value(
      await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: asked, basis: card.basis },
        f.req(),
      ),
    );
    expect(f.row(asked)).toMatchObject({ state: "started" });
  }));

test("GitHub reviews a mapped PR text-only update", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    f.setEditor(alice);
    const trigger = await f.save({ paths: { revision: "pr.body" } });
    const start = await f.accept(trigger.id, trigger.credential, {
      ...f.pr(23, "edited"),
      changes: { body: { from: "Old" } },
    });
    await f.dispatch(start);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card.texts.map(({ name }) => name)).toContain("body");
    expect(f.runs()).toHaveLength(0);
  }));

test("a new body on an empty GitHub review invalidates the tap and honors the footer", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    f.setComment("");
    value(
      await f.services.projects["project.footer.save"](
        f.who,
        { project: f.project, ...DEFAULT_FOOTER },
        f.req(),
      ),
    );
    const trigger = await f.save({ filter: { kinds: ["review"] }, paths: {} });
    const start = await f.accept(
      trigger.id,
      trigger.credential,
      {
        ...f.pr(23, "submitted"),
        review: {
          id: 12,
          node_id: "PRR_12",
          user: alice,
          body: null,
          submitted_at: "2026-12-28T12:00:00Z",
        },
      },
      "pull_request_review",
    );
    await f.dispatch(start);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card.basis).toBeDefined();
    f.setComment(
      footerLine(DEFAULT_FOOTER.template, { pipeline: "Demo", step: "post", run: "abc" }),
    );
    expect(
      await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: start, basis: card.basis },
        f.req(),
      ),
    ).toMatchObject({ ok: false });
    expect(f.runs()).toHaveLength(0);
  }));

for (const scenario of ["failed check", "paused check", "outage after tap", "moved ref"] as const) {
  test(`GitHub workspace text review recovers after: ${scenario}`, () =>
    use(async (f) => {
      const originalFetch = fetch;
      const redirect = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
            originalFetch(String(input).replace(f.address, f.local), init),
          {
            preconnect: originalFetch.preconnect,
          },
        ),
      );
      try {
        f.setTokenUser(alice);
        value(
          await f.services.projects["project.trusted_repos.set"](
            f.who,
            { project: f.project, repos: [f.base.repository.html_url] },
            f.req(),
          ),
        );
        const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
        let failing = scenario === "failed check";
        let tip = commit(23);
        const pause = (on: boolean) =>
          f.services.system["system.pause"](f.who, { on, project: f.project }, f.req()).then(value);
        const backend = f.ports.backend;
        const launch = backend.launch;
        backend.launch = async (spec) => {
          const result = await launch(spec);
          if (spec.kind === "source_check") {
            if (!failing)
              backend.say(
                spec.execution,
                JSON.stringify({
                  commit: spec.env.RUNVO_GIT_REF === "main" ? tip : spec.env.RUNVO_GIT_REF,
                  onBranch: true,
                }),
              );
            backend.end(
              spec.execution,
              failing ? { success: false, output: "Could not resolve host" } : { success: true },
            );
          } else if (spec.kind === "checkout") backend.end(spec.execution, { success: true });
          return result;
        };
        const start = await f.accept(
          trigger.id,
          trigger.credential,
          comment(f, "/run build"),
          "issue_comment",
        );
        const open = (refresh?: boolean) =>
          f.services.door
            .handle(
              f.visitor,
              "trigger.text_review",
              { id: start, ...(refresh && { refresh }) },
              f.req(),
            )
            .then(value);

        const check = async (count: number) => {
          for (let i = 0; i < count; i++) await f.services.starts.check(start);
        };
        const heldAfterRecovery = scenario === "outage after tap";
        if (heldAfterRecovery) {
          f.store.change((tx) => {
            const row = tx.table("start_requests").get(start);
            if (row)
              tx.table("start_requests").replace(row, {
                ...row,
                githubRecoveryHold: "This arrived while Runvo was away. Start it?",
              });
          });
          await f.dispatch(start);
          value(
            await f.services.door.handle(
              f.visitor,
              "start.release",
              { ids: [start], start: true },
              f.req(),
            ),
          );
        }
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
        value(
          await f.services.door.handle(
            f.visitor,
            "trigger.decide_text",
            { id: start, basis: card.basis },
            f.req(),
          ),
        );
        if (scenario === "outage after tap") {
          await check(3);
          const checkout = f.row(start)?.checkExecution;
          f.failRepoOnce();
          await check(1);
          const deletes = f.store.change((tx) => {
            const jobs = [];
            for (
              let item = tx.jobs.take(f.clock.now(), 60);
              item;
              item = tx.jobs.take(f.clock.now(), 60)
            ) {
              if (item.job.do === "delete_check_file") jobs.push(item.job);
            }
            return jobs;
          });
          expect(deletes).toContainEqual(
            expect.objectContaining({
              execution: checkout,
              owner: expect.stringContaining(`${start}/checkout/`),
              epoch: 1,
            }),
          );
        }
        await check(3);
        expect(f.runs()).toHaveLength(0);
        if (heldAfterRecovery)
          expect(
            value(
              await f.services.door.handle(f.visitor, "start.held", { recovered: true }, f.req()),
            ).items,
          ).toEqual([]);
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
      Object.assign(
        (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
          originalFetch(String(input).replace(f.address, f.local), init),
        {
          preconnect: originalFetch.preconnect,
        },
      ),
    );
    try {
      f.setTokenUser(alice);
      value(
        await f.services.projects["project.trusted_repos.set"](
          f.who,
          { project: f.project, repos: [f.base.repository.html_url] },
          f.req(),
        ),
      );
      const saved = f.store.read((tx) => tx.table("pipeline_versions").get(`${f.pipeline}/1`));
      if (!saved) throw new Error("Pipeline missing.");
      const yaml = saved.yaml
        .replace(
          "  revision:",
          `  repo: {type: string, default: "${f.base.repository.html_url}"}\n  revision:`,
        )
        .replace(`repo: "${f.base.repository.html_url}"`, 'repo: "${{ inputs.repo }}"');
      const save = (basedOn: number, yaml: string) =>
        f.services.pipelines["pipeline.save"](
          f.who,
          { id: f.pipeline, project: f.project, basedOn, yaml },
          f.req(),
        ).then(value);
      await save(1, yaml);
      const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
      const start = await f.accept(
        trigger.id,
        trigger.credential,
        comment(f, "/run build"),
        "issue_comment",
      );
      await f.dispatch(start);
      const open = () =>
        f.services.door
          .handle(f.visitor, "trigger.text_review", { id: start }, f.req())
          .then(value);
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
      await save(
        2,
        yaml.replace("revision: {type: string}", "revision: {type: string, required: true}"),
      );
      const incomplete = await open();
      expect(incomplete.basis).toBeUndefined();
      expect(incomplete.reason).toBe('Input "revision" is required');
    } finally {
      redirect.mockRestore();
    }
  }, true));

const recoveryPath = "/api/v3/repos/team/repo/hooks";
const minute = 60_000;
const day = 24 * hour;

function githubDelivery(id: number, guid: string, at: number) {
  return {
    id,
    guid,
    delivered_at: new Date(at).toISOString(),
    redelivery: false,
    duration: 10,
    status: "failed to connect",
    status_code: 504,
    event: "pull_request",
    action: "opened",
    installation_id: null,
    repository_id: 5,
  };
}

function githubDetail(
  delivery: Omit<ReturnType<typeof githubDelivery>, "action"> & { action: string | null },
  url: string | undefined,
  payload: unknown,
  headers = {},
) {
  return {
    ...delivery,
    url,
    request: {
      headers: {
        "X-Github-Delivery": delivery.guid,
        "X-Github-Event": delivery.event,
        "X-Github-Hook-Id": "8",
        ...headers,
      },
      payload,
    },
    response: { headers: {}, payload: null },
  };
}

test.each([
  "valid",
  "record",
  "guid",
  "event",
  "other guid",
  "other event",
  "hook",
  "address",
  "duplicate header",
  "length",
])("GitHub recovery reads a delivery detail (%s)", (variant) =>
  use(async (f) => {
    const trigger = await f.save();
    const delivery = githubDelivery(40, f.clock.newId(), f.clock.now());
    const body = f.pr(40);
    const headerValue = f.clock.secret();
    const calls: string[] = [];
    f.setRecovery((request) => {
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      if (path === recoveryPath)
        return Response.json([{ id: 8, config: { url: trigger.address } }]);
      if (path === `${recoveryPath}/8/deliveries`) return Response.json([delivery]);
      if (path !== `${recoveryPath}/8/deliveries/40`) return new Response(null, { status: 504 });
      const headers = {
        "X-Hub-Signature-256": headerValue,
        ...(variant === "guid" && { "X-Github-Delivery": f.clock.newId() }),
        ...(variant === "event" && { "X-Github-Event": "issues" }),
        ...(variant === "hook" && { "X-Github-Hook-Id": "9" }),
        ...(variant === "duplicate header" && { "x-github-delivery": delivery.guid }),
        ...(variant === "length" && { "Content-Length": String(5 * 1024 * 1024 + 1) }),
      };
      return Response.json(
        githubDetail(
          {
            ...delivery,
            id: variant === "record" ? 41 : 40,
            guid: variant === "other guid" ? f.clock.newId() : delivery.guid,
            event: variant === "other event" ? "issues" : delivery.event,
          },
          variant === "address" ? "https://another.example" : trigger.address,
          body,
          headers,
        ),
      );
    });
    expect((await f.send(trigger.id, undefined, body, "pull_request", delivery.guid)).status).toBe(
      401,
    );
    await f.services.triggers.checkRepositoryHooks();
    expect(calls).toEqual([
      `GET ${recoveryPath}`,
      `GET ${recoveryPath}/8/deliveries`,
      `GET ${recoveryPath}/8/deliveries/40`,
    ]);
    const starts = f.store.read((tx) => tx.table("start_requests").find());
    if (variant !== "valid") {
      expect(starts).toHaveLength(0);
      expect((await f.list()).items[0]?.recovery?.missing).toMatchObject({
        since: Date.parse(delivery.delivered_at),
      });
      return;
    }
    const first = starts[0];
    if (!first) throw new Error("The missed delivery was not saved.");
    expect(f.authSeen.every(Boolean)).toBe(true);
    expect(
      f.store
        .read((tx) =>
          JSON.stringify([
            tx.table("triggers").find(),
            tx.table("trigger_events").find(),
            tx.table("audit").find(),
          ]),
        )
        .includes(headerValue),
    ).toBe(false);
    await f.dispatch(first.id);
    expect(f.runs()).toHaveLength(1);
    expect((await f.list()).items[0]?.recovery).toMatchObject({
      fetched: 1,
      fetchedOnly: { since: Date.parse(delivery.delivered_at), count: 1, rejected: false },
    });
    const proof = () => f.store.read((tx) => tx.table("triggers").get(trigger.id)?.githubDelivery);
    expect(proof()).toBeUndefined(); // Fetching says nothing about the public address.
    expect(
      await f.accept(trigger.id, trigger.credential, body, "pull_request", delivery.guid),
    ).toBe(first.id);
    await f.dispatch(first.id);
    expect(f.runs()).toHaveLength(1);
    expect((await f.list()).items[0]?.recovery?.fetchedOnly).toBeUndefined();
    expect(proof()).toEqual({ origin: "https://runvo-hooks.example.ts.net", proofVersion: 1 });
  }),
);

test.each(["404", "no payload", "cut off", "unavailable"])(
  "GitHub recovery checks the detail before choosing whether to resend (%s)",
  (answer) =>
    use(async (f) => {
      const trigger = await f.save();
      const delivery = githubDelivery(41, f.clock.newId(), f.clock.now());
      const calls: string[] = [];
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        if (pathname === recoveryPath)
          return Response.json([{ id: 8, config: { url: trigger.address } }]);
        if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
        calls.push(request.method);
        if (request.method === "POST") return new Response(null, { status: 202 });
        if (answer === "404" || answer === "unavailable")
          return new Response(null, { status: answer === "404" ? 404 : 502 });
        const detail = githubDetail(delivery, trigger.address, null);
        if (answer === "cut off") return new Response(JSON.stringify(detail).slice(0, -3));
        return Response.json(detail);
      });
      await f.services.triggers.checkRepositoryHooks();
      expect(calls).toEqual(answer === "unavailable" ? ["GET"] : ["GET", "POST"]);
      expect((await f.list()).items[0]?.recovery?.missing).toMatchObject({
        since: Date.parse(delivery.delivered_at),
      });
      expect(f.store.read((tx) => tx.table("start_requests").find())).toHaveLength(0);
    }),
);

test.each(["filter", "repository", "fork", "credential", "oversized", "old", "paused"])(
  "GitHub recovery applies the ordinary arrival checks (%s)",
  (scenario) =>
    use(async (f) => {
      const trigger = await f.save({ holdAfterMinutes: 15 });
      const pause = (on: boolean) =>
        f.services.system["system.pause"](f.who, { on, project: f.project }, f.req()).then(value);
      if (scenario === "paused") await pause(true);
      f.clock.pass(minute);
      const delivery = githubDelivery(42, f.clock.newId(), f.clock.now());
      if (scenario === "paused") {
        f.clock.pass(minute);
        await pause(false);
      }
      if (scenario === "old") f.clock.pass(16 * minute);
      if (scenario === "fork") f.setSource(9);
      const pr = f.pr(42, scenario === "filter" ? "closed" : "opened");
      const payload = {
        ...pr,
        ...(scenario === "repository" && {
          repository: {
            ...pr.repository,
            full_name: "another/repo",
            html_url: `${f.address}/another/repo`,
          },
        }),
        pull_request: {
          ...pr.pull_request,
          ...(scenario === "credential" && { node_id: f.access }),
          ...(scenario === "oversized" && { body: "é".repeat(5 * 512 * 1024) }),
        },
      };
      const posts: string[] = [];
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        if (request.method === "POST") posts.push(pathname);
        if (pathname === recoveryPath)
          return Response.json([{ id: 8, config: { url: trigger.address } }]);
        if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
        return Response.json(githubDetail(delivery, trigger.address, payload));
      });
      await f.services.triggers.checkRepositoryHooks();
      expect(posts).toEqual([]);
      const receipt = f.store.read((tx) => tx.table("start_requests").find()[0]?.id);
      if (scenario === "oversized") {
        expect(receipt).toBeUndefined();
        expect((await f.list()).items[0]?.recovery?.missing?.oversized).toBe(true);
        return;
      }
      if (!receipt) throw new Error("The delivery was not saved.");
      await f.dispatch(receipt);
      expect(f.runs()).toHaveLength(0);
      if (scenario === "fork")
        expect(f.row(receipt)).toMatchObject({
          state: "held",
          reason: "This pull request is from a fork.",
        });
      if (scenario === "old")
        expect(f.row(receipt)).toMatchObject({
          state: "held",
          githubRecoveredAt: Date.parse(delivery.delivered_at),
        });
      if (scenario === "paused")
        expect(f.row(receipt)).toMatchObject({ state: "held", reason: "Runvo was paused." });
      if (scenario === "filter") expect(f.row(receipt)?.state).toBe("skipped");
      if (scenario === "repository") expect(f.row(receipt)?.state).toBe("held");
      if (scenario === "credential") {
        const saved = f.store.read((tx) => tx.table("trigger_events").get(receipt));
        expect(saved?.payload === undefined).toBe(true);
        expect(saved?.problem).toBe("The event contains a credential and cannot be saved.");
      }
    }),
);

test("GitHub recovery checks after two minutes up to an hour and honors the API rate limit", () =>
  use(async (f) => {
    const trigger = await f.save();
    const start = f.clock.now();
    let delivery = githubDelivery(40, f.clock.newId(), start);
    let checks = 0;
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      const hook = { id: 8, config: { url: trigger.address } };
      if (pathname === recoveryPath) return Response.json([hook]);
      if (pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (pathname.endsWith("/deliveries")) {
        checks++;
        return Response.json([delivery]);
      }
      const headers =
        checks === 2
          ? {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String((start + 8 * minute) / 1000),
            }
          : undefined;
      return Response.json(githubDetail(delivery, trigger.address, f.pr(delivery.id)), { headers });
    });
    const tick = () => f.services.triggers.checkRepositoryHooks();
    const advance = (minutes: number) => {
      f.clock.pass(minutes * minute);
      delivery = githubDelivery(delivery.id + 1, f.clock.newId(), f.clock.now());
      return tick();
    };
    await tick();
    await advance(1);
    expect(checks).toBe(1);
    await advance(1);
    expect(checks).toBe(2);
    await advance(5);
    expect(checks).toBe(2);
    await advance(1);
    expect(checks).toBe(3);
    expect((await f.list()).items[0]?.recovery?.fetchedOnly).toMatchObject({
      since: start,
      count: 3,
    });
    for (let elapsed = 10; elapsed <= 60; elapsed += 2) await advance(2);
    expect(checks).toBe(29);
    await advance(2);
    expect(checks).toBe(29);
    await advance(8);
    expect(checks).toBe(30);
  }));

test("GitHub recovery rechecks the address before fetching from a cached hook", () =>
  use(async (f) => {
    const trigger = await f.save();
    const delivery = githubDelivery(40, f.clock.newId(), f.clock.now());
    let moved = false;
    const calls: string[] = [];
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      calls.push(pathname);
      const hook = {
        id: 8,
        config: { url: moved ? "https://another.example/hook" : trigger.address },
      };
      if (pathname === recoveryPath) return Response.json([hook]);
      if (pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (pathname.endsWith("/deliveries")) return Response.json(moved ? [delivery] : []);
      return Response.json(githubDetail(delivery, trigger.address, f.pr(40)));
    });
    await f.services.triggers.checkRepositoryHooks();
    calls.length = 0;
    moved = true;
    f.clock.pass(10 * minute);
    await f.services.triggers.checkRepositoryHooks();
    expect(calls).toEqual([`${recoveryPath}/8/deliveries`, `${recoveryPath}/8`]);
    expect(f.store.read((tx) => tx.table("start_requests").find())).toHaveLength(0);
    expect((await f.list()).items[0]?.recovery?.problem).toContain("could not find this webhook");
  }));

test("webhook recovery uses GitHub cursor pages, signed redelivery, deduplication, filters and age holds", () =>
  use(async (f) => {
    const trigger = await f.save();
    f.clock.pass(2 * hour);
    const deliveries = [
      {
        id: 40,
        guid: f.clock.newId(),
        delivered_at: new Date(f.clock.now() - minute).toISOString(),
        status_code: 502,
      },
      {
        id: 30,
        guid: f.clock.newId(),
        delivered_at: new Date(f.clock.now() - 2 * minute).toISOString(),
        status_code: 500,
      },
      {
        id: 20,
        guid: f.clock.newId(),
        delivered_at: new Date(f.clock.now() - 3 * minute).toISOString(),
        status_code: 204,
      },
      {
        id: 15,
        guid: f.clock.newId(),
        delivered_at: new Date(f.clock.now() - 4 * minute).toISOString(),
        status_code: 503,
      },
      {
        id: 10,
        guid: f.clock.newId(),
        delivered_at: new Date(f.clock.now() - 90 * minute).toISOString(),
        status_code: 0,
      },
    ];
    const posts: number[] = [];
    const received: string[] = [];
    const already = await f.accept(
      trigger.id,
      trigger.credential,
      f.pr(30),
      "pull_request",
      deliveries[1]?.guid,
    );
    f.setRecovery(async (request) => {
      const url = new URL(request.url);
      const hook = { id: 8, config: { url: trigger.address } };
      if (url.pathname === recoveryPath)
        return Response.json([{ id: 9, config: { url: `${trigger.address}-different` } }, hook]);
      if (url.pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (url.pathname === `${recoveryPath}/8/deliveries`) {
        if (url.searchParams.has("cursor")) return Response.json(deliveries.slice(2));
        const next = new URL(url);
        next.searchParams.set("cursor", "next_page");
        return Response.json(deliveries.slice(0, 2), {
          headers: { link: `<${next}>; rel="next"` },
        });
      }
      const delivery = deliveries.find(({ id }) => url.pathname.endsWith(`/${id}/attempts`));
      if (request.method !== "POST" || !delivery) return new Response(null, { status: 404 });
      posts.push(delivery.id);
      if (delivery.id === 40) {
        const unsigned = await f.send(
          trigger.id,
          undefined,
          f.pr(40),
          "pull_request",
          delivery.guid,
        );
        expect(unsigned.status).toBe(401);
      }
      received.push(
        await f.accept(
          trigger.id,
          trigger.credential,
          f.pr(delivery.id, delivery.id === 15 ? "closed" : "opened"),
          "pull_request",
          delivery.guid,
        ),
      );
      return new Response(null, { status: 202 });
    });
    value(await f.services.door.handle(f.visitor, "trigger.check", { id: trigger.id }, f.req()));
    expect(posts).toEqual([10, 15, 40]);
    for (const receipt of received) await f.dispatch(receipt);
    expect(f.row(already)?.state).toBe("pending");
    expect(received.map((receipt) => f.row(receipt)?.state)).toEqual([
      "held",
      "skipped",
      "started",
    ]);
    const held = value(
      await f.services.door.handle(
        f.visitor,
        "start.held",
        { project: f.project, recovered: true },
        f.req(),
      ),
    );
    expect(held.items[0]?.canStart).toBe(true);
    expect(held.items[0]).toMatchObject({
      about: "This arrived while Runvo was away. Start it?",
      recoveredAt: Date.parse(deliveries[4]?.delivered_at ?? ""),
    });
    expect((await f.list()).items[0]?.recovery).toMatchObject({
      fetched: 3,
      lastAt: f.clock.now(),
    });
    const reads = f.reads();
    await f.services.triggers.checkRepositoryHooks();
    expect(f.reads()).toBe(reads);
  }));

test("webhook recovery remembers GitHub hooks, checks every ten minutes and on return, and coalesces empty writes", () =>
  use(async (f) => {
    const trigger = await f.save();
    const paths: string[] = [];
    f.setRecovery((request) => {
      const path = new URL(request.url).pathname;
      paths.push(path);
      return Response.json(
        path === recoveryPath ? [{ id: 8, config: { url: trigger.address } }] : [],
      );
    });
    const tick = f.services.triggers.checkRepositoryHooks;
    const updated = () =>
      f.store.read((tx) => tx.table("triggers").get(trigger.id)?.recovery?.lastAt);
    const start = f.clock.now();
    await tick();
    expect(paths).toEqual([recoveryPath, `${recoveryPath}/8/deliveries`]);
    using database = new Database(join(f.root, "app.db"));
    database.run("CREATE TABLE observed_trigger_updates (updated INTEGER)");
    database.run(
      "CREATE TRIGGER observe_trigger_update AFTER UPDATE ON triggers BEGIN INSERT INTO observed_trigger_updates VALUES (1); END",
    );
    const writes = database.query("SELECT count(*) AS count FROM observed_trigger_updates");
    f.clock.pass(10 * minute - 1);
    await tick();
    expect(paths).toHaveLength(2);
    f.clock.pass(1);
    await tick();
    expect(paths).toHaveLength(3);
    expect(updated()).toBe(start);
    expect(writes.get()).toEqual({ count: 0 });
    expect((await f.list()).items[0]?.recovery?.lastAt).toBe(f.clock.now());
    f.setPublic(undefined);
    await tick();
    expect(paths).toHaveLength(3);
    f.setPublic(trigger.address?.split("/hooks/")[0]);
    await tick();
    expect(paths).toHaveLength(4);
    f.clock.pass(hour);
    await tick();
    expect(updated()).toBe(f.clock.now());
    expect(writes.get()).toEqual({ count: 1 });
    const reboot = makeServices(f.ports);
    await reboot.triggers.checkRepositoryHooks();
    expect(paths.slice(2)).toEqual(Array(4).fill(`${recoveryPath}/8/deliveries`));
  }));

test("webhook recovery shows the GitHub retention gap until the owner acknowledges the interval", () =>
  use(async (f) => {
    const trigger = await f.save();
    const from = f.clock.now();
    f.clock.pass(4 * day);
    f.setRecovery((request) =>
      Response.json(
        new URL(request.url).pathname === recoveryPath
          ? [{ id: 8, config: { url: trigger.address } }]
          : [],
      ),
    );
    await f.services.triggers.checkRepositoryHooks();
    const to = from + day;
    expect((await f.list()).items[0]?.recovery?.gap).toEqual({ from, to });
    expect(f.runs()).toHaveLength(0);
    await f.save({ repository: "team/another" }, trigger.id);
    expect((await f.list()).items[0]?.recovery?.gap).toEqual({ from, to });
    expect(
      (
        await f.services.door.handle(
          f.visitor,
          "trigger.ack_gap",
          { id: trigger.id, from, to: to - 1 },
          f.req(),
        )
      ).ok,
    ).toBe(false);
    value(
      await f.services.door.handle(
        f.visitor,
        "trigger.ack_gap",
        { id: trigger.id, from, to },
        f.req(),
      ),
    );
    expect((await f.list()).items[0]?.recovery?.gap).toBeUndefined();
  }));

test.each([403, 404])(
  "webhook recovery backs off when GitHub refuses with %i, says what is missing and resumes when the connection changes",
  (refusal) =>
    use(async (f) => {
      const trigger = await f.save();
      let allowed = false;
      f.setRecovery((request) => {
        if (!allowed) return Response.json({ message: f.access }, { status: refusal });
        return Response.json(
          new URL(request.url).pathname === recoveryPath
            ? [{ id: 8, config: { url: trigger.address } }]
            : [],
        );
      });
      const check = () =>
        f.services.triggers["trigger.check"](f.who, { id: trigger.id }, f.req()).then(value);
      const first = await check();
      expect(first.recovery?.problem).toContain("Read and write");
      expect(JSON.stringify(first).includes(f.access)).toBe(false);
      f.clock.pass(day - 1);
      expect(
        await f.services.triggers["trigger.check"](f.who, { id: trigger.id }, f.req()),
      ).toMatchObject({
        ok: false,
        problems: [{ text: expect.stringContaining("can try again after") }],
      });
      expect(f.reads()).toBe(1);
      f.clock.pass(1);
      await check();
      expect(f.reads()).toBe(2);
      allowed = true;
      const connection = f.store.read((tx) => tx.table("connections").find()[0]);
      if (!connection) throw new Error("Missing fixture connection.");
      value(
        await f.services.connections["connection.switch"](
          f.who,
          { id: connection.id, on: false },
          f.req(),
        ),
      );
      value(
        await f.services.connections["connection.switch"](
          f.who,
          { id: connection.id, on: true },
          f.req(),
        ),
      );
      expect((await check()).recovery?.problem).toBeUndefined();
      expect(f.reads()).toBe(4);
    }),
);

test("the wait that GitHub asks for begins with its answer", () =>
  use(async (f) => {
    const trigger = await f.save();
    const check = () => f.services.triggers["trigger.check"](f.who, { id: trigger.id }, f.req());
    f.setRecovery(() => {
      f.clock.pass(14_000);
      return new Response(null, { status: 429, headers: { "retry-after": "30" } });
    });
    await check();
    f.clock.pass(29_000);
    await check();
    expect(f.reads()).toBe(1);
    f.clock.pass(1000);
    await check();
    expect(f.reads()).toBe(2);
  }));

test("webhook recovery honors GitHub rate headers and runs at most two checks at once", () =>
  use(async (f) => {
    const triggers = await Promise.all(Array.from({ length: 20 }, () => f.save()));
    let open = 0;
    let peak = 0;
    let stopped = false;
    const firstTwo = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.setRecovery(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === recoveryPath) {
        open++;
        peak = Math.max(open, peak);
        if (open === 2) firstTwo.resolve();
        await release.promise;
        open--;
        if (!stopped)
          return new Response(null, {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String((f.clock.now() + minute) / 1000),
              "retry-after": "120",
            },
          });
        return Response.json(
          triggers.map((trigger, n) => ({ id: n + 1, config: { url: trigger.address } })),
        );
      }
      return Response.json([]);
    });
    const sweep = f.services.triggers.checkRepositoryHooks();
    await Promise.race([firstTwo.promise, sweep]);
    expect(await f.list()).toMatchObject({ items: expect.any(Array) });
    release.resolve();
    await sweep;
    expect(peak).toBe(2);
    expect(f.reads()).toBe(2);
    f.clock.pass(2 * minute - 1);
    stopped = true;
    await f.services.triggers.checkRepositoryHooks();
    expect(f.reads()).toBe(2);
    f.clock.pass(1);
    await f.services.triggers.checkRepositoryHooks();
    expect(f.reads()).toBe(42);
    expect(peak).toBe(2);
  }));

test("webhook recovery makes no requests for off, locked, standby or development installations or manual checks during a pause", () =>
  use(async (f) => {
    const trigger = await f.save();
    const tick = f.services.triggers.checkRepositoryHooks;
    const check = () => f.services.triggers["trigger.check"](f.who, { id: trigger.id }, f.req());
    value(
      await f.services.triggers["trigger.switch"](f.who, { id: trigger.id, on: false }, f.req()),
    );
    await tick();
    expect((await check()).ok).toBe(false);
    value(
      await f.services.triggers["trigger.switch"](f.who, { id: trigger.id, on: true }, f.req()),
    );
    value(
      await f.services.system["system.pause"](f.who, { project: f.project, on: true }, f.req()),
    );
    expect((await check()).ok).toBe(false);
    value(
      await f.services.system["system.pause"](f.who, { project: f.project, on: false }, f.req()),
    );
    f.store.change((tx) =>
      tx
        .table("settings")
        .add({ id: "standby", value: { backupAt: f.clock.now(), originals: ["original"] } }),
    );
    const standby = makeServices(f.ports);
    await standby.triggers.checkRepositoryHooks();
    expect((await standby.triggers["trigger.check"](f.who, { id: trigger.id }, f.req())).ok).toBe(
      false,
    );
    f.store.change((tx) => tx.table("settings").remove("standby"));
    const dev = makeServices({ ...f.ports, repositoryRecovery: false });
    await dev.triggers.checkRepositoryHooks();
    expect((await dev.triggers["trigger.check"](f.who, { id: trigger.id }, f.req())).ok).toBe(
      false,
    );
    f.store.change((tx) =>
      tx.table("settings").add({ id: "locked", value: "Locked for this test." }),
    );
    const locked = makeServices(f.ports);
    await locked.triggers.checkRepositoryHooks();
    expect((await locked.triggers["trigger.check"](f.who, { id: trigger.id }, f.req())).ok).toBe(
      false,
    );
    expect(f.reads()).toBe(0);
  }));

test("webhook recovery retrieves successful GitHub deliveries since backup after going live and after an address change", () =>
  use(async (f) => {
    const trigger = await f.save({ holdAfterMinutes: "never" });
    const backupAt = f.clock.now();
    const originalDelivery = f.clock.newId();
    f.clock.pass(1000);
    const originalReceipt = await f.accept(
      trigger.id,
      trigger.credential,
      f.pr(1),
      "pull_request",
      originalDelivery,
    );
    const files = join(f.root, "restore-files");
    const logs = join(f.root, "restore-logs");
    mkdirSync(files);
    mkdirSync(logs);
    const backup = join(f.root, "restore.rvb");
    await createBackup({
      to: backup,
      snapshot: (to) => f.store.snapshot(to),
      filesDir: files,
      logsDir: logs,
      now: backupAt,
      installation: "github-test",
    });
    const copy = join(f.root, "restore-copy");
    const { manifest } = value(verifyBackup(backup, { allowUnsealed: true, extractTo: copy }));
    const database = join(copy, "app", "app.db");
    const keysDir = join(f.root, "restore-keys");
    f.clock.pass(minute);
    value(
      prepareRestoredStore({
        database,
        installation: "recovery-restore",
        keysDir,
        manifest,
        now: f.clock.now(),
      }),
    );
    const store = openStore(database, "recovery-restore", 0);
    const vault = value(openVault(store, keysDir));
    let address = "https://first.example";
    const services = makeServices({ ...f.ports, store, vault, publicHooksAddress: () => address });
    const server = await serveHooks(services.triggers, f.clock, { hostname: host, port: 0 });
    try {
      await services.triggers.checkRepositoryHooks();
      expect(f.reads()).toBe(0);
      value(await services.system["system.go_live"](f.who, { confirmOriginalOff: true }, f.req()));
      const connection = store.read((tx) => tx.table("connections").find()[0]);
      if (!connection) throw new Error("Missing restored connection.");
      store.change((tx) =>
        tx.table("connections").replace(connection, {
          ...connection,
          on: true,
          sealed: vault.seal(f.access, connection.id, connection.version),
        }),
      );
      const restored = value(
        await services.triggers["trigger.save"](
          f.who,
          {
            id: trigger.id,
            pipeline: f.pipeline,
            kind: "github",
            on: true,
            settings: { ...trigger.settings, rotate: true },
          },
          f.req(),
        ),
      );
      const deliveries = [originalDelivery, f.clock.newId()];
      const received: string[] = [];
      let hook = 0;
      f.setRecovery(async (request) => {
        const path = new URL(request.url).pathname;
        if (path === recoveryPath)
          return Response.json([
            { id: ++hook, config: { url: `${address}/hooks/${restored.id}` } },
          ]);
        if (path.endsWith("/deliveries"))
          return Response.json(
            deliveries.slice(0, hook).map((guid, i) => ({
              id: i + 1,
              guid,
              delivered_at: new Date(backupAt + 1000).toISOString(),
              status_code: 202,
            })),
          );
        const attempt = /\/(\d+)\/attempts$/.exec(path);
        if (!attempt || request.method !== "POST") return new Response(null, { status: 404 });
        received.push(
          await f.accept(
            restored.id,
            restored.credential,
            f.pr(Number(attempt[1])),
            "pull_request",
            deliveries[Number(attempt[1]) - 1],
            server.port,
          ),
        );
        return new Response(null, { status: 202 });
      });
      await services.triggers.checkRepositoryHooks();
      address = "https://second.example";
      await services.triggers.checkRepositoryHooks();
      expect(received).toHaveLength(2);
      expect(received[0]).toBe(originalReceipt);
      for (const receipt of received) await services.triggers.dispatchGitHub(receipt);
      expect(
        value(
          await services.starts["start.held"](f.who, { project: f.project }, f.req()),
        ).items.map((item) => item.about),
      ).toEqual(Array(2).fill("This arrived during webhook recovery. Start it?"));
      expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    } finally {
      server.stop();
      store.close();
    }
  }));

test("webhook recovery remembers the provider time across a restart and uses the trigger’s hold age", () =>
  use(async (f) => {
    const trigger = await f.save({ holdAfterMinutes: 15 });
    const delivery = f.clock.newId();
    f.clock.pass(30 * minute);
    const deliveredAt = new Date(f.clock.now() - 20 * minute).toISOString();
    let posts = 0;
    f.setRecovery((request) => {
      if (request.method === "POST") {
        posts++;
        return new Response(null, { status: 202 });
      }
      const path = new URL(request.url).pathname;
      return Response.json(
        path === recoveryPath
          ? [{ id: 8, config: { url: trigger.address } }]
          : [{ id: 1, guid: delivery, delivered_at: deliveredAt, status_code: 504 }],
      );
    });
    await f.services.triggers.checkRepositoryHooks();
    expect(posts).toBe(1);
    expect((await f.list()).items[0]?.recovery?.fetched).toBe(0);
    const reboot = makeServices(f.ports);
    const server = await serveHooks(reboot.triggers, f.clock, { hostname: host, port: 0 });
    try {
      const receipt = await f.accept(
        trigger.id,
        trigger.credential,
        f.pr(23),
        "pull_request",
        delivery,
        server.port,
      );
      await reboot.triggers.dispatchGitHub(receipt);
      expect(f.row(receipt)).toMatchObject({
        state: "held",
        reason: "This arrived while Runvo was away. Start it?",
        githubRecoveredAt: Date.parse(deliveredAt),
      });
      await reboot.triggers.checkRepositoryHooks();
      expect(posts).toBe(1);
      expect((await f.list()).items[0]?.recovery?.fetched).toBe(1);
    } finally {
      server.stop();
    }
  }));

test("webhook recovery ignores deliveries attempted while the trigger was off", () =>
  use(async (f) => {
    const trigger = await f.save();
    const guid = f.clock.newId();
    f.setRecovery((request) => {
      const path = new URL(request.url).pathname;
      if (path === recoveryPath)
        return Response.json([{ id: 8, config: { url: trigger.address } }]);
      if (request.method === "POST") return new Response(null, { status: 202 });
      return Response.json([
        {
          id: 1,
          guid,
          delivered_at: new Date(f.clock.now() - minute).toISOString(),
          status_code: 401,
        },
      ]);
    });
    const switchTo = (on: boolean) =>
      f.services.triggers["trigger.switch"](f.who, { id: trigger.id, on }, f.req()).then(value);
    await switchTo(false);
    f.clock.pass(2 * minute);
    await switchTo(true);
    await f.services.triggers.checkRepositoryHooks();
    expect(f.reads()).toBe(2);
  }));

test.each(["available again", "expired"])(
  "webhook recovery keeps fetching after three resends (%s)",
  (outcome) =>
    use(async (f) => {
      const trigger = await f.save();
      const delivery = { ...githubDelivery(1, f.clock.newId(), f.clock.now()), status_code: 413 };
      let resends = 0;
      let reads = 0;
      let payloadAvailable = false;
      f.setRecovery((request) => {
        const path = new URL(request.url).pathname;
        if (path === recoveryPath)
          return Response.json([{ id: 8, config: { url: trigger.address } }]);
        if (request.method === "POST") {
          resends++;
          return new Response(null, { status: 202 });
        }
        if (path === `${recoveryPath}/8`)
          return Response.json({ id: 8, config: { url: trigger.address } });
        if (path.endsWith("/deliveries")) return Response.json(payloadAvailable ? [] : [delivery]);
        reads++;
        if (payloadAvailable)
          return Response.json(githubDetail(delivery, trigger.address, f.pr(1)));
        return new Response(null, { status: 404 });
      });
      for (let elapsed = 0; elapsed <= 130; elapsed += 10) {
        await f.services.triggers.checkRepositoryHooks();
        f.clock.pass(10 * minute);
      }
      expect(resends).toBe(3);
      expect(reads).toBe(5);
      expect((await f.list()).items[0]?.recovery?.missing?.oversized).toBe(true);
      expect(f.runs()).toHaveLength(0);
      if (outcome === "available again") {
        payloadAvailable = true;
        f.clock.pass(50 * minute);
        await makeServices(f.ports).triggers.checkRepositoryHooks();
        expect(reads).toBe(6);
        expect(resends).toBe(3);
        expect(f.store.read((tx) => tx.table("start_requests").find())).toHaveLength(1);
        expect((await f.list()).items[0]?.recovery).toMatchObject({ fetched: 1 });
        return;
      }
      f.clock.pass(3 * day);
      await f.services.triggers.checkRepositoryHooks();
      expect(reads).toBe(5);
      expect((await f.list()).items[0]?.recovery).toMatchObject({
        gap: { from: Date.parse(delivery.delivered_at) },
      });
    }),
);

test("webhook recovery uses the original time when a recent GitHub attempt is a retry", () =>
  use(async (f) => {
    const trigger = await f.save();
    const guid = f.clock.newId();
    const original = f.clock.now();
    const hook = { id: 8, config: { url: trigger.address } };
    f.clock.pass(10 * minute);
    f.setRecovery((request) =>
      Response.json(new URL(request.url).pathname === recoveryPath ? [hook] : []),
    );
    await f.services.triggers.checkRepositoryHooks();
    f.clock.pass(2 * hour);
    let received: string | undefined;
    f.setRecovery(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === recoveryPath) return Response.json([hook]);
      if (url.pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (request.method === "POST") {
        received = await f.accept(trigger.id, trigger.credential, f.pr(1), "pull_request", guid);
        return new Response(null, { status: 202 });
      }
      if (url.searchParams.has("cursor"))
        return Response.json([
          {
            id: 1,
            guid,
            redelivery: false,
            delivered_at: new Date(original).toISOString(),
            status_code: 504,
          },
        ]);
      return Response.json(
        [
          {
            id: 2,
            guid,
            redelivery: true,
            delivered_at: new Date(f.clock.now()).toISOString(),
            status_code: 502,
          },
        ],
        {
          headers: { link: `<${url.origin}${url.pathname}?cursor=older>; rel="next"` },
        },
      );
    });
    await f.services.triggers.checkRepositoryHooks();
    if (!received) throw new Error("No delivery arrived.");
    await f.dispatch(received);
    expect(f.row(received)).toMatchObject({ state: "held", githubRecoveredAt: original });
    expect(f.runs()).toHaveLength(0);
  }));

test("Check now upgrades a queued GitHub check that is not due yet", () =>
  use(async (f) => {
    const trigger = await f.save();
    const check = (id: typeof trigger.id) =>
      f.services.triggers["trigger.check"](f.who, { id }, f.req()).then(value);
    f.setRecovery((request) =>
      Response.json(
        new URL(request.url).pathname === recoveryPath
          ? [{ id: 8, config: { url: trigger.address } }]
          : [],
      ),
    );
    await check(trigger.id);
    f.clock.pass(1000);
    const others = [await f.save(), await f.save()];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let open = 0;
    f.setRecovery(async (request) => {
      if (new URL(request.url).pathname !== recoveryPath) return Response.json([]);
      if (++open === 2) entered.resolve();
      await release.promise;
      return Response.json(
        others.map((item, i) => ({ id: i + 10, config: { url: item.address } })),
      );
    });
    const occupying = Promise.all(others.map(({ id }) => check(id)));
    await entered.promise;
    const sweep = f.services.triggers.checkRepositoryHooks();
    const manual = check(trigger.id);
    release.resolve();
    await Promise.all([occupying, sweep]);
    expect((await manual).recovery?.lastAt).toBe(f.clock.now());
  }));

test("failed webhook checks keep the last successful time and never report provider details", () =>
  use(async (f) => {
    const trigger = await f.save();
    const check = () =>
      f.services.triggers["trigger.check"](f.who, { id: trigger.id }, f.req()).then(value);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      f.setRecovery((request) =>
        Response.json(
          new URL(request.url).pathname === recoveryPath
            ? [{ id: 8, config: { url: trigger.address } }]
            : [],
        ),
      );
      const successful = f.clock.now();
      await check();
      f.clock.pass(minute);
      f.setRecovery(() =>
        Response.json({ message: f.access, body: trigger.credential }, { status: 500 }),
      );
      const failed = await check();
      expect(failed.recovery).toMatchObject({
        lastAt: successful,
        problem: expect.stringContaining("could not finish"),
      });
      const rebooted = makeServices(f.ports);
      const restored = value(
        await rebooted.triggers["trigger.list"](
          f.who,
          { pipeline: f.pipeline, kind: "github" },
          f.req(),
        ),
      );
      expect(restored.items[0]?.recovery?.lastAt).toBe(successful);
      const reported = JSON.stringify([failed, log.mock.calls, warn.mock.calls, error.mock.calls]);
      expect(reported.includes(f.access)).toBe(false);
      if (!trigger.credential) throw new Error("The fixture did not create a webhook credential.");
      expect(reported.includes(trigger.credential)).toBe(false);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  }));

test("a late address change does not revive old restore recovery", () =>
  use(async (f) => {
    const trigger = await f.save();
    const restoredAt = f.clock.now() - 60 * day;
    const originalAddress = new URL(trigger.address ?? "").origin;
    f.store.change((tx) => {
      const row = tx.table("triggers").get(trigger.id);
      if (!row) throw new Error("Missing trigger.");
      tx.table("triggers").replace(row, {
        ...row,
        recovery: {
          since: f.clock.now(),
          lastAt: f.clock.now(),
          restoreAt: restoredAt,
          restoreCompleteAt: restoredAt,
          restoreCompleteAddress: originalAddress,
        },
      });
    });
    f.setPublic("https://new-hook.example");
    const receipt = await f.accept(trigger.id, trigger.credential, f.pr(1));
    await f.dispatch(receipt);
    expect(f.row(receipt)?.state).toBe("started");
    f.setRecovery((request) =>
      Response.json(
        new URL(request.url).pathname === recoveryPath
          ? [{ id: 8, config: { url: `https://new-hook.example/hooks/${trigger.id}` } }]
          : [],
      ),
    );
    await f.services.triggers.checkRepositoryHooks();
    expect((await f.list()).items[0]?.recovery?.gap).toBeUndefined();
  }));

test("the recovered Inbox cursor visits every held message once", () =>
  use(async (f) => {
    const trigger = await f.save();
    const receipt = await f.accept(trigger.id, trigger.credential, f.pr(1));
    const ids = Array.from(
      { length: 53 },
      (_, i) => `github:recovered-${String(i).padStart(3, "0")}`,
    );
    f.store.change((tx) => {
      const rows = tx.table("start_requests");
      const event = rows.get(receipt);
      if (!event) throw new Error("Missing accepted event.");
      for (const id of ids)
        rows.add({
          ...event,
          id,
          state: "held",
          githubRecoveryHold: "Held for recovery.",
          githubPaused: true,
        });
    });
    const page = (next?: string) =>
      f.services.starts["start.held"](
        f.who,
        { recovered: true, project: f.project, next },
        f.req(),
      ).then(value);
    const first = await page();
    expect(first.items).toHaveLength(50);
    expect(first.next).toBeDefined();
    const second = await page(first.next);
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(ids.toReversed());
    expect(second.next).toBeUndefined();
  }));

test("restored recovery reads an old webhook without resending to its old address", () =>
  use(async (f) => {
    const trigger = await f.save();
    const priorUrl = new URL(trigger.address ?? "");
    const since = f.clock.now();
    f.clock.pass(2 * minute);
    f.store.change((tx) => {
      const row = tx.table("triggers").get(trigger.id);
      if (!row) throw new Error("Missing trigger.");
      tx.table("triggers").replace(row, {
        ...row,
        recovery: { since, restoreAt: since, restoreOriginalAddress: priorUrl.origin },
      });
    });
    f.setPublic("https://restored-hook.example");
    const calls: string[] = [];
    const guid = f.clock.newId();
    f.setRecovery((request) => {
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      if (path === recoveryPath)
        return Response.json([
          { id: 8, config: { url: priorUrl.href } },
          { id: 9, config: { url: `https://restored-hook.example/hooks/${trigger.id}` } },
        ]);
      return Response.json(
        path === `${recoveryPath}/8/deliveries`
          ? [{ id: 1, guid, delivered_at: new Date(since + 1000).toISOString(), status_code: 202 }]
          : [],
      );
    });
    await f.services.triggers.checkRepositoryHooks();
    expect(calls).toContain(`GET ${recoveryPath}/8/deliveries`);
    expect(calls).toContain(`GET ${recoveryPath}/9/deliveries`);
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
    expect((await f.list()).items[0]?.recovery?.gap).toEqual({ from: since, to: f.clock.now() });
  }));

test("outside forks stay isolated through provider checkout, a moved head, and run approval", () =>
  use(async (f) => {
    const originalFetch = fetch;
    let limited = false;
    let limitedCalls = 0;
    let limitOnCheckout = false;
    const redirect = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          if (limited && String(input).endsWith("/repos/team/repo")) {
            limitedCalls++;
            return Promise.resolve(
              new Response(null, { status: 429, headers: { "retry-after": "60" } }),
            );
          }
          return originalFetch(String(input).replace(f.address, f.local), init);
        },
        {
          preconnect: originalFetch.preconnect,
        },
      ),
    );
    try {
      const upstream = f.base.repository.html_url;
      value(
        await f.services.projects["project.trusted_repos.set"](
          f.who,
          { project: f.project, repos: [upstream] },
          f.req(),
        ),
      );
      const t = await f.save({ paths: { pull_request: "pr.number", revision: "commit" } });
      f.setSource(9);
      const start = await f.accept(t.id, t.credential, f.pr(23));
      await f.dispatch(start);
      const open = () =>
        f.services.door
          .handle(f.visitor, "trigger.text_review", { id: start }, f.req())
          .then(value);

      const decide = (basis?: string) =>
        f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis }, f.req());
      expect(value(await f.services.inbox["inbox.list"](f.who, {}, f.req())).textReviews).toEqual([
        expect.objectContaining({ id: start, outside: true }),
      ]);
      const original = await open();
      expect(original).toMatchObject({
        outside: true,
        fork: true,
        commit: commit(23),
        repository: upstream,
        pipelineVersion: 1,
        inputs: { pull_request: 7, revision: commit(23) },
        hosts: { build: [] },
        texts: expect.arrayContaining([
          expect.objectContaining({ value: subject.title, author: "alice (#1)", editor: null }),
        ]),
      });
      expect(original.basis).toBeDefined();
      f.setHead(24);
      expect(await decide(original.basis)).toMatchObject({
        ok: false,
        problems: [expect.objectContaining({ code: "changed_meanwhile" })],
      });
      expect(f.runs()).toHaveLength(0);
      const updated = await open();
      expect(updated.commit).toBe(commit(24));
      expect(updated.basis).toBeDefined();
      const backend = f.ports.backend;
      const launch = backend.launch;
      const checks: unknown[] = [];
      let expected = commit(24);
      let mapBranch = false;
      backend.launch = async (spec) => {
        const result = await launch(spec);
        checks.push([spec.kind, spec.env, spec.hosts]);
        if (spec.kind === "source_check")
          backend.say(spec.execution, JSON.stringify({ commit: expected, onBranch: false }));
        if (spec.kind === "checkout" && expected === commit(24)) f.setHead(25);
        if (spec.kind === "checkout" && mapBranch) {
          mapBranch = false;
          await f.save({ paths: { pull_request: "pr.number", revision: "branch" } }, t.id);
        }
        if (spec.kind === "checkout" && limitOnCheckout) limited = true;
        backend.end(spec.execution, { success: true });
        return result;
      };
      value(await decide(updated.basis));
      for (let n = 0; n < 4; n++) await f.services.starts.check(start);
      expect(checks).toEqual([
        [
          "source_check",
          { RUNVO_GIT_URL: upstream, RUNVO_GIT_REF: "refs/pull/7/head" },
          ["git.example"],
        ],
        [
          "checkout",
          {
            RUNVO_GIT_URL: upstream,
            RUNVO_GIT_COMMIT: commit(24),
            RUNVO_GIT_PULL_REF: "refs/pull/7/head",
          },
          ["git.example"],
        ],
      ]);
      expect(f.runs()).toHaveLength(0);
      expect(f.row(start)).toMatchObject({
        state: "held",
        reason: "The event changed during the code check. Read it again.",
      });
      expect(f.row(start)?.pullRef).toBeUndefined();
      const latest = await open();
      expected = commit(25);
      expect(latest.commit).toBe(expected);
      expect(latest.basis).toBeDefined();
      mapBranch = true;
      value(await decide(latest.basis));
      for (let n = 0; n < 4; n++) await f.services.starts.check(start);
      expect(f.runs()).toHaveLength(0);
      expect(f.row(start)).toMatchObject({
        state: "held",
        reason: "The trigger changed during the code check. Read it again.",
      });
      const remapped = await open();
      expect(remapped.inputs).toEqual({ pull_request: 7, revision: "feature" });
      expect(remapped.basis).toBeDefined();
      expect(remapped.basis).not.toBe(latest.basis);
      limitOnCheckout = true;
      value(await decide(remapped.basis));
      for (let n = 0; n < 4; n++) await f.services.starts.check(start);
      expect(f.runs()).toHaveLength(0);
      const waiting = f.row(start);
      expect(waiting).toMatchObject({
        state: "checking",
        checkPublished: true,
        reason: expect.stringContaining("request limit"),
      });
      const calls = limitedCalls;
      expect(await open()).toMatchObject({
        checking: true,
        reason: expect.stringContaining("request limit"),
      });
      await f.services.starts.check(start);
      expect(limitedCalls).toBe(calls);
      limitOnCheckout = limited = false;
      f.clock.pass(60_001);
      await f.services.starts.check(start);
      const [run] = f.runs();
      if (!run) throw new Error("No run was started.");
      expect(run).toMatchObject({ trust: "untrusted", commit: expected });
      const view = value(await f.services.door.handle(f.visitor, "run.get", { id: run.id }));
      expect(view.outsideReason).toBe("This pull request is from a fork.");
      expect((await decide(updated.basis)).ok).toBe(false);
      expect(f.runs()).toHaveLength(1);
      expect(f.store.read((tx) => tx.table("confirmed_texts").find())).toEqual([]);
      f.store.change((tx) =>
        tx.table("runs").replace(run, {
          ...run,
          state: "succeeded",
          facts: { ...run.facts, state: "succeeded" },
        }),
      );
      f.clock.pass(120_000);
      const restartAt = f.clock.now();
      const restart = (confirmWaiting?: boolean) =>
        f.services.door.handle(
          f.visitor,
          "run.press",
          { id: run.id, basis: String(run.facts.basis), button: "restart_run", confirmWaiting },
          f.req(),
        );
      const { review } = value(await restart(false));
      if (!review) throw new Error("No restart review.");
      const card = value(
        await f.services.door.handle(f.visitor, "trigger.text_review", { id: review }, f.req()),
      );
      expect(card.basis).toBeDefined();
      value(
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id: review, basis: card.basis },
          f.req(),
        ),
      );
      const waitingOnRun = () =>
        f.services.door
          .handle(
            f.visitor,
            "start.waiting",
            {
              restartOf: run.id,
              recent: true,
            },
            f.req(),
          )
          .then(value);
      expect(f.row(review)?.restartOf).toBe(run.id);
      const first = await waitingOnRun();
      expect(await restart(false)).toMatchObject({
        ok: false,
        problems: [{ code: "matching_start" }],
      });
      const second = value(await restart(true)).review;
      expect({
        first: first.items,
        distinctReview: Boolean(second && second !== review),
      }).toMatchObject({
        first: [{ id: review, restartOf: run.id, restartAt: run.begin, at: restartAt }],
        distinctReview: true,
      });
      if (!second) throw new Error("No second restart review.");
      f.store.change((tx) => {
        const requests = tx.table("start_requests");
        const saved = requests.get(review);
        if (!saved?.outsideAgain) throw new Error("No saved outside restart.");
        requests.replace(saved, {
          ...saved,
          outsideAgain: { ...saved.outsideAgain, requestedAt: undefined },
        });
      });
      expect((await waitingOnRun()).items).toMatchObject([{ id: review, at: restartAt }]);
      const secondCard = value(
        await f.services.door.handle(f.visitor, "trigger.text_review", { id: second }, f.req()),
      );
      value(
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id: second, basis: secondCard.basis },
          f.req(),
        ),
      );
      expect((await waitingOnRun()).items.map(({ id }) => id).sort()).toEqual(
        [review, second].sort(),
      );
      for (const id of [review, second])
        for (let n = 0; n < 4; n++) await f.services.starts.check(id);
      const completed = await waitingOnRun();
      expect(completed.items).toEqual([]);
      expect(f.runs()).toHaveLength(3);
      expect(completed.recent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: review, run: expect.any(String) }),
          expect.objectContaining({ id: second, run: expect.any(String) }),
        ]),
      );
    } finally {
      redirect.mockRestore();
    }
  }, true));

test("opening an outside issue dates its code check when the owner opens it", () =>
  use(async (f) => {
    const originalFetch = fetch;
    const redirect = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
          originalFetch(String(input).replace(f.address, f.local), init),
        { preconnect: originalFetch.preconnect },
      ),
    );
    try {
      const bot = { id: 123, login: "ci[bot]", type: "Bot" };
      f.setAuthor(bot);
      const trigger = await f.save({ filter: { kinds: ["issue"] }, paths: {} });
      const start = await f.accept(
        trigger.id,
        trigger.credential,
        { ...f.base, action: "opened", sender: bot, issue: { ...issue(f), user: bot } },
        "issues",
      );
      await f.dispatch(start);
      expect(f.row(start)).toMatchObject({ state: "held", outside: expect.any(Object) });
      f.clock.pass(1_000);
      const card = value(
        await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
      );
      expect(card.reason).toBe("Runvo is checking the repository.");
      expect(f.row(start)).toMatchObject({ state: "checking", reasonSince: f.clock.now() });
    } finally {
      redirect.mockRestore();
    }
  }, true));

test("outside events are limited, expire, and require a signed-in owner to run or discard", () =>
  use(async (f) => {
    const t = await f.save({
      filter: { kinds: ["comment"], commentBeginsWith: "/run" },
      paths: {},
    });
    f.setEditor(bob);
    for (let n = 0; n < 21; n++) {
      const event = comment(f, "/run build", false);
      const start = await f.accept(
        t.id,
        t.credential,
        { ...event, comment: { ...event.comment, id: 100 + n } },
        "issue_comment",
      );
      await f.dispatch(start);
    }
    const list = () => f.services.inbox["inbox.list"](f.who, {}, f.req()).then(value);
    const inbox = await list();
    expect(inbox.textReviews).toHaveLength(20);
    expect(inbox.outsideOverflow).toBe(1);
    const [item, another] = inbox.textReviews ?? [];
    if (!item || !another) throw new Error("Outside cards are missing.");
    const check = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: item.id }, f.req()),
    );
    expect(check.basis).toBeDefined();
    for (const caller of [
      f.who,
      { ...f.who, entry: "telegram" as const },
      { ...f.who, entry: "main_agent" as const },
      {
        ...f.who,
        entry: "cli" as const,
        key: {
          id: "key",
          name: "Automation",
          may: "read_and_run" as const,
          projects: "all" as const,
        },
      },
    ]) {
      const visitor = { ...f.visitor, caller, session: undefined };
      for (const basis of [check.basis, undefined]) {
        expect(
          (
            await f.services.door.handle(
              visitor,
              "trigger.decide_text",
              { id: item.id, basis },
              f.req(),
            )
          ).ok,
        ).toBe(false);
      }
    }
    value(
      await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: item.id, basis: check.basis },
        f.req(),
      ),
    );
    value(
      await f.services.door.handle(f.visitor, "trigger.decide_text", { id: another.id }, f.req()),
    );
    expect(
      f.store.read((tx) =>
        tx
          .table("audit")
          .find({ action: "trigger.decide_text", allowed: true })
          .map(({ about }) => about),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Run it:"),
        expect.stringContaining("Discard:"),
      ]),
    );
    f.clock.pass(14 * 24 * hour);
    expect(await list()).toEqual({ items: [] });
    expect(
      (await f.services.door.handle(f.visitor, "trigger.text_review", { id: item.id }, f.req())).ok,
    ).toBe(false);
  }));

test("an unmatched newer PR push withdraws the older comment's outside card even if the provider head moved again", () =>
  use(async (f) => {
    const trigger = await f.save({
      filter: { kinds: ["comment"], commentBeginsWith: "/run" },
      paths: {},
    });
    f.setSource(9);
    const start = await f.accept(
      trigger.id,
      trigger.credential,
      comment(f, "/run build", true),
      "issue_comment",
    );
    await f.dispatch(start);
    const { basis } = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(basis).toBeDefined();
    f.setHead(25);
    const push = await f.accept(trigger.id, trigger.credential, f.pr(24, "synchronize"));
    await f.dispatch(push);
    expect(f.row(start)).toMatchObject({
      state: "refused",
      problem: "A newer push replaced this event.",
    });
    expect(
      (
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id: start, basis },
          f.req(),
        )
      ).ok,
    ).toBe(false);
    expect(f.runs()).toHaveLength(0);
  }));

test.each([false, true])(
  "an older pending PR delivery cannot leave a second outside card after a push (handled first: %s)",
  (first) =>
    use(async (f) => {
      const trigger = await f.save();
      f.setSource(9);
      const older = await f.accept(trigger.id, trigger.credential, f.pr(23));
      f.setPermissionUnavailable(true);
      await f.dispatch(older);
      expect(f.row(older)?.state).toBe("pending");
      f.setPermissionUnavailable(false);
      f.setHead(24);
      const newer = await f.accept(trigger.id, trigger.credential, f.pr(24, "synchronize"));
      if (first) await f.dispatch(older);
      await f.dispatch(newer);
      if (!first) await f.dispatch(older);
      expect(value(await f.services.inbox["inbox.list"](f.who, {}, f.req())).textReviews).toEqual([
        expect.objectContaining({ id: newer, outside: true }),
      ]);
    }),
);

test("a permission outage keeps trusted deliveries releasable and shared-account reviews intact", () =>
  use(async (f) => {
    const trigger = await f.save();
    const pending = await f.accept(trigger.id, trigger.credential, f.pr(23));
    f.setPermissionUnavailable(true);
    await f.dispatch(pending);
    await f.dispatch(pending);
    expect(f.row(pending)).toMatchObject({ state: "held", githubPaused: true });
    expect(f.row(pending)?.outside).toBeUndefined();
    f.setPermissionUnavailable(false);
    expect((await release(f, pending)).ok).toBe(true);
    await f.dispatch(pending);
    expect(f.runs()[0]?.trust).toBe("trusted");

    f.setTokenUser(alice);
    const comments = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const start = await f.accept(
      comments.id,
      comments.credential,
      comment(f, "/run build"),
      "issue_comment",
    );
    await f.dispatch(start);
    const open = () =>
      f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()).then(value);
    expect((await open()).basis).toBeDefined();
    f.setPermissionUnavailable(true);
    expect(await open()).toMatchObject({ reason: "Runvo could not reach GitHub. Try again." });
    expect(f.row(start)?.outside).toBeUndefined();
    f.setPermissionUnavailable(false);
    const card = await open();
    expect(card.basis).toBeDefined();
    value(
      await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: start, basis: card.basis },
        f.req(),
      ),
    );
    expect(f.runs().every(({ trust }) => trust === "trusted")).toBe(true);
  }));

test("an outside PR editor needs review even when its text is not mapped", () =>
  use(async (f) => {
    const trigger = await f.save({ filter: { kinds: ["pr"] }, paths: {} });
    f.setEditor(bob);
    const edited = { ...f.pr(23, "edited"), changes: { title: { from: "Old title" } } };
    const start = await f.accept(trigger.id, trigger.credential, edited);
    await f.dispatch(start);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card).toMatchObject({
      outside: true,
      inputs: { pull_request: 0 },
      texts: expect.arrayContaining([expect.objectContaining({ editor: "bob (#2)" })]),
    });
    expect(card.basis).toBeDefined();
  }));

test("outside cards use the current compiled version and list the blocking step", () =>
  use(async (f) => {
    const trigger = await f.save();
    f.setSource(9);
    const start = await f.accept(trigger.id, trigger.credential, f.pr(23));
    await f.dispatch(start);
    const open = () =>
      f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()).then(value);
    const first = await open();
    expect(first.basis).toBeDefined();
    value(
      await f.services.pipelines["pipeline.save"](
        f.who,
        {
          id: f.pipeline,
          project: f.project,
          basedOn: 1,
          yaml: "version: 1\nname: Build\ninputs: {pull_request: {type: number}}\nsteps: [{id: deploy, type: script, image: alpine:3, secrets: [DEPLOY_TOKEN], run: echo deploy}]",
        },
        f.req(),
      ),
    );
    expect(
      (
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id: start, basis: first.basis },
          f.req(),
        )
      ).ok,
    ).toBe(false);
    const card = await open();
    expect(card).toMatchObject({
      outside: true,
      pipelineVersion: 2,
      blocked: 'Step "deploy" uses secrets.',
    });
    expect(card.basis).toBeUndefined();
    expect(f.runs()).toHaveLength(0);
  }));

test("an approved outside start is refused when its pipeline turns out to need a secret", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    f.setEditor(bob);
    const { actor } = f.visitor.caller;
    if (!("user" in actor)) throw new Error("The owner is not signed in.");
    const account = { id: "41", name: "Owner", user: actor.user };
    f.store.change((tx) =>
      tx.table("telegram_bot").add({
        id: "telegram",
        generation: "g",
        on: true,
        projects: "all",
        notices: ["waiting", "failed"],
        account,
      }),
    );
    const start = await f.accept(t.id, t.credential, comment(f, "/run build"), "issue_comment");
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({ state: "held", outside: {} });
    expect(f.store.read((tx) => tx.table("telegram_messages").find())).toEqual([]);
    const result = f.store.change((tx) => {
      const versions = tx.table("pipeline_versions");
      const saved = versions.find()[0];
      const row = tx.table("start_requests").get(start);
      if (!saved || !row) throw new Error("The held event is missing.");
      const steps = saved.compiled.steps.map((item) =>
        item.step.type === "script"
          ? { ...item, step: { ...item.step, secrets: ["DEPLOY"] } }
          : item,
      );
      versions.replace(saved, { ...saved, compiled: { ...saved.compiled, steps } });
      const approved = {
        ...row,
        state: "pending" as const,
        outsideApproved: true as const,
        githubTapped: true as const,
      };
      tx.table("start_requests").replace(row, approved);
      return f.services.starts.request(tx, { ...approved, tapped: true });
    });
    expect(result).toMatchObject({
      ok: false,
      problems: [expect.objectContaining({ text: 'Step "build" uses secrets.' })],
    });
    expect(f.runs()).toHaveLength(0);
  }));

test("an approved fork is refused after its checkout when the pipeline turns out to need a secret", () =>
  use(async (f) => {
    const originalFetch = fetch;
    const redirect = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
          originalFetch(String(input).replace(f.address, f.local), init),
        {
          preconnect: originalFetch.preconnect,
        },
      ),
    );
    try {
      value(
        await f.services.projects["project.trusted_repos.set"](
          f.who,
          { project: f.project, repos: [f.base.repository.html_url] },
          f.req(),
        ),
      );
      const t = await f.save({ paths: { pull_request: "pr.number" } });
      f.setSource(9);
      const start = await f.accept(t.id, t.credential, f.pr(23));
      await f.dispatch(start);
      const backend = f.ports.backend;
      const launch = backend.launch;
      backend.launch = async (spec) => {
        const result = await launch(spec);
        if (spec.kind === "source_check")
          backend.say(spec.execution, JSON.stringify({ commit: commit(23), onBranch: false }));
        if (spec.kind === "checkout") {
          f.store.change((tx) => {
            const versions = tx.table("pipeline_versions");
            const saved = versions.find()[0];
            if (!saved) throw new Error("The pipeline is missing.");
            const steps = saved.compiled.steps.map((item) =>
              item.step.type === "script"
                ? { ...item, step: { ...item.step, secrets: ["DEPLOY"] } }
                : item,
            );
            versions.replace(saved, { ...saved, compiled: { ...saved.compiled, steps } });
          });
        }
        backend.end(spec.execution, { success: true });
        return result;
      };
      const card = value(
        await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
      );
      value(
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id: start, basis: card.basis },
          f.req(),
        ),
      );
      for (let n = 0; n < 4; n++) await f.services.starts.check(start);
      expect(f.row(start)).toMatchObject({
        state: "refused",
        problem: 'Step "build" uses secrets.',
      });
      expect(f.runs()).toHaveLength(0);
    } finally {
      redirect.mockRestore();
    }
  }, true));

test("restarting outside steps and runs opens the same commit for a new owner decision", () =>
  use(async (f) => {
    f.setSource(9);
    const trigger = await f.save({
      filter: { kinds: ["pr", "issue"], actions: ["opened"] },
      paths: { revision: "pr.title" },
    });
    const start = await f.accept(trigger.id, trigger.credential, f.pr(23));
    await f.dispatch(start);
    const approve = async (id: string) => {
      const card = value(
        await f.services.door.handle(f.visitor, "trigger.text_review", { id }, f.req()),
      );
      expect(card).toMatchObject({ outside: true, commit: commit(23), fork: true });
      expect(card.basis).toBeDefined();
      value(
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id, basis: card.basis },
          f.req(),
        ),
      );
    };
    await approve(start);
    const [run] = f.runs();
    if (!run) throw new Error("Run missing.");
    const backend = f.ports.backend;
    const launch = backend.launch;
    const scripts: unknown[] = [];
    backend.launch = async (spec) => {
      const result = await launch(spec);
      if (spec.kind === "script") {
        scripts.push(spec);
        backend.end(spec.execution, "unknown");
      }
      return result;
    };
    const view = () => f.services.door.handle(f.visitor, "run.get", { id: run.id }).then(value);
    const waitFor = async (count: number, state = "succeeded") => {
      for (let n = 0; n < 100; n++) {
        if (scripts.length === count && (await view()).state === state) return;
        f.clock.pass(500);
        await Bun.sleep(2);
      }
      throw new Error(
        JSON.stringify({
          scripts: scripts.length,
          state: (await view()).state,
          steps: (await view()).steps.map(({ state, reason }) => ({ state, reason })),
        }),
      );
    };
    await f.services.runs.reconcile();
    const worker = f.services.runs.work();
    try {
      await waitFor(1, "failed");
      const first = await view();
      const key = {
        ...f.who,
        entry: "cli" as const,
        key: {
          id: "key",
          name: "Automation",
          may: "read_and_run" as const,
          projects: "all" as const,
        },
      };
      expect(
        (
          await f.services.door.handle(
            { ...f.visitor, caller: key, session: undefined },
            "run.get",
            { id: run.id },
          )
        ).ok,
      ).toBe(false);
      expect(
        value(await f.services.pipelines["pipeline.get"](f.who, { id: f.pipeline }, f.req()))
          .lastRun?.title,
      ).toBe(subject.title);
      expect(
        value(await f.services.pipelines["pipeline.get"](key, { id: f.pipeline }, f.req())).lastRun
          ?.title,
      ).toBeUndefined();
      expect(
        value(await f.services.pipelines["pipeline.list"](key, {}, f.req())).items[0]?.lastRun
          ?.title,
      ).toBeUndefined();
      const press = (
        button: "restart_run" | "restart_step" | "resume_step" | "resume_run",
        basis: string,
      ) =>
        f.services.door.handle(
          f.visitor,
          "run.press",
          { id: run.id, button, basis, ...(button.endsWith("_step") && { step: "build" }) },
          f.req(),
        );
      const resumeRun = value(await press("resume_run", first.basis)).review;
      if (!resumeRun) throw new Error("Resuming the run needs review.");
      value(
        await f.services.door.handle(f.visitor, "trigger.decide_text", { id: resumeRun }, f.req()),
      );
      const step = value(await press("resume_step", first.basis));
      if (!step.review) throw new Error("A step restart needs a review.");
      expect(scripts).toHaveLength(1);
      const repeat = value(await press("resume_step", first.basis));
      expect(repeat.review).toBe(step.review);
      await approve(step.review);
      await waitFor(2, "failed");
      const restartStep = value(await press("restart_step", (await view()).basis)).review;
      if (!restartStep) throw new Error("Restarting a step needs review.");
      value(
        await f.services.door.handle(
          f.visitor,
          "trigger.decide_text",
          { id: restartStep },
          f.req(),
        ),
      );
      const held = [];
      const bot = { id: 123, login: "ci[bot]", type: "Bot" };
      f.setAuthor(bot);
      for (let number = 8; number < 28; number++) {
        const id = await f.accept(
          trigger.id,
          trigger.credential,
          {
            ...f.base,
            action: "opened",
            sender: bot,
            issue: { ...issue(f), id: 100 + number, number, user: bot },
          },
          "issues",
        );
        await f.dispatch(id);
        held.push(id);
      }
      f.setAuthor(alice);
      expect(
        value(await f.services.inbox["inbox.list"](f.who, {}, f.req())).textReviews,
      ).toHaveLength(20);
      const full = await press("restart_run", (await view()).basis);
      expect(full).toMatchObject({
        ok: false,
        problems: [
          expect.objectContaining({ text: expect.stringContaining("20 outside reviews") }),
        ],
      });
      const [discard] = held;
      if (!discard) throw new Error("No outside card to discard.");
      value(
        await f.services.door.handle(f.visitor, "trigger.decide_text", { id: discard }, f.req()),
      );
      const again = value(await press("restart_run", (await view()).basis));
      if (!again.review) throw new Error("A run restart needs a review.");
      expect(f.runs()).toHaveLength(1);
      const inbox = async (ignored: boolean) =>
        value(await f.services.inbox["inbox.list"](f.who, { ignored }, f.req())).items;
      expect(await inbox(false)).toEqual(
        expect.arrayContaining([expect.objectContaining({ run: run.id, kind: "unclear" })]),
      );
      await approve(again.review);
      expect(f.runs()).toHaveLength(2);
      const newRun = f.runs().find(({ id }) => id !== run.id);
      expect((await inbox(false)).some((entry) => entry.run === run.id)).toBe(false);
      expect(await inbox(true)).toMatchObject([
        { run: run.id, ignored: { startedAgain: newRun?.id } },
      ]);
      expect(
        f.runs().every(({ trust, commit: head }) => trust === "untrusted" && head === commit(23)),
      ).toBe(true);
      expect(scripts[0]).toMatchObject({ hosts: [], tools: [], secrets: [] });
      expect(f.store.read((tx) => tx.table("knowledge_items").find())).toEqual([]);
    } finally {
      await worker.stop();
    }
  }));

test("a GitHub bot's text is shown for outside review", () =>
  use(async (f) => {
    const trigger = await f.save();
    const bot = { id: 123, login: "ci[bot]", type: "Bot" };
    f.setAuthor(bot);
    const start = await f.accept(trigger.id, trigger.credential, f.pr(23, "opened", bot));
    await f.dispatch(start);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card).toMatchObject({
      outside: true,
      fork: false,
      texts: expect.arrayContaining([
        { name: "title", value: subject.title, author: "ci[bot] (#123)", editor: null },
      ]),
    });
    expect(card.basis).toBeDefined();
  }));

test.each([502, 404, 403])(
  "a GitHub failure for one message (%i) leaves newer messages recoverable",
  (status) =>
    use(async (f) => {
      const trigger = await f.save();
      const hook = { id: 8, config: { url: trigger.address } };
      const failed = Array.from({ length: 8 }, (_, i) =>
        githubDelivery(i + 1, f.clock.newId(), f.clock.now()),
      );
      const checked: number[] = [];
      const resends: string[] = [];
      f.clock.pass(minute);
      const good = githubDelivery(40, f.clock.newId(), f.clock.now());
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        if (pathname === recoveryPath) return Response.json([hook]);
        if (pathname === `${recoveryPath}/8`) return Response.json(hook);
        if (pathname.endsWith("/deliveries")) return Response.json([good, ...failed]);
        if (request.method === "POST") {
          resends.push(pathname);
          return new Response(null, { status });
        }
        if (pathname.endsWith("/40"))
          return Response.json(githubDetail(good, trigger.address, f.pr(40)));
        checked.push(Number(pathname.split("/").at(-1)));
        return new Response(null, { status: status === 502 ? 502 : 404 });
      });
      await f.services.triggers.checkRepositoryHooks();
      expect(checked).toHaveLength(8);
      expect(resends).toHaveLength(status === 502 ? 0 : 1);
      expect((await f.list()).items[0]?.recovery).toMatchObject({
        fetched: 1,
        missing: { since: Date.parse(failed[0]?.delivered_at ?? "") },
        problem: status === 502 ? undefined : expect.stringContaining("Read and write access"),
      });
      f.clock.pass(10 * minute);
      await f.services.triggers.checkRepositoryHooks();
      expect(checked).toHaveLength(16);
    }),
);

test.each([504, 401])("GitHub recovery reports the reason for failed delivery (%i)", (status) =>
  use(async (f) => {
    const trigger = await f.save();
    const delivery = { ...githubDelivery(1, f.clock.newId(), f.clock.now()), status_code: status };
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === recoveryPath)
        return Response.json([{ id: 8, config: { url: trigger.address } }]);
      if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
      return Response.json(githubDetail(delivery, trigger.address, f.pr(40)));
    });
    await f.services.triggers.checkRepositoryHooks();
    expect((await f.list()).items[0]?.recovery?.fetchedOnly).toEqual({
      since: f.clock.now(),
      count: 1,
      rejected: status === 401,
    });
  }),
);

test("GitHub recovery remembers an ordinary arrival newer than the recovered delivery across restart", () =>
  use(async (f) => {
    const trigger = await f.save();
    const delivery = githubDelivery(1, f.clock.newId(), f.clock.now());
    f.clock.pass(minute);
    await f.accept(trigger.id, trigger.credential, f.pr(41));
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === recoveryPath)
        return Response.json([{ id: 8, config: { url: trigger.address } }]);
      if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
      return Response.json(githubDetail(delivery, trigger.address, f.pr(40)));
    });
    await makeServices(f.ports).triggers.checkRepositoryHooks();
    expect((await f.list()).items[0]?.recovery).toMatchObject({
      fetched: 1,
      fetchedOnly: undefined,
    });
  }));

test("a new burst of missed GitHub messages gets two-minute checks after a quiet day", () =>
  use(async (f) => {
    const trigger = await f.save();
    const hook = { id: 8, config: { url: trigger.address } };
    let delivery = githubDelivery(1, f.clock.newId(), f.clock.now());
    let checks = 0;
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === recoveryPath) return Response.json([hook]);
      if (pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (pathname.endsWith("/deliveries")) {
        checks++;
        return Response.json([delivery]);
      }
      return Response.json(githubDetail(delivery, trigger.address, f.pr(delivery.id)));
    });
    const tick = () => f.services.triggers.checkRepositoryHooks();
    await tick();
    f.clock.pass(day);
    delivery = githubDelivery(2, f.clock.newId(), f.clock.now());
    await tick();
    f.clock.pass(2 * minute);
    await tick();
    expect(checks).toBe(3);
  }));

test("a GitHub rate reset before two minutes still waits for the next check", () =>
  use(async (f) => {
    const trigger = await f.save();
    const delivery = githubDelivery(1, f.clock.newId(), f.clock.now());
    let checks = 0;
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === recoveryPath)
        return Response.json([{ id: 8, config: { url: trigger.address } }]);
      if (pathname.endsWith("/deliveries")) {
        checks++;
        return Response.json([delivery]);
      }
      return Response.json(githubDetail(delivery, trigger.address, f.pr(40)), {
        headers: { "retry-after": "60" },
      });
    });
    const tick = () => f.services.triggers.checkRepositoryHooks();
    await tick();
    f.clock.pass(minute);
    await tick();
    expect(checks).toBe(1);
    f.clock.pass(minute);
    await tick();
    expect(checks).toBe(2);
  }));

test.each(["newer", "older"])(
  "GitHub tries the %s attempt with a body and holds by the original delivery time",
  (available) =>
    use(async (f) => {
      const trigger = await f.save();
      const hook = { id: 8, config: { url: trigger.address } };
      const original = githubDelivery(1, f.clock.newId(), f.clock.now());
      let retry: ReturnType<typeof githubDelivery> | undefined;
      const reads: string[] = [];
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        if (pathname === recoveryPath) return Response.json([hook]);
        if (pathname === `${recoveryPath}/8`) return Response.json(hook);
        if (pathname.endsWith("/deliveries"))
          return Response.json(
            retry ? (available === "newer" ? [retry] : [retry, original]) : [original],
          );
        if (request.method === "POST") return new Response(null, { status: 202 });
        reads.push(pathname);
        const readable = retry && (available === "newer" ? retry : original);
        return readable && pathname.endsWith(`/${readable.id}`)
          ? Response.json(githubDetail(readable, trigger.address, f.pr(40)))
          : new Response(null, { status: 404 });
      });
      await f.services.triggers.checkRepositoryHooks();
      f.clock.pass(available === "newer" ? 3 * day + minute : 2 * hour);
      retry = {
        ...githubDelivery(2, original.guid, f.clock.now() - 2 * minute),
        redelivery: true,
        status_code: 202,
      };
      await makeServices(f.ports).triggers.checkRepositoryHooks();
      expect(reads).toEqual(
        (available === "newer" ? [1, 2] : [1, 2, 1]).map(
          (id) => `${recoveryPath}/8/deliveries/${id}`,
        ),
      );
      const receipt = f.store.read((tx) => tx.table("start_requests").find()[0]?.id);
      if (!receipt) throw new Error("The alternate delivery was not saved.");
      await f.dispatch(receipt);
      expect(f.row(receipt)).toMatchObject({
        state: "held",
        githubRecoveredAt: Date.parse(original.delivered_at),
      });
      expect((await f.list()).items[0]?.recovery?.fetchedOnly).toMatchObject({
        count: 1,
        since: Date.parse(original.delivered_at),
      });
    }),
);

test("GitHub recovers a push with an exact 19-digit repository id", () =>
  use(async (f) => {
    const exact = "1514421382000000001";
    f.changeRepository(exact);
    const trigger = await f.save({
      filter: { kinds: ["push"] },
      paths: { revision: "repository.id" },
    });
    const delivery = {
      ...githubDelivery(1, f.clock.newId(), f.clock.now()),
      event: "push",
      action: null,
    };
    const payload = {
      ...f.base,
      repository: { ...f.base.repository, id: exact },
      ref: "refs/heads/feature",
      after: commit(40),
    };
    const json = (value: unknown) => JSON.stringify(value).replace(`"${exact}"`, exact);
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === recoveryPath)
        return Response.json([{ id: 8, config: { url: trigger.address } }]);
      if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
      return new Response(json(githubDetail(delivery, trigger.address, payload)));
    });
    await f.services.triggers.checkRepositoryHooks();
    const receipt = f.store.read((tx) => tx.table("start_requests").find()[0]?.id);
    if (!receipt) throw new Error("The recovered push was not saved.");
    await f.dispatch(receipt);
    expect(f.row(receipt)).toMatchObject({ state: "started", inputs: { revision: exact } });
    expect(
      await f.accept(trigger.id, trigger.credential, json(payload), "push", delivery.guid),
    ).toBe(receipt);
    expect(f.runs()).toHaveLength(1);
  }));

test.each(["original", "address"])(
  "GitHub recovery rechecks state before saving when the %s changes",
  (scenario) =>
    use(async (f) => {
      const trigger = await f.save();
      const delivery = githubDelivery(1, f.clock.newId(), f.clock.now());
      const body = f.pr(40);
      const reading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      f.setRecovery(async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === recoveryPath)
          return Response.json([{ id: 8, config: { url: trigger.address } }]);
        if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
        reading.resolve();
        await release.promise;
        return Response.json(githubDetail(delivery, trigger.address, body));
      });
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      const checked = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const check = f.services.triggers.checkRepositoryHooks();
      await reading.promise;
      const spy = spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, input) => {
        if (typeof input === "object" && new TextDecoder().decode(input) === delivery.guid) {
          checked.resolve();
          await finish.promise;
        }
        return digest(algorithm, input);
      });
      release.resolve();
      await Promise.race([checked.promise, check]);
      spy.mockRestore();
      try {
        if (scenario === "address") f.setPublic("https://new-hook.example");
        else {
          const receipt = await f.accept(
            trigger.id,
            trigger.credential,
            body,
            "pull_request",
            delivery.guid,
          );
          // The receipt and event can expire independently of an in-flight scan.
          f.store.change((tx) => {
            tx.table("start_requests").remove(receipt);
            tx.table("trigger_events").remove(receipt);
          });
        }
      } finally {
        finish.resolve();
        await check;
      }
      expect(f.store.read((tx) => tx.table("start_requests").find())).toHaveLength(0);
    }),
);

test("GitHub refuses a consistent detail whose GUID belongs to another pending delivery", () =>
  use(async (f) => {
    const trigger = await f.save();
    const hook = { id: 8, config: { url: trigger.address } };
    const first = githubDelivery(1, f.clock.newId(), f.clock.now());
    f.clock.pass(30_000);
    const second = githubDelivery(2, f.clock.newId(), f.clock.now());
    let both = false;
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === recoveryPath) return Response.json([hook]);
      if (pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (pathname.endsWith("/deliveries")) return Response.json(both ? [second, first] : [second]);
      if (pathname.endsWith("/1"))
        return Response.json(
          githubDetail({ ...first, guid: second.guid }, trigger.address, f.pr(40)),
        );
      return new Response(null, { status: 502 });
    });
    await f.services.triggers.checkRepositoryHooks();
    expect((await f.list()).items[0]?.recovery?.missing).toMatchObject({
      since: Date.parse(second.delivered_at),
    });
    both = true;
    f.clock.pass(10 * minute);
    await f.services.triggers.checkRepositoryHooks();
    expect(f.store.read((tx) => tx.table("start_requests").find())).toHaveLength(0);
    expect((await f.list()).items[0]?.recovery?.missing).toMatchObject({
      since: Date.parse(first.delivered_at),
    });
  }));

test.each([
  [0, true],
  [0, false],
  [1, false],
] as const)(
  "GitHub recovery shares the public byte limit with an exact repository id (%s byte over, length header: %s)",
  (extra, hasLength) =>
    use(async (f) => {
      const exact = "1514421382000000001";
      f.changeRepository(exact);
      const trigger = await f.save({
        filter: { kinds: ["push"] },
        paths: { revision: "repository.id" },
      });
      const delivery = {
        ...githubDelivery(40, f.clock.newId(), f.clock.now()),
        event: "push",
        action: null,
      };
      const json = (value: unknown) => JSON.stringify(value).replace(`"${exact}"`, exact);
      const base = {
        ...f.base,
        repository: { ...f.base.repository, id: exact },
        ref: "refs/heads/feature",
        after: commit(40),
        padding: "",
      };
      const size = WEBHOOK_BODY_LIMIT + extra;
      const payload = { ...base, padding: "a".repeat(size - Buffer.byteLength(json(base))) };
      expect(Buffer.byteLength(json(payload))).toBe(size);
      expect((await f.send(trigger.id, trigger.credential, json(payload), "push")).status).toBe(
        extra ? 413 : 202,
      );
      const posts: string[] = [];
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        if (request.method === "POST") posts.push(pathname);
        if (pathname === recoveryPath)
          return Response.json([{ id: 8, config: { url: trigger.address } }]);
        if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
        return new Response(
          json(
            githubDetail(
              delivery,
              trigger.address,
              payload,
              hasLength ? { "Content-Length": String(size) } : {},
            ),
          ),
        );
      });
      await f.services.triggers.checkRepositoryHooks();
      expect(posts).toEqual([]);
      const recovery = (await f.list()).items[0]?.recovery;
      expect(recovery?.fetched).toBe(extra ? 0 : 1);
      expect(recovery?.missing).toEqual(
        extra ? { since: f.clock.now(), oversized: true } : undefined,
      );
    }),
);

test("GitHub recovery holds missed deliveries during a pause longer than the provider retention", () =>
  use(async (f) => {
    const trigger = await f.save({ holdAfterMinutes: 1 });
    const pause = (on: boolean) =>
      f.services.system["system.pause"](f.who, { on, project: f.project }, f.req()).then(value);
    await pause(true);
    f.clock.pass(minute);
    const delivery = githubDelivery(40, f.clock.newId(), f.clock.now());
    const unreadable = githubDelivery(41, f.clock.newId(), f.clock.now());
    const posts: string[] = [];
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (request.method === "POST") posts.push(pathname);
      const hook = { id: 8, config: { url: trigger.address } };
      if (pathname === recoveryPath) return Response.json([hook]);
      if (pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (pathname.endsWith("/deliveries"))
        return Response.json(
          f.clock.now() < Date.parse(delivery.delivered_at) + 3 * day ? [delivery, unreadable] : [],
        );
      if (pathname.endsWith("/40"))
        return Response.json(githubDetail(delivery, trigger.address, f.pr(40)));
      return new Response(null, { status: 404 });
    });
    const ordinary = await f.accept(trigger.id, trigger.credential, f.pr(41));
    await f.dispatch(ordinary);
    expect(f.row(ordinary)).toMatchObject({ state: "held", reason: "Runvo was paused." });
    f.clock.pass(2 * minute);
    await f.services.triggers.checkRepositoryHooks();
    const recovered = f.store.read((tx) =>
      tx
        .table("start_requests")
        .find()
        .find((row) => row.id !== ordinary),
    );
    if (!recovered) throw new Error("The missed delivery was not saved during the pause.");
    const beforeDispatch = f.reads();
    await f.dispatch(recovered.id);
    expect(f.reads()).toBe(beforeDispatch);
    expect(f.row(recovered.id)).toMatchObject({ state: "held", reason: "Runvo was paused." });
    expect(posts).toEqual([]);
    expect(f.runs()).toHaveLength(0);
    f.clock.pass(4 * day);
    await pause(false);
    await f.services.triggers.checkRepositoryHooks();
    expect(f.row(recovered.id)).toMatchObject({ state: "held", reason: "Runvo was paused." });
  }));

test.each([403, 404])("GitHub fallback reports a refused resend and waits a day (%s)", (status) =>
  use(async (f) => {
    const trigger = await f.save();
    const delivery = githubDelivery(40, f.clock.newId(), f.clock.now());
    const hook = { id: 8, config: { url: trigger.address } };
    const posts: number[] = [];
    const start = f.clock.now();
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === recoveryPath) return Response.json([hook]);
      if (pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
      if (request.method !== "POST") return new Response(null, { status: 404 });
      posts.push(f.clock.now() - start);
      return new Response(null, { status: posts.length === 1 ? status : 202 });
    });
    const tick = f.services.triggers.checkRepositoryHooks;
    await tick();
    const problem = (await f.list()).items[0]?.recovery?.problem;
    for (let i = 0; i < 12; i++) {
      f.clock.pass(10 * minute);
      await tick();
    }
    expect(posts).toEqual([0]);
    expect(problem).toContain("Read and write access");
    f.clock.pass(day - 2 * hour);
    await tick();
    expect(posts).toEqual([0, day]);
    expect((await f.list()).items[0]?.recovery?.problem).toBeUndefined();
  }),
);

test.each<{ status: number; paused: boolean; resends: number[]; rateLimited?: boolean }>([
  { status: 403, paused: false, resends: [] },
  { status: 502, paused: false, resends: [] },
  { status: 404, paused: true, resends: [] },
  { status: 404, paused: false, resends: [0, 10, 30] },
  { status: 404, paused: false, resends: [0, 10, 30, 70], rateLimited: true },
])(
  "GitHub increases the wait between reads of an unfetchable detail (%j)",
  ({ status, paused, resends, rateLimited }) =>
    use(async (f) => {
      const trigger = await f.save();
      if (paused)
        value(
          await f.services.system["system.pause"](f.who, { on: true, project: f.project }, f.req()),
        );
      const start = f.clock.now();
      const delivery = githubDelivery(40, f.clock.newId(), start);
      const hook = { id: 8, config: { url: trigger.address } };
      const reads: number[] = [];
      const posts: number[] = [];
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        if (pathname === recoveryPath) return Response.json([hook]);
        if (pathname === `${recoveryPath}/8`) return Response.json(hook);
        if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
        if (request.method === "POST") {
          posts.push((f.clock.now() - start) / minute);
          if (rateLimited && posts.length === 2)
            return new Response(null, { status: 429, headers: { "retry-after": "60" } });
          return new Response(null, { status: 202 });
        }
        reads.push((f.clock.now() - start) / minute);
        return new Response(null, { status });
      });
      for (let elapsed = 0; elapsed <= 190; elapsed += 10) {
        await f.services.triggers.checkRepositoryHooks();
        f.clock.pass(10 * minute);
      }
      expect(reads).toEqual([0, 10, 30, 70, 130, 190]);
      expect(posts).toEqual(resends);
      expect((await f.list()).items[0]?.recovery?.missing?.since).toBe(start);
    }),
);

test.each([false, true])(
  "ordinary arrivals clear the notice without restarting GitHub's hour of faster checks (earlier saved state: %s)",
  (legacy) =>
    use(async (f) => {
      const trigger = await f.save();
      const start = f.clock.now();
      let delivery = githubDelivery(1, f.clock.newId(), start);
      const checks: number[] = [];
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        const hook = { id: 8, config: { url: trigger.address } };
        if (pathname === recoveryPath) return Response.json([hook]);
        if (pathname === `${recoveryPath}/8`) return Response.json(hook);
        if (pathname.endsWith("/deliveries")) {
          checks.push((f.clock.now() - start) / minute);
          return Response.json([delivery]);
        }
        return Response.json(githubDetail(delivery, trigger.address, f.pr(delivery.id)));
      });
      for (let elapsed = 0; elapsed <= 80; elapsed += 2) {
        delivery = githubDelivery(delivery.id + 1, f.clock.newId(), f.clock.now());
        await f.services.triggers.checkRepositoryHooks();
        if (legacy && elapsed === 0) {
          f.store.change((tx) => {
            const table = tx.table("triggers");
            const row = table.get(trigger.id);
            const recovery = row?.recovery;
            if (!row || !recovery?.fetchedOnly) throw new Error("No recovery notice was saved.");
            table.replace(row, {
              ...row,
              recovery: {
                ...recovery,
                fastChecks: undefined,
                fetchedOnly: { ...recovery.fetchedOnly, firstAt: start, lastAt: start },
              },
            });
          });
        }
        f.clock.pass(minute);
        await f.accept(trigger.id, trigger.credential, f.pr(100 + elapsed));
        expect((await f.list()).items[0]?.recovery?.fetchedOnly).toBeUndefined();
        f.clock.pass(minute);
      }
      expect(checks).toEqual([...Array.from({ length: 31 }, (_, i) => 2 * i), 70, 80]);
    }),
);

test("GitHub recovery starts once while the signed original waits on a silent public address", () =>
  use(async (f) => {
    const trigger = await f.save();
    const delivery = githubDelivery(40, f.clock.newId(), f.clock.now());
    const body = { ...f.pr(40), sample: "recovery payload canary" };
    const headers = {
      "X-Hub-Signature-256": "recovery signature canary",
      "X-Test": "recovery header canary",
    };
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const silent = Bun.serve({
      hostname: host,
      port: 0,
      async fetch(request) {
        const body = await request.text();
        arrived.resolve();
        await release.promise;
        return fetch(new URL(new URL(request.url).pathname, `http://${host}:${f.server.port}`), {
          method: request.method,
          headers: request.headers,
          body,
        });
      },
    });
    const log = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    const info = spyOn(console, "info").mockImplementation(() => {});
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    const calls: string[] = [];
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      calls.push(request.method);
      if (pathname === recoveryPath)
        return Response.json([{ id: 8, config: { url: trigger.address } }]);
      if (pathname.endsWith("/deliveries")) return Response.json([delivery]);
      return Response.json(githubDetail(delivery, trigger.address, body, headers));
    });
    const original = f.accept(
      trigger.id,
      trigger.credential,
      body,
      "pull_request",
      delivery.guid,
      silent.port,
    );
    try {
      await arrived.promise;
      expect(f.runs()).toHaveLength(0);
      await f.services.triggers.checkRepositoryHooks();
      expect(calls).toEqual(["GET", "GET", "GET"]);
      const first = f.store.read((tx) => tx.table("start_requests").find()[0]);
      if (!first)
        throw new Error("The API delivery did not arrive while the public address was silent.");
      await f.dispatch(first.id);
      expect(f.runs()).toHaveLength(1);
      release.resolve();
      expect(await original).toBe(first.id);
      await f.dispatch(first.id);
      expect(f.runs()).toHaveLength(1);
      const reported = JSON.stringify([
        await f.list(),
        log.mock.calls,
        warn.mock.calls,
        error.mock.calls,
        info.mock.calls,
        debug.mock.calls,
      ]);
      for (const marker of [body.sample, ...Object.values(headers), f.access])
        expect(reported.includes(marker)).toBe(false);
    } finally {
      release.resolve();
      await original.catch(() => {});
      silent.stop(true);
      for (const spy of [log, warn, error, info, debug]) spy.mockRestore();
    }
  }));

test("a slow GitHub recovery check cannot schedule a faster check past the hour", () =>
  use(async (f) => {
    const trigger = await f.save();
    const start = f.clock.now();
    const hook = { id: 8, config: { url: trigger.address } };
    const later = [2, 3].map((id) => githubDelivery(id, f.clock.newId(), start + 58 * minute));
    let deliveries = [githubDelivery(1, f.clock.newId(), start)];
    const checks: number[] = [];
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === recoveryPath) return Response.json([hook]);
      if (pathname === `${recoveryPath}/8`) return Response.json(hook);
      if (pathname.endsWith("/deliveries")) {
        checks.push((f.clock.now() - start) / minute);
        return Response.json(deliveries);
      }
      const delivery = deliveries.find(({ id }) => pathname.endsWith(`/${id}`));
      if (!delivery) return new Response(null, { status: 404 });
      if (delivery.id === 3) f.clock.pass(minute);
      return Response.json(githubDetail(delivery, trigger.address, f.pr(delivery.id)));
    });
    const tick = f.services.triggers.checkRepositoryHooks;
    await tick();
    f.clock.pass(58 * minute);
    deliveries = later;
    await tick();
    f.clock.pass(2 * minute);
    await tick();
    expect(checks).toEqual([0, 58]);
    f.clock.pass(8 * minute);
    await tick();
    expect(checks).toEqual([0, 58, 69]);
  }));

test("a public repository is checked with the saved sign-in, and a start waits for GitHub's request limit", () =>
  use(async (f) => {
    const originalFetch = fetch;
    let limited = false;
    let tokenEnded = false;
    let down = false;
    const asked: boolean[] = [];
    const answer = async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const signedIn = new Headers(init?.headers).get("authorization") === `Bearer ${f.access}`;
      asked.push(signedIn);
      if (limited)
        return new Response(null, {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String((f.clock.now() + 10 * 60_000) / 1000),
          },
        });
      if (down) {
        down = false;
        return new Response(null, { status: 503 });
      }
      if (tokenEnded && signedIn) return new Response(null, { status: 401 });
      return originalFetch(String(input).replace(f.address, f.local), init);
    };
    const redirect = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(answer, { preconnect: originalFetch.preconnect }),
    );
    try {
      value(
        await f.services.projects["project.trusted_repos.set"](
          f.who,
          { project: f.project, repos: [f.base.repository.html_url] },
          f.req(),
        ),
      );
      let launches = 0;
      const launch = f.ports.backend.launch;
      f.ports.backend.launch = (spec) => {
        launches++;
        return launch(spec);
      };
      const start = async () =>
        value(
          await f.services.starts["start.now"](
            f.who,
            { pipeline: f.pipeline, inputs: { revision: "main" } },
            f.req(),
          ),
        ).checking ?? "";

      asked.length = 0;
      await f.services.starts.check(await start());
      expect(asked).toEqual([true]);
      expect(launches).toBe(1);

      tokenEnded = true;
      await f.services.starts.check(await start());
      expect(asked).toEqual([true, true, false]);
      expect(launches).toBe(2);
      tokenEnded = false;

      down = true;
      const unreachable = await start();
      await f.services.starts.check(unreachable);
      expect(asked).toEqual([true, true, false, true]);
      expect(f.row(unreachable)?.state).toBe("refused");

      limited = true;
      const waiting = await start();
      await f.services.starts.check(waiting);
      const questions = asked.length;
      expect(
        value(await f.services.starts["start.get"](f.who, { id: waiting }, f.req())),
      ).toMatchObject({
        state: "checking",
        reason: "GitHub’s request limit is reached. Runvo tries again by itself.",
      });
      f.clock.pass(9 * 60_000);
      await f.services.starts.check(waiting);
      expect(asked).toHaveLength(questions);
      limited = false;
      f.clock.pass(60_001);
      await f.services.starts.check(waiting);
      expect(launches).toBe(3);
      expect(f.row(waiting)?.reason).toBeUndefined();
    } finally {
      redirect.mockRestore();
    }
  }, true));

const inThree = (now: number) => String((now + 3 * minute) / 1000);
const words = { message: "You have exceeded a secondary rate limit." };
test.each<{
  says: string;
  status: number;
  body?: object | string;
  headers: (now: number) => Record<string, string>;
  minutes: number;
  graph?: true;
}>([
  {
    says: "the limit of the hour",
    status: 403,
    headers: (now) => ({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": inThree(now) }),
    minutes: 3,
  },
  {
    says: "no requests left and no time",
    status: 403,
    headers: () => ({ "x-ratelimit-remaining": "0" }),
    minutes: 1,
  },
  {
    says: "too many requests with only a time",
    status: 429,
    headers: (now) => ({ "x-ratelimit-reset": inThree(now) }),
    minutes: 3,
  },
  {
    says: "too many requests with two times",
    status: 429,
    headers: (now) => ({ "retry-after": "15", "x-ratelimit-reset": inThree(now) }),
    minutes: 3,
  },
  {
    says: "a second limit only in words",
    status: 403,
    body: words,
    headers: (now) => ({ "x-ratelimit-remaining": "4000", "x-ratelimit-reset": inThree(now) }),
    minutes: 1,
  },
  {
    says: "a limit in plain text",
    status: 403,
    body: "API rate-limit exceeded.",
    headers: () => ({}),
    minutes: 1,
  },
  {
    says: "a limit in words with a time",
    status: 403,
    body: words,
    headers: (now) => ({ "x-ratelimit-reset": inThree(now) }),
    minutes: 3,
  },
  {
    says: "a limit in an answer about texts",
    graph: true,
    status: 200,
    body: { errors: [{ type: "RATE_LIMITED", message: "Try later." }] },
    headers: (now) => ({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": inThree(now) }),
    minutes: 3,
  },
])(
  "an event waits when GitHub's first answer tells $says",
  ({ status, body, headers, minutes, graph }) =>
    use(async (f) => {
      const t = await f.save();
      const start = await f.accept(t.id, t.credential, f.pr(1));
      const originalFetch = fetch;
      let limited = true;
      const answer = async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) =>
        limited && String(input).endsWith(graph ? "/api/graphql" : "/repos/team/repo")
          ? Response.json(body ?? {}, { status, headers: headers(f.clock.now()) })
          : originalFetch(input, init);
      const github = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(answer, { preconnect: originalFetch.preconnect }),
      );
      try {
        await f.dispatch(start);
        expect(f.row(start)).toMatchObject({
          state: "pending",
          reason: "GitHub’s request limit is reached. Runvo tries again by itself.",
        });
        limited = false;
        const due = () =>
          f.store.change((tx) => {
            const job = tx.jobs.take(f.clock.now(), 60);
            if (job) tx.jobs.done(job.id, job.lease);
            return job?.key;
          });
        while (due());
        f.clock.pass(minutes * minute - 1000);
        expect(due()).toBeUndefined();
        f.clock.pass(1000);
        expect(due()).toBe(`github_retry:${start}`);
        await f.dispatch(start);
        expect(f.row(start)?.state).toBe("started");
        const waiting = value(
          await f.services.starts["start.waiting"](
            f.who,
            { pipeline: f.pipeline, recent: true },
            f.req(),
          ),
        );
        expect(waiting.items).toEqual([]);
        expect(waiting.recent).toMatchObject([{ id: start, run: expect.any(String) }]);
      } finally {
        github.mockRestore();
      }
    }),
);

test("a review in the Inbox shows GitHub's request limit", () =>
  use(async (f) => {
    f.setTokenUser(alice);
    const trigger = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    const start = await f.accept(
      trigger.id,
      trigger.credential,
      comment(f, "/run build"),
      "issue_comment",
    );
    await f.dispatch(start);
    const originalFetch = fetch;
    const answer = async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) =>
      String(input).endsWith("/repos/team/repo")
        ? new Response(null, { status: 429, headers: { "retry-after": "60" } })
        : originalFetch(input, init);
    const limited = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(answer, { preconnect: originalFetch.preconnect }),
    );
    try {
      const card = value(
        await f.services.door.handle(
          f.visitor,
          "trigger.text_review",
          { id: start, refresh: true },
          f.req(),
        ),
      );
      expect(card.reason).toContain("request limit");
      expect(card.basis).toBeUndefined();
    } finally {
      limited.mockRestore();
    }
  }));
