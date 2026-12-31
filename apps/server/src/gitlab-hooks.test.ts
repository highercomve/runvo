import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitlabCodeHost, webhookHistory } from "@runvo/connectors";
import { DEFAULT_FOOTER, footerLine, id, type Result } from "@runvo/core";
import {
  createBackup,
  createStore,
  openStore,
  openVault,
  prepareRestoredStore,
  verifyBackup,
} from "@runvo/db";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs } from "@runvo/fakes";
import type { Store } from "@runvo/ports";
import { makeServices } from "@runvo/services";
import { realClock } from "./clock";
import { serveHooks } from "./hooks";

const host = "127.0.0.1";
const hour = 60 * 60_000;
const path = "group/nested/project";
const alice = { id: 1, username: "alice", bot: false, state: "active" };
const bob = { id: 2, username: "bob", bot: false, state: "active" };
const connected = { id: 3, username: "connected", bot: false, state: "active" };
const sha = (n: number) => n.toString(16).padStart(40, "0");
// GitLab gives the same moment in three forms.
const time = "2026-12-28T12:00:00Z";
const restTime = "2026-12-28T12:00:00.299Z";
const hookTime = "2026-12-28 12:00:00 UTC";
const title = "Build this change";
const description = "An invented report";
const upload = "/uploads/0123456789abcdef0123456789abcdef/diagram.png";
const comment = "/run build";

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.problems[0]?.text ?? "Action failed.");
  return result.value;
}

async function fixture(root: string, workspace: boolean) {
  const facts = {
    subjectAvailable: true,
    project: 5,
    source: 5,
    authorRole: 30,
    editorRole: 30,
    available: true,
    graphAvailable: true,
    editor: undefined as number | undefined,
    editorAt: time,
    editors: undefined as number[] | undefined,
    jobs: true,
    confidential: false,
    head: sha(23),
    comment,
    description,
    noteType: "Note",
    noteId: 88,
    noteEditor: undefined as number | undefined,
    noteTime: time,
    noteRestTime: restTime,
  };
  let hold: Promise<void> | undefined;
  let reads = 0;
  let recoveryApi: ((request: Request) => Response | Promise<Response>) | undefined;
  const clock = { ...fakeClock(), secret: realClock.secret };
  const token = clock.secret();
  const gitlab = Bun.serve({
    hostname: host,
    port: 0,
    async fetch(request): Promise<Response> {
      reads++;
      await hold;
      if (!facts.available || request.headers.get("private-token") !== token)
        return new Response(null, { status: 503 });
      const url = new URL(request.url);
      if (url.pathname.includes("/hooks") && recoveryApi) return recoveryApi(request);
      const project = "/api/v4/projects/5";
      const subject = {
        id: 42,
        iid: 7,
        title,
        description: facts.description,
        author: alice,
        updated_at: restTime,
      };
      if (url.pathname === "/api/v4/user") return Response.json(connected);
      if (url.pathname === `/api/v4/projects/${encodeURIComponent(path)}`)
        return Response.json({ id: facts.project });
      if (url.pathname === `${project}/merge_requests/7/notes/${facts.noteId}`)
        return Response.json({
          id: facts.noteId,
          body: facts.comment,
          author: alice,
          updated_at: facts.noteRestTime,
        });
      if (url.pathname === `${project}/merge_requests/7`)
        return facts.subjectAvailable
          ? Response.json({
              ...subject,
              target_project_id: 5,
              source_project_id: facts.source,
              source_branch: "feature",
              sha: facts.head,
            })
          : new Response(null, { status: 404 });
      if (url.pathname === `${project}/issues/7`)
        return Response.json({
          ...subject,
          project_id: 5,
          confidential: facts.confidential,
          web_url: `${url.origin}/${path}/-/issues/7`,
        });
      if (url.pathname === `${project}/members/all/1`)
        return facts.authorRole
          ? Response.json({ ...alice, access_level: facts.authorRole })
          : new Response(null, { status: 404 });
      if (url.pathname === `${project}/members/all/2`)
        return Response.json({ ...bob, access_level: facts.editorRole });
      if (url.pathname === "/api/v4/users/1") return Response.json(alice);
      if (url.pathname === "/api/v4/users/2") return Response.json(bob);
      if (url.pathname === "/api/graphql") {
        if (!facts.graphAvailable) return new Response(null, { status: 503 });
        const { query, variables }: { query: string; variables: Record<string, unknown> } =
          await request.json();
        if (/\bnode\s*\(/.test(query))
          return Response.json({
            errors: [{ message: "Field 'node' doesn't exist on type 'Query'" }],
          });
        if (/\bnote\s*\(/.test(query)) {
          if (
            !query.includes("$note: NoteID!") ||
            variables.note !== `gid://gitlab/Note/${facts.noteId}`
          )
            return Response.json({ errors: [{ message: "Expected a NoteID!" }] });
          return Response.json({
            data: {
              note: {
                id: `gid://gitlab/${facts.noteType}/${facts.noteId}`,
                noteableId: 42,
                noteableType: "MergeRequest",
                project: { id: "gid://gitlab/Project/5" },
                body: facts.comment,
                author: { id: "gid://gitlab/User/1" },
                internal: false,
                system: false,
                updatedAt: facts.noteTime,
                lastEditedAt: facts.noteTime,
                lastEditedBy: facts.noteEditor
                  ? { id: `gid://gitlab/User/${facts.noteEditor}` }
                  : null,
              },
            },
          });
        }
        if (
          variables.path !== path ||
          variables.iid !== "7" ||
          !query.includes("filter: ONLY_ACTIVITY")
        )
          return Response.json({ errors: [{ message: "Expected subject activity" }] });
        const edited = (facts.editors ?? (facts.editor ? [facts.editor] : [])).map((editor) => ({
          system: true,
          createdAt: facts.editorAt,
          systemNoteMetadata: { action: "description" },
          author: { id: `gid://gitlab/User/${editor}` },
        }));
        const notes = { nodes: edited, pageInfo: { hasNextPage: false } };
        return Response.json({
          data: {
            project: {
              subject: {
                id: `gid://gitlab/${query.includes("subject: mergeRequest") ? "MergeRequest" : "Issue"}/42`,
                title,
                description: facts.description,
                updatedAt: time,
                notes,
              },
            },
          },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  const local = gitlab.url.origin;
  const address = workspace ? "https://gitlab.com" : local;
  const db = join(root, "app.db");
  const keys = join(root, "keys");
  mkdirSync(keys, { mode: 0o700 });
  createStore(db, "gitlab-test", 0);
  const store = openStore(db, "gitlab-test", 0);
  const vault = value(openVault(store, keys));
  const saving: Store = {
    ...store,
    change: (work) =>
      store.change((tx) => {
        const add = () => {
          throw new Error("The disk is full.");
        };
        return work(facts.jobs ? tx : { ...tx, jobs: { ...tx.jobs, add } });
      }),
  };
  const ports = {
    store: saving,
    clock,
    vault,
    gitlab: {
      connect: (_address: string, token?: string, unavailable?: () => void) =>
        gitlabCodeHost.connect(local, token, unavailable),
    },
    backend: fakeBackend(),
    files: fakeFiles(),
    logs: fakeLogs(),
    hooksAddress: "https://hooks.example",
    publicHooksAddress: () => "https://hooks.example",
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
  const req = () => id<"request">().parse(clock.newId());
  const project = value(await services.projects["project.save"](who, { name: "Build" }, req())).id;
  const pipeline = value(
    await services.pipelines["pipeline.save"](
      who,
      {
        project,
        yaml: `version: 1
name: Build
inputs:
  number: {type: number, default: 0}
  revision: {type: string, default: none}
  text: {type: string, default: none}
${workspace ? `workspace: {connection: public, repo: "${address}/${path}", ref: main}\n` : ""}steps:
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
  store.change((tx) =>
    tx.table("connections").add({
      id: connection,
      kind: "gitlab",
      name: "work",
      address,
      on: true,
      version: 1,
      old: [],
      sealed: vault.seal(token, connection, 1),
      createdAt: clock.now(),
      createdBy: who.actor,
    }),
  );
  const server = await serveHooks(services.triggers, clock, { hostname: host, port: 0 });
  const switchConnection = (on: boolean) =>
    store.change((tx) => {
      const row = tx.table("connections").get(connection);
      if (row) tx.table("connections").replace(row, { ...row, on });
    });

  const save = async (
    changes: Record<string, unknown> = {},
    trigger?: Parameters<(typeof services.triggers)["trigger.save"]>[1]["id"],
  ) =>
    value(
      await services.door.handle(
        visitor,
        "trigger.save",
        {
          id: trigger,
          pipeline,
          kind: "gitlab",
          on: true,
          settings: {
            name: "GitLab builds",
            repository: path,
            connection: "work",
            filter: { kinds: ["pr"], actions: ["opened", "updated"] },
            paths: { number: "pr.number" },
            ...changes,
          },
        },
        req(),
      ),
    );
  const base = {
    project: { id: 5, path_with_namespace: path, web_url: `${address}/${path}` },
    user: alice,
  };
  const subject = {
    id: 42,
    iid: 7,
    author_id: 1,
    title,
    description,
    updated_at: hookTime,
    last_edited_at: null,
    last_edited_by_id: null,
  };
  const mr = (n: number, action = "open") => ({
    ...base,
    object_kind: "merge_request",
    object_attributes: {
      ...subject,
      action,
      source_branch: "feature",
      source_project_id: 5,
      last_commit: { id: sha(n) },
      url: `${address}/${path}/-/merge_requests/7`,
      ...(action === "update" && { oldrev: sha(1) }),
      labels: [{ id: 6, title: "ready" }],
    },
  });

  const note = () => ({
    ...base,
    object_kind: "note",
    merge_request: mr(1).object_attributes,
    object_attributes: {
      id: facts.noteId,
      noteable_type: "MergeRequest",
      action: "create",
      author_id: 1,
      note: facts.comment,
      updated_at: hookTime,
    },
  });

  const issue = () => ({
    ...base,
    object_kind: "issue",
    object_attributes: { ...subject, action: "open", confidential: true },
  });

  const send = (
    trigger: string,
    credential: string | undefined,
    body: unknown,
    event = "Merge Request Hook",
    delivery = clock.newId(),
    port = server.port,
  ) =>
    fetch(`http://${host}:${port}/hooks/${trigger}`, {
      method: "POST",
      headers: {
        "x-gitlab-token": credential ?? "",
        "x-gitlab-event": event,
        "idempotency-key": delivery,
      },
      body: JSON.stringify(body),
    });

  const accept = async (...args: Parameters<typeof send>) => {
    const response = await send(...args);
    expect(response.status).toBe(202);
    const reply: { id: string } = await response.json();
    return reply.id;
  };

  const list = () =>
    services.door.handle(visitor, "trigger.list", { pipeline, kind: "gitlab" }, req()).then(value);

  const release = (start: string, run: boolean) =>
    services.starts["start.release"](who, { ids: [start], start: run }, req());
  const row = (start: string) => store.read((tx) => tx.table("start_requests").get(start));
  return {
    facts,
    clock,
    services,
    visitor,
    who,
    req,
    project,
    pipeline,
    switchConnection,
    store,
    root,
    ports,
    address,
    local,
    save,
    mr,
    note,
    issue,
    send,
    accept,
    list,
    release,
    row,
    dispatch: services.triggers.dispatchGitHub,
    reads: () => reads,
    setRecovery: (api: NonNullable<typeof recoveryApi>) => {
      recoveryApi = api;
    },
    setHold: (pending: Promise<void>) => {
      hold = pending;
    },
    runs: () => store.read((tx) => tx.table("runs").find()),
    close() {
      server.stop();
      gitlab.stop(true);
      store.close();
    },
  };
}

async function use(
  work: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  workspace = false,
) {
  const root = mkdtempSync(join(tmpdir(), "runvo-gitlab-"));
  try {
    const f = await fixture(root, workspace);
    try {
      await work(f);
    } finally {
      f.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("GitLab provisions a secret once, records Connected, rotates and shares hook refusals", () =>
  use(async (f) => {
    const t = await f.save();
    expect(Boolean(t.credential)).toBe(true);
    expect(t.address).toBe(`https://hooks.example/hooks/${t.id}`);
    const wrong = await f.send(t.id, f.clock.secret(), f.mr(1));
    const missing = await f.send(f.clock.newId(), t.credential, f.mr(1));
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toBe(await missing.text());
    f.switchConnection(false);
    await f.accept(t.id, t.credential, f.mr(1));
    expect((await f.list()).items[0]).toMatchObject({ connected: false });
    f.switchConnection(true);
    await f.accept(t.id, t.credential, f.mr(1));
    expect((await f.list()).items[0]).toMatchObject({ connected: true });
    expect((await f.list()).items[0]?.credential).toBeUndefined();
    expect((await f.save({}, t.id)).credential).toBeUndefined();
    const rotated = await f.save({ rotate: true }, t.id);
    expect(Boolean(rotated.credential && rotated.credential !== t.credential)).toBe(true);
    expect(rotated.connected).toBe(false);
    expect((await f.send(t.id, t.credential, f.mr(2))).status).toBe(401);
    await f.accept(t.id, rotated.credential, f.mr(2));
    const oversized = await f.send(t.id, rotated.credential, "x".repeat(5 * 1024 * 1024));
    expect(oversized.status).toBe(413);
  }));

test("GitLab saves each delivery with its dispatch job and admits each MR commit once", () =>
  use(async (f) => {
    const t = await f.save({
      filter: {
        kinds: ["pr"],
        actions: ["opened", "updated"],
        branches: ["feat*"],
        labels: ["ready"],
        authors: [1],
      },
    });
    const delivery = f.clock.newId();
    const first = await f.accept(t.id, t.credential, f.mr(2), undefined, delivery);
    expect(await f.accept(t.id, t.credential, f.mr(2), undefined, delivery)).toBe(first);
    const repeated = await f.accept(t.id, t.credential, f.mr(2, "update"));
    const next = await f.accept(t.id, t.credential, f.mr(3, "update"));
    expect(f.reads()).toBe(0);
    const jobs = f.store.change((tx) => {
      const saved: string[] = [];
      for (
        let item = tx.jobs.take(f.clock.now(), 60);
        item;
        item = tx.jobs.take(f.clock.now(), 60)
      ) {
        if (item.job.do === "github_dispatch") saved.push(item.job.start);
        tx.jobs.done(item.id, item.lease);
      }
      return saved;
    });
    expect(jobs.sort()).toEqual([first, repeated, next].sort());
    f.facts.head = sha(2);
    await f.dispatch(first);
    await f.dispatch(repeated);
    f.facts.head = sha(3);
    await f.dispatch(next);
    expect(f.row(first)?.inputs).toEqual({ number: 7, revision: "none", text: "none" });
    expect(f.row(repeated)?.state).toBe("skipped");
    const filtered = f.mr(4, "update");
    for (const edit of [
      { ...filtered, user: bob },
      { ...filtered, object_attributes: { ...filtered.object_attributes, labels: [] } },
    ]) {
      const start = await f.accept(t.id, t.credential, edit);
      await f.dispatch(start);
      expect(f.row(start)).toMatchObject({
        state: "skipped",
        problem: "The event did not match the trigger filters.",
      });
    }
    expect(f.runs()).toHaveLength(2);
  }));

test("GitLab verifies slug, permissions, edit history and comment commit before starting", () =>
  use(async (f) => {
    const t = await f.save({
      filter: {
        kinds: ["comment"],
        actions: ["created"],
        branches: ["feature"],
        commentBeginsWith: "/run",
      },
      paths: { revision: "commit" },
    });
    const send = () => f.accept(t.id, t.credential, f.note(), "Note Hook");
    f.facts.project = 6;
    const start = await send();
    await f.dispatch(start);
    expect((await f.list()).items[0]?.calls?.[0]).toMatchObject({
      state: "held",
      canStart: true,
      reason: "GitLab did not verify this project.",
    });
    f.facts.project = 5;
    f.facts.authorRole = 20;
    const guest = await send();
    await f.dispatch(guest);
    expect(f.row(guest)?.state).toBe("held");
    f.facts.authorRole = 30;
    f.facts.editor = 2;
    f.facts.editorRole = 20;
    const edited = await send();
    await f.dispatch(edited);
    expect(f.row(edited)?.state).toBe("held");
    f.facts.editor = undefined;
    f.facts.available = false;
    const unavailable = await send();
    await f.dispatch(unavailable);
    f.clock.pass(10_000);
    await f.dispatch(unavailable);
    expect(f.row(unavailable)).toMatchObject({
      state: "held",
      reason: "GitLab did not verify this project.",
    });
    f.facts.available = true;
    const retried = await f.release(start, true);
    expect(retried.ok).toBe(true);
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({ state: "started", inputs: { revision: sha(23) } });
    f.facts.comment = "/run-this build";
    const mismatched = await send();
    await f.dispatch(mismatched);
    expect(f.row(mismatched)).toMatchObject({
      state: "skipped",
      problem: "The event did not match the trigger filters.",
    });
  }));

test("GitLab reviews forks and applies the branch brake to a shared account", () =>
  use(async (f) => {
    const t = await f.save();
    f.facts.source = 6;
    const fork = await f.accept(t.id, t.credential, f.mr(2));
    await f.dispatch(fork);
    expect(f.row(fork)).toMatchObject({
      state: "held",
      reason: "This merge request is from a fork.",
    });
    expect((await f.release(fork, true)).ok).toBe(false);
    value(await f.services.door.handle(f.visitor, "trigger.decide_text", { id: fork }, f.req()));
    f.facts.source = 5;
    const address = new URL(f.mr(2).project.web_url);
    f.store.change((tx) =>
      tx
        .table("tool_accounts")
        .add({ id: `glab/${address.host}/1`, host: address.host, account: "alice" }),
    );
    for (const n of [2, 3, 4, 5, 6, 7, 8]) {
      f.facts.head = sha(n);
      const start = await f.accept(t.id, t.credential, f.mr(n, n > 2 ? "update" : "open"));
      await f.dispatch(start);
      expect(f.row(start)?.state).toBe(n === 8 ? "held" : "started");
    }
    f.clock.pass(hour + 1);
    f.facts.head = sha(9);
    const next = await f.accept(t.id, t.credential, f.mr(9, "update"));
    await f.dispatch(next);
    expect(f.row(next)?.state).toBe("started");

    value(
      await f.services.projects["project.footer.save"](
        f.who,
        { project: f.project, ...DEFAULT_FOOTER, comments: true },
        f.req(),
      ),
    );
    const comments = await f.save({ filter: { kinds: ["comment"] }, paths: {} });
    f.facts.comment = `Automation wrote a comment\n${footerLine(DEFAULT_FOOTER.template, { pipeline: "Build", step: "report", run: "7f3a" })}`;
    const marked = await f.accept(comments.id, comments.credential, f.note(), "Note Hook");
    await f.dispatch(marked);
    expect(f.row(marked)).toMatchObject({
      state: "skipped",
      reason: "This event's text ends with a Runvo footer.",
    });
  }));

test("GitLab retains no raw body or confidential mapped text and expires saved events", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["issue"] }, paths: { text: "issue.body" } });
    f.facts.confidential = true;
    const body = { ...f.issue(), unused: f.clock.secret() };
    const start = await f.accept(t.id, t.credential, body, "Confidential Issue Hook");
    const payload = () => f.store.read((tx) => tx.table("trigger_events").get(start)?.payload);
    expect(Boolean(payload())).toBe(true);
    expect(
      [description, body.unused, t.credential].some((text) => text && payload()?.includes(text)),
    ).toBe(false);
    await f.dispatch(start);
    expect(f.runs()).toHaveLength(0);
    const records = f.store.read((tx) =>
      JSON.stringify([
        tx.table("start_requests").find(),
        tx.table("audit").find(),
        tx.table("requests").find(),
      ]),
    );
    expect(
      [description, body.unused, t.credential].some((text) => text && records.includes(text)),
    ).toBe(false);
    expect(JSON.stringify(await f.list()).includes(description)).toBe(false);
    f.clock.pass(14 * 24 * hour);
    f.services.triggers.expireGitHub(start);
    expect(payload()).toBeUndefined();

    f.facts.confidential = false;
    const publicIssue = f.issue();
    const started = await f.accept(
      t.id,
      t.credential,
      {
        ...publicIssue,
        object_attributes: { ...publicIssue.object_attributes, confidential: false },
      },
      "Issue Hook",
    );
    await f.dispatch(started);
    expect(f.row(started)).toMatchObject({ state: "started", inputs: { text: description } });
  }));

test("GitLab honors pauses at receipt, Stop everything during API calls, and locked refusal", () =>
  use(async (f) => {
    const t = await f.save();
    const pause = (on: boolean) =>
      f.services.system["system.pause"](f.who, { on, project: f.project }, f.req());
    f.facts.head = sha(2);
    value(await pause(true));
    const held = await f.accept(t.id, t.credential, f.mr(2));
    f.clock.pass(10);
    value(await pause(false));
    await f.dispatch(held);
    expect(f.row(held)).toMatchObject({ state: "held", reason: "Runvo was paused." });
    expect(f.reads()).toBe(0);
    await f.save({ name: "Updated trigger" }, t.id);
    const toggle = (on: boolean) =>
      f.services.triggers["trigger.switch"](f.who, { id: t.id, on }, f.req());
    value(await toggle(false));
    expect((await f.send(t.id, t.credential, f.mr(2))).status).toBe(401);
    value(await toggle(true));
    expect((await f.release(held, true)).ok).toBe(true);
    await f.dispatch(held);
    expect(f.runs()).toHaveLength(1);
    const pending = await f.accept(t.id, t.credential, f.mr(3, "update"));
    const gate = Promise.withResolvers<void>();
    f.setHold(gate.promise);
    const dispatching = f.dispatch(pending);
    try {
      value(await f.services.system["system.stop_everything"](f.who, {}, f.req()));
    } finally {
      gate.resolve();
      await dispatching;
    }
    expect(f.row(pending)?.state).toBe("refused");
    expect(f.runs()).toHaveLength(1);
    await f.services.system.lock("Locked for the test.");
    expect((await f.send(t.id, t.credential, f.mr(4))).status).toBe(401);
  }));

test("GitLab approves a nested project by API id and checks the exact comment commit before checkout", () =>
  use(async (f) => {
    const repo = f.mr(1).project.web_url;
    value(
      await f.services.projects["project.trusted_repos.set"](
        f.who,
        { project: f.project, repos: [repo] },
        f.req(),
      ),
    );
    const t = await f.save({ filter: { kinds: ["comment", "pr"] } });
    const start = await f.accept(t.id, t.credential, f.note(), "Note Hook");
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({ state: "checking", ref: sha(23) });
    const refs: (string | undefined)[] = [];
    const launch = f.ports.backend.launch;
    f.ports.backend.launch = async (spec) => {
      if (spec.kind === "source_check") refs.push(spec.env.RUNVO_GIT_REF);
      return launch(spec);
    };
    await f.services.starts.check(start);
    expect(refs).toEqual([sha(23)]);
    f.facts.noteId++;
    const held = await f.accept(t.id, t.credential, f.note(), "Note Hook");
    await f.dispatch(held);
    expect(f.row(held)).toMatchObject({ state: "checking", ref: sha(23) });
    f.facts.available = false;
    await f.services.starts.check(held);
    expect(f.row(held)).toMatchObject({
      state: "held",
      reason: "GitLab did not verify the trusted repository.",
    });
    f.facts.available = true;
    f.facts.head = sha(3);
    expect((await f.release(held, true)).ok).toBe(true);
    await f.dispatch(held);
    expect(f.row(held)).toMatchObject({
      state: "held",
      reason: "The merge request moved after this comment’s commit was verified.",
    });
    expect((await f.release(held, true)).ok).toBe(false);
    const next = await f.accept(t.id, t.credential, f.mr(3, "update"));
    await f.dispatch(next);
    expect(f.row(next)).toMatchObject({ state: "checking", ref: sha(3) });
    f.facts.project = 6;
    await f.services.starts.check(next);
    expect(f.row(next)).toMatchObject({
      state: "held",
      reason: "GitLab did not verify the trusted repository.",
    });
    expect(refs).toEqual([sha(23)]);
  }, true));

test("restored GitLab hooks lose their credentials and remain off in standby", () =>
  use(async (f) => {
    const t = await f.save();
    const pending = await f.accept(t.id, t.credential, f.mr(2));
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
      expect(Boolean(restored.system.standby())).toBe(true);
      const list = value(
        await restored.triggers["trigger.list"](
          f.who,
          { pipeline: f.pipeline, kind: "gitlab" },
          f.req(),
        ),
      );
      expect(list.items[0]).toMatchObject({ id: t.id, on: false, connected: false });
      expect(list.items[0]?.address).toBeUndefined();
      expect(
        (await f.send(t.id, t.credential, f.mr(3), undefined, undefined, server.port)).status,
      ).toBe(401);
      await restored.triggers.dispatchGitHub(pending);
      expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    } finally {
      server.stop();
      store.close();
    }
  }));

test("GitLab approval uses the trigger connection and preserves saved URLs during an outage", () =>
  use(async (f) => {
    const repo = f.mr(2).project.web_url;
    const other = "https://example.test/group/other";
    const key = `trusted_repos:${f.project}`;
    const approve = (...repos: string[]) =>
      f.services.projects["project.trusted_repos.set"](
        f.who,
        { project: f.project, repos },
        f.req(),
      ).then(value);
    const saved = () => f.store.read((tx) => tx.table("settings").get(key)?.value);
    f.store.change((tx) => tx.table("settings").add({ id: key, value: [repo] }));
    f.switchConnection(false);
    expect(await approve(repo, other)).toEqual({ repos: [repo, other] });
    expect(saved()).toEqual([repo, other]);
    f.switchConnection(true);
    f.store.change((tx) => {
      const table = tx.table("connections");
      const work = table.find({ name: "work" })[0];
      if (!work) throw new Error("Missing test connection.");
      const newer = id<"secret">().parse(f.clock.newId());
      table.add({
        ...work,
        id: newer,
        name: "other",
        sealed: f.ports.vault.seal(f.clock.secret(), newer, 1),
      });
    });
    await f.save();
    const reads = f.reads();
    await approve(repo, other);
    expect(f.reads() - reads).toBe(1);
    expect(saved()).toEqual([{ url: repo, origin: f.address, id: 5, provider: "gitlab" }, other]);
  }, true));

test("GitLab verifies image rewrites and starts unedited diff and discussion notes", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["comment"] }, paths: { revision: "commit" } });
    f.facts.description = `![diagram](${upload})`;
    for (const [index, kind] of ["DiffNote", "DiscussionNote"].entries()) {
      f.facts.noteType = kind;
      f.facts.noteId = 88 + index;
      const body = f.note();
      const start = await f.accept(
        t.id,
        t.credential,
        {
          ...body,
          merge_request: {
            ...body.merge_request,
            description: `![diagram](${f.address}/-/project/5${upload})`,
          },
        },
        "Note Hook",
      );
      await f.dispatch(start);
      expect(f.row(start)).toMatchObject({ state: "started", inputs: { revision: sha(23) } });
    }
  }));

test("GitLab holds a subject that two people edited in the same second", () =>
  use(async (f) => {
    const t = await f.save();
    f.facts.head = sha(2);
    f.facts.editors = [1, 2];
    const start = await f.accept(t.id, t.credential, f.mr(2));
    await f.dispatch(start);
    expect(f.row(start)).toMatchObject({
      state: "held",
      reason: "GitLab did not identify the last editor.",
    });
  }));

test("GitLab saves a delivery and its job together or not at all", () =>
  use(async (f) => {
    const t = await f.save();
    f.facts.jobs = false;
    expect((await f.send(t.id, t.credential, f.mr(23))).status).toBeGreaterThanOrEqual(500);
    expect(
      f.store.read((tx) => [
        tx.table("start_requests").find().length,
        tx.table("trigger_events").find().length,
      ]),
    ).toEqual([0, 0]);
    f.facts.jobs = true;
    const start = await f.accept(t.id, t.credential, f.mr(23));
    await f.dispatch(start);
    expect(f.row(start)?.state).toBe("started");
  }));

test("GitLab starts only for the chosen actions", () =>
  use(async (f) => {
    const t = await f.save({
      filter: { kinds: ["pr", "comment"], actions: ["opened", "updated", "created"] },
    });
    const closed = await f.accept(t.id, t.credential, f.mr(23, "close"));
    await f.dispatch(closed);
    expect(f.row(closed)).toMatchObject({
      state: "skipped",
      problem: "The event did not match the trigger filters.",
    });
    const opened = await f.accept(t.id, t.credential, f.mr(23));
    await f.dispatch(opened);
    expect(f.row(opened)?.state).toBe("started");
  }));

test("GitLab skips a merge request on another branch, also during a pause and without asking GitLab", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["pr"], branches: ["release"] } });
    for (const on of [false, true]) {
      value(await f.services.system["system.pause"](f.who, { on, project: f.project }, f.req()));
      const other = await f.accept(t.id, t.credential, f.mr(on ? 2 : 3));
      await f.dispatch(other);
      expect(f.row(other)).toMatchObject({
        state: "skipped",
        problem: "The event did not match the trigger filters.",
      });
    }
    expect(f.reads()).toBe(0);
  }));

test("GitLab checks the delivered MR commit, and checks forks after a pause", () =>
  use(async (f) => {
    const t = await f.save();
    const stale = await f.accept(t.id, t.credential, f.mr(2));
    await f.dispatch(stale);
    expect(f.row(stale)).toMatchObject({
      state: "held",
      reason: "GitLab did not verify the merge request’s commit.",
    });
    value(
      await f.services.system["system.pause"](f.who, { on: true, project: f.project }, f.req()),
    );
    f.facts.source = 6;
    const fork = await f.accept(t.id, t.credential, f.mr(2));
    await f.dispatch(fork);
    expect(f.row(fork)).toMatchObject({ state: "held", reason: "Runvo was paused." });
    expect((await f.release(fork, true)).ok).toBe(true);
    await f.dispatch(fork);
    expect(f.row(fork)).toMatchObject({
      state: "held",
      reason: "This merge request is from a fork.",
    });
    expect((await f.release(fork, true)).ok).toBe(false);
  }));

test("GitLab holds non-members without an API retry and retries a temporary API failure once", () =>
  use(async (f) => {
    const t = await f.save({ filter: { kinds: ["issue"] } });
    f.facts.authorRole = 0;
    const outsider = await f.accept(t.id, t.credential, f.issue(), "Issue Hook");
    await f.dispatch(outsider);
    expect(f.row(outsider)).toMatchObject({
      state: "held",
      reason: "A stranger started this run.",
    });
    expect((await f.release(outsider, true)).ok).toBe(false);
    f.facts.authorRole = 30;
    f.facts.available = false;
    const unavailable = await f.accept(t.id, t.credential, f.issue(), "Issue Hook");
    await f.dispatch(unavailable);
    expect(f.row(unavailable)).toMatchObject({ state: "pending", githubRetried: true });
    f.facts.available = true;
    f.clock.pass(10_000);
    await f.dispatch(unavailable);
    expect(f.row(unavailable)?.state).toBe("started");
  }));

test("GitLab verifies the editor of the exact edited comment text", () =>
  use(async (f) => {
    const t = await f.save({
      filter: { kinds: ["comment"], actions: ["edited"] },
      paths: { text: "comment.text" },
    });
    f.facts.noteEditor = 2;
    const edited = () => {
      const body = f.note();
      return { ...body, object_attributes: { ...body.object_attributes, action: "update" } };
    };
    f.facts.editorRole = 20;
    const untrusted = await f.accept(t.id, t.credential, edited(), "Note Hook");
    await f.dispatch(untrusted);
    expect(f.row(untrusted)?.state).toBe("held");
    expect((await f.release(untrusted, true)).ok).toBe(false);

    f.facts.editorRole = 30;
    f.facts.noteId++;
    const trusted = await f.accept(t.id, t.credential, edited(), "Note Hook");
    await f.dispatch(trusted);
    expect(f.row(trusted)).toMatchObject({ state: "started", inputs: { text: comment } });

    f.facts.noteId++;
    const stale = await f.accept(t.id, t.credential, edited(), "Note Hook");
    f.facts.comment = "A different revision";
    await f.dispatch(stale);
    expect(f.row(stale)).toMatchObject({
      state: "held",
      reason: "GitLab did not verify the text in this delivery.",
    });
  }));

test("GitLab uses fresh text and editor facts, including a REST revision within one GraphQL second", () =>
  use(async (f) => {
    f.store.change((tx) =>
      tx
        .table("tool_accounts")
        .add({ id: "glab/2", account: "bob", host: new URL(f.address).host }),
    );
    f.facts.noteEditor = 2;
    const trigger = await f.save({ paths: {}, filter: { kinds: ["comment"] } });
    const start = await f.accept(trigger.id, trigger.credential, f.note(), "Note Hook");
    await f.dispatch(start);
    const open = () =>
      f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()).then(value);

    const decide = (basis: string | undefined) =>
      f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis }, f.req());
    const card = await open();
    expect(card.texts).toEqual([
      { name: "comment", value: comment, author: "alice (#1)", editor: "bob (#2)" },
    ]);
    expect(card.original).toBe(`${f.address}/${path}/-/merge_requests/7#note_88`);
    expect(card.basis).toBeDefined();
    f.facts.noteRestTime = "2026-12-28T12:00:00.593Z";
    expect(await decide(card.basis)).toMatchObject({
      ok: false,
      problems: [expect.objectContaining({ code: "changed_meanwhile" })],
    });
    expect(f.runs()).toHaveLength(0);

    f.facts.available = false;
    expect(await open()).toMatchObject({ reason: "Runvo could not reach GitLab. Try again." });
    f.facts.available = true;
    const latest = await open();
    expect(latest.basis).toBeDefined();
    value(await decide(latest.basis));
    expect(f.runs()).toHaveLength(1);
  }));

test("Only the signed-in owner can answer a GitLab event", () =>
  use(async (f) => {
    f.store.change((tx) =>
      tx
        .table("tool_accounts")
        .add({ id: "glab/1", account: "alice", host: new URL(f.address).host }),
    );
    const trigger = await f.save({ paths: {}, filter: { kinds: ["comment"] } });
    const start = await f.accept(trigger.id, trigger.credential, f.note(), "Note Hook");
    await f.dispatch(start);
    const { basis } = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(basis).toBeDefined();
    for (const caller of [
      undefined,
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
      const visitor = {
        ...f.visitor,
        caller,
        session: caller === f.who ? undefined : f.visitor.session,
      };
      expect(
        await f.services.door.handle(visitor, "trigger.decide_text", { id: start, basis }, f.req()),
      ).toMatchObject({ ok: false });
    }
    expect(f.runs()).toHaveLength(0);
    expect(f.row(start)?.state).toBe("held");
    value(
      await f.services.door.handle(f.visitor, "trigger.decide_text", { id: start, basis }, f.req()),
    );
    expect(f.runs()).toHaveLength(1);
  }));

test("GitLab retries a temporary GraphQL-only outage for a trusted issue", () =>
  use(async (f) => {
    const trigger = await f.save({ filter: { kinds: ["issue"] }, paths: {} });
    f.facts.graphAvailable = false;
    const start = await f.accept(trigger.id, trigger.credential, f.issue(), "Issue Hook");
    await f.dispatch(start);
    expect(f.row(start)?.state).toBe("pending");
    f.facts.graphAvailable = true;
    f.clock.pass(10_000);
    await f.dispatch(start);
    expect(f.runs()).toHaveLength(1);
  }));

test("GitLab cannot reuse a confirmation after another edit within the same GraphQL second", () =>
  use(async (f) => {
    f.store.change((tx) =>
      tx
        .table("tool_accounts")
        .add({ id: "glab/2", account: "bob", host: new URL(f.address).host }),
    );
    f.facts.noteEditor = 2;
    const trigger = await f.save({ paths: {}, filter: { kinds: ["comment"] } });
    const start = await f.accept(trigger.id, trigger.credential, f.note(), "Note Hook");
    await f.dispatch(start);
    const open = (id: string) =>
      f.services.door.handle(f.visitor, "trigger.text_review", { id }, f.req()).then(value);
    const card = await open(start);
    expect(card.basis).toBeDefined();
    value(
      await f.services.door.handle(
        f.visitor,
        "trigger.decide_text",
        { id: start, basis: card.basis },
        f.req(),
      ),
    );
    f.facts.noteRestTime = "2026-12-28T12:00:00.593Z";
    const body = f.note();
    const edited = await f.accept(
      trigger.id,
      trigger.credential,
      { ...body, object_attributes: { ...body.object_attributes, action: "update" } },
      "Note Hook",
    );
    await f.dispatch(edited);
    expect(f.runs()).toHaveLength(1);
    expect((await open(edited)).texts.map(({ name }) => name)).toEqual(["comment"]);
  }));

test("GitLab reviews a mapped merge request text-only update", () =>
  use(async (f) => {
    f.store.change((tx) =>
      tx
        .table("tool_accounts")
        .add({ id: "glab/1", account: "alice", host: new URL(f.address).host }),
    );
    f.facts.editor = 1;
    const trigger = await f.save({
      paths: { text: "pr.body" },
      filter: { kinds: ["pr"], actions: ["updated"] },
    });
    const body = f.mr(23, "update");
    const start = await f.accept(trigger.id, trigger.credential, {
      ...body,
      object_attributes: { ...body.object_attributes, oldrev: undefined },
      changes: { description: { previous: "Old", current: description } },
    });
    await f.dispatch(start);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card.texts.map(({ name }) => name)).toContain("body");
    expect(card.basis).toBeDefined();
    expect(f.runs()).toHaveLength(0);
  }));

test("an outside GitLab editor needs review when the merge request text is not mapped", () =>
  use(async (f) => {
    f.facts.editor = 2;
    f.facts.editorRole = 20;
    const trigger = await f.save({ paths: {}, filter: { kinds: ["pr"], actions: ["updated"] } });
    const body = f.mr(23, "update");
    const start = await f.accept(trigger.id, trigger.credential, {
      ...body,
      object_attributes: { ...body.object_attributes, oldrev: undefined },
      changes: { description: { previous: "Old", current: description } },
    });
    await f.dispatch(start);
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card).toMatchObject({
      outside: true,
      texts: expect.arrayContaining([
        expect.objectContaining({ name: "body", editor: "bob (#2)" }),
      ]),
    });
    expect(card.basis).toBeDefined();
  }));

const groupHooks = "/api/v4/groups/group%2Fnested/hooks";

test.each(["never", undefined] as const)(
  "webhook recovery tests a GitLab group hook first, holds what arrives meanwhile, then fetches what was missed (hold after: %s)",
  (holdAfterMinutes) =>
    use(async (f) => {
      const trigger = await f.save({ holdAfterMinutes });
      f.facts.head = sha(23);
      const from = f.clock.now();
      f.clock.pass(2 * hour);
      const delivery = f.clock.newId();
      const posts: string[] = [];
      let tested: string | undefined;
      let received: string | undefined;
      let enabled = false;
      const hook = () => ({
        id: 12,
        url: trigger.address,
        alert_status: enabled ? "executable" : "disabled",
        disabled_until: null,
        merge_requests_events: true,
        log_failed_deliveries: true,
      });
      f.setRecovery(async (request) => {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/api/v4/projects/")) return Response.json([]);
        if (url.pathname === groupHooks) return Response.json([hook()]);
        if (url.pathname === `${groupHooks}/12`) return Response.json(hook());
        if (url.pathname === `${groupHooks}/12/events`) {
          if (url.searchParams.get("page") === "2") {
            return Response.json([
              {
                id: 2,
                created_at: new Date(from + 1000).toISOString().replace("Z", "+00:00"),
                request_headers: { "Idempotency-Key": delivery },
                response_status: "internal error",
                request_data: f.mr(23),
              },
            ]);
          }
          return Response.json(
            [
              {
                id: 3,
                created_at: new Date(f.clock.now() - 1000).toISOString(),
                request_headers: { "Idempotency-Key": f.clock.newId() },
                response_status: "202",
                request_data: f.mr(24),
              },
            ],
            { headers: { "x-next-page": "2" } },
          );
        }
        if (request.method !== "POST") return new Response(null, { status: 404 });
        posts.push(url.pathname);
        if (url.pathname === `${groupHooks}/12/test/merge_requests_events`) {
          enabled = true;
        } else if (url.pathname === `${groupHooks}/12/events/2/resend`) {
          received = await f.accept(
            trigger.id,
            trigger.credential,
            f.mr(23),
            "Merge Request Hook",
            delivery,
          );
        }
        return url.pathname.includes("/test/")
          ? Response.json({ message: "201 Created" }, { status: 201 })
          : Response.json({ response_status: 202 });
      });
      await f.services.triggers.checkRepositoryHooks();
      expect(posts).toEqual([`${groupHooks}/12/test/merge_requests_events`]);
      tested = await f.accept(trigger.id, trigger.credential, f.mr(24));
      await f.dispatch(tested);
      expect(f.row(tested)).toMatchObject({
        state: "held",
        reason: "This arrived while Runvo was testing the GitLab hook. Start it?",
      });
      expect(f.runs()).toHaveLength(0);
      f.clock.pass(30_000);
      await f.services.triggers.checkRepositoryHooks();
      expect(posts).toHaveLength(1);
      f.clock.pass(31_000);
      await f.services.triggers.checkRepositoryHooks();
      expect(posts.slice(1)).toEqual([`${groupHooks}/12/events/2/resend`]);
      if (!received) throw new Error("GitLab did not send the recovery delivery.");
      await f.dispatch(received);
      // Two hours old: held with its time, unless the owner said never.
      expect(f.row(received)).toMatchObject(
        holdAfterMinutes
          ? { state: "started" }
          : {
              state: "held",
              reason: "This arrived while Runvo was away. Start it?",
              githubRecoveredAt: from + 1000,
            },
      );
      expect(
        await f.accept(trigger.id, trigger.credential, f.mr(23), "Merge Request Hook", delivery),
      ).toBe(received);
      expect(f.runs()).toHaveLength(holdAfterMinutes ? 1 : 0);
      expect((await f.list()).items[0]?.recovery).toMatchObject({ fetched: 1, gap: { from } });
    }),
);

test.each(["complete", "oversize", "non_object", "missing", "other address", "length"])(
  "GitLab recovery reads hook history (%s)",
  (kind) =>
    use(async (f) => {
      const trigger = await f.save();
      const delivery = f.clock.newId();
      const body = f.mr(23);
      const posts: string[] = [];
      const requestData = ["complete", "other address", "length"].includes(kind)
        ? body
        : kind === "missing"
          ? undefined
          : { [kind]: true };
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        if (request.method === "POST") posts.push(pathname);
        if (pathname === groupHooks)
          return Response.json([{ id: 12, url: trigger.address, alert_status: "executable" }]);
        if (pathname === `${groupHooks}/12/events`)
          return Response.json([
            {
              id: 2,
              url: kind === "other address" ? "https://another.example" : trigger.address,
              trigger: "merge_request_hooks",
              created_at: new Date(f.clock.now()).toISOString(),
              request_headers: {
                "Idempotency-Key": delivery,
                "X-Gitlab-Event": "Merge Request Hook",
                ...(kind === "length" && { "Content-Length": String(5 * 1024 * 1024 + 1) }),
              },
              response_status: kind === "missing" ? "internal error" : "504",
              request_data: requestData,
            },
          ]);
        return Response.json([]);
      });
      await f.services.triggers.checkRepositoryHooks();
      expect(posts).toEqual([]);
      const first = f.store.read((tx) => tx.table("start_requests").find()[0]);
      if (kind !== "complete") {
        expect(first).toBeUndefined();
        expect((await f.list()).items[0]?.recovery).toMatchObject({
          fetched: 0,
          gap: { from: f.clock.now() },
        });
        if (kind === "length")
          expect((await f.list()).items[0]?.recovery?.missing?.oversized).toBe(true);
        return;
      }
      if (!first) throw new Error("The missed delivery was not saved.");
      await f.dispatch(first.id);
      expect(f.row(first.id)?.reason ?? f.row(first.id)?.problem).toBeUndefined();
      expect(f.runs()).toHaveLength(1);
      expect((await f.list()).items[0]?.recovery).toMatchObject({
        fetched: 1,
        fetchedOnly: { count: 1, since: f.clock.now() },
        gap: undefined,
      });
      expect(
        await f.accept(trigger.id, trigger.credential, body, "Merge Request Hook", delivery),
      ).toBe(first.id);
      expect((await f.list()).items[0]?.recovery).toMatchObject({
        fetchedOnly: undefined,
        gap: undefined,
      });
    }),
);

test("webhook recovery reports when GitLab does not log failures, even with no events", () =>
  use(async (f) => {
    const trigger = await f.save();
    const from = f.clock.now();
    let logging = true;
    let posts = 0;
    const scope = `/api/v4/projects/${encodeURIComponent(path)}/hooks`;
    f.setRecovery((request) => {
      if (request.method !== "GET") posts++;
      const url = new URL(request.url);
      const hook = {
        id: 12,
        url: trigger.address,
        alert_status: "executable",
        log_failed_deliveries: logging,
      };
      if (url.pathname === scope) return Response.json([hook]);
      if (url.pathname === `${scope}/12`) return Response.json(hook);
      return Response.json([]);
    });
    await f.services.triggers.checkRepositoryHooks();
    f.clock.pass(10 * 60_000);
    logging = false;
    await f.services.triggers.checkRepositoryHooks();
    expect((await f.list()).items[0]?.recovery?.gap).toEqual({ from, to: f.clock.now() });
    expect(posts).toBe(0);
    expect(f.runs()).toHaveLength(0);
  }));

test("webhook recovery waits on GitLab Retry-After and explains the api scope after a refusal", () =>
  use(async (f) => {
    const trigger = await f.save();
    const check = () =>
      f.services.triggers["trigger.check"](f.who, { id: trigger.id }, f.req()).then(value);
    let response = new Response(null, {
      status: 429,
      headers: { "retry-after": new Date(f.clock.now() + 60_000).toUTCString() },
    });
    f.setRecovery(() => response.clone());
    const deferred = () => f.services.triggers["trigger.check"](f.who, { id: trigger.id }, f.req());
    expect(await deferred()).toMatchObject({
      ok: false,
      problems: [{ text: expect.stringContaining("can try again after") }],
    });
    f.clock.pass(59_000);
    expect((await deferred()).ok).toBe(false);
    expect(f.reads()).toBe(1);
    f.clock.pass(1000);
    response = Response.json([{ id: 12, url: trigger.address, alert_status: "executable" }]);
    const scope = `/api/v4/projects/${encodeURIComponent(path)}/hooks`;
    f.setRecovery((request) =>
      new URL(request.url).pathname === scope
        ? response.clone()
        : new Response(null, { status: 401 }),
    );
    expect((await check()).recovery?.problem).toContain("api scope");
    const reads = f.reads();
    expect((await deferred()).ok).toBe(false);
    expect(f.reads()).toBe(reads);
    const other = await f.save();
    f.setRecovery(() => new Response(null, { status: 401 }));
    expect(
      value(await f.services.triggers["trigger.check"](f.who, { id: other.id }, f.req())).recovery
        ?.problem,
    ).toContain("api scope");
    expect(f.reads()).toBe(reads + 1);
  }));

test("webhook recovery reports GitLab downtime even when the hook is already working again", () =>
  use(async (f) => {
    const trigger = await f.save();
    const from = f.clock.now();
    const scope = `/api/v4/projects/${encodeURIComponent(path)}/hooks`;
    f.setRecovery((request) => {
      const url = new URL(request.url);
      const hook = {
        id: 12,
        url: trigger.address,
        alert_status: "executable",
        log_failed_deliveries: true,
      };
      return Response.json(
        url.pathname === scope ? [hook] : url.pathname === `${scope}/12` ? hook : [],
      );
    });
    await f.services.triggers.checkRepositoryHooks();
    f.clock.pass(60_000);
    const rebooted = makeServices(f.ports);
    await rebooted.triggers.checkRepositoryHooks();
    expect((await f.list()).items[0]?.recovery?.gap).toEqual({ from, to: f.clock.now() });
    expect(f.runs()).toHaveLength(0);
  }));

test("webhook recovery finds a newly installed project hook after optional group discovery is refused", () =>
  use(async (f) => {
    const trigger = await f.save();
    const scope = `/api/v4/projects/${encodeURIComponent(path)}/hooks`;
    let installed = false;
    f.setRecovery((request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname.startsWith("/api/v4/groups/")) return new Response(null, { status: 403 });
      return Response.json(
        pathname === scope && installed
          ? [{ id: 12, url: trigger.address, alert_status: "executable" }]
          : [],
      );
    });
    await f.services.triggers.checkRepositoryHooks();
    expect((await f.list()).items[0]?.recovery?.problem).not.toContain("api scope");
    installed = true;
    f.clock.pass(10 * 60_000);
    await f.services.triggers.checkRepositoryHooks();
    expect((await f.list()).items[0]?.recovery).toMatchObject({ lastAt: f.clock.now() });
    expect((await f.list()).items[0]?.recovery?.problem).toBeUndefined();
  }));

test("an acknowledged GitLab logging gap stays dismissed while logging is off", () =>
  use(async (f) => {
    const trigger = await f.save();
    const scope = `/api/v4/projects/${encodeURIComponent(path)}/hooks`;
    f.clock.pass(60_000);
    f.setRecovery((request) => {
      const url = new URL(request.url);
      const hook = {
        id: 12,
        url: trigger.address,
        alert_status: "executable",
        log_failed_deliveries: false,
      };
      return Response.json(
        url.pathname === scope ? [hook] : url.pathname === `${scope}/12` ? hook : [],
      );
    });
    const tick = f.services.triggers.checkRepositoryHooks;
    await tick();
    const gap = (await f.list()).items[0]?.recovery?.gap;
    if (!gap) throw new Error("No gap was reported.");
    value(await f.services.triggers["trigger.ack_gap"](f.who, { id: trigger.id, ...gap }, f.req()));
    f.clock.pass(10 * 60_000);
    await tick();
    const recovery = (await f.list()).items[0]?.recovery;
    expect(recovery?.gap).toBeUndefined();
    expect(recovery?.problem).toContain("log failed deliveries");
    expect(f.store.read((tx) => tx.table("triggers").get(trigger.id)?.recovery?.lastAt)).toBe(
      gap.to,
    );
  }));

test("GitLab recovery tests another enabled event if the project has no data for the first", () =>
  use(async (f) => {
    const trigger = await f.save();
    const scope = `/api/v4/projects/${encodeURIComponent(path)}/hooks`;
    const posts: string[] = [];
    f.setRecovery((request) => {
      const pathname = new URL(request.url).pathname;
      if (request.method === "POST") {
        posts.push(pathname);
        if (pathname.endsWith("/issues_events"))
          return Response.json({ message: "Ensure the project has issues" }, { status: 422 });
        return Response.json({ message: "201 Created" }, { status: 201 });
      }
      return Response.json(
        pathname === scope
          ? [
              {
                id: 12,
                url: trigger.address,
                alert_status: "disabled",
                issues_events: true,
                merge_requests_events: true,
              },
            ]
          : [],
      );
    });
    await f.services.triggers.checkRepositoryHooks();
    expect(posts).toEqual([
      `${scope}/12/test/issues_events`,
      `${scope}/12/test/merge_requests_events`,
    ]);
  }));

test("a long Runvo pause preserves GitLab history coverage until the hook disappears", () =>
  use(async (f) => {
    const trigger = await f.save();
    const scope = `/api/v4/projects/${encodeURIComponent(path)}/hooks`;
    let installed = true;
    f.setRecovery((request) => {
      const url = new URL(request.url);
      const hook = { id: 12, url: trigger.address, alert_status: "executable" };
      if (url.pathname === `${scope}/12`)
        return installed ? Response.json(hook) : new Response(null, { status: 404 });
      return Response.json(url.pathname === scope && installed ? [hook] : []);
    });
    const tick = f.services.triggers.checkRepositoryHooks;
    await tick();
    const pause = (on: boolean) =>
      f.services.system["system.pause"](f.who, { project: f.project, on }, f.req()).then(value);
    await pause(true);
    f.clock.pass(21 * 60_000);
    await tick();
    await pause(false);
    await tick();
    expect((await f.list()).items[0]?.recovery?.gap).toBeUndefined();
    const lastGood = f.clock.now();
    f.clock.pass(10 * 60_000);
    installed = false;
    await tick();
    expect((await f.list()).items[0]?.recovery).toMatchObject({
      gap: { from: lastGood, to: f.clock.now() },
      lastAt: lastGood,
    });
  }));

test("GitLab outside approval binds the fresh editor, REST millisecond revision and MR ref", () =>
  use(async (f) => {
    const repo = f.mr(1).project.web_url;
    value(
      await f.services.projects["project.trusted_repos.set"](
        f.who,
        { project: f.project, repos: [repo] },
        f.req(),
      ),
    );
    const trigger = await f.save({ filter: { kinds: ["comment"] } });
    f.facts.source = 6;
    f.facts.noteEditor = 2;
    f.facts.editorRole = 20;
    const event = await f.accept(trigger.id, trigger.credential, f.note(), "Note Hook");
    await f.dispatch(event);
    const open = () =>
      f.services.door.handle(f.visitor, "trigger.text_review", { id: event }, f.req()).then(value);

    const decide = (basis?: string) =>
      f.services.door.handle(f.visitor, "trigger.decide_text", { id: event, basis }, f.req());
    const card = await open();
    expect(card).toMatchObject({
      outside: true,
      fork: true,
      commit: sha(23),
      original: `${repo}/-/merge_requests/7#note_88`,
      texts: expect.arrayContaining([
        { name: "comment", value: comment, author: "alice (#1)", editor: "bob (#2)" },
      ]),
    });
    expect(card.basis).toBeDefined();
    f.facts.noteRestTime = "2026-12-28T12:00:00.593Z";
    expect((await decide(card.basis)).ok).toBe(false);
    const updated = await open();
    expect(updated.basis).toBeDefined();
    const refs: (string | undefined)[] = [];
    const backend = f.ports.backend;
    const launch = backend.launch;
    backend.launch = async (spec) => {
      const result = await launch(spec);
      if (spec.kind === "source_check") {
        refs.push(spec.env.RUNVO_GIT_REF);
        backend.say(spec.execution, JSON.stringify({ commit: sha(23), onBranch: false }));
      } else if (spec.kind === "checkout") refs.push(spec.env.RUNVO_GIT_PULL_REF);
      backend.end(spec.execution, { success: true });
      return result;
    };
    value(await decide(updated.basis));
    for (let i = 0; i < 4; i++) await f.services.starts.check(event);
    expect(refs).toEqual(["refs/merge-requests/7/head", "refs/merge-requests/7/head"]);
    expect(f.runs()).toEqual([expect.objectContaining({ trust: "untrusted", commit: sha(23) })]);
  }, true));

test("a GitLab outside card shows safe inputs and hosts when its text can no longer be verified", () =>
  use(async (f) => {
    const trigger = await f.save({ paths: { number: "pr.number" } });
    f.facts.source = 6;
    const start = await f.accept(trigger.id, trigger.credential, f.mr(23));
    await f.dispatch(start);
    f.facts.subjectAvailable = false;
    const card = value(
      await f.services.door.handle(f.visitor, "trigger.text_review", { id: start }, f.req()),
    );
    expect(card).toMatchObject({
      outside: true,
      texts: [],
      inputs: { number: 7 },
      hosts: { build: [] },
    });
    expect(card.basis).toBeUndefined();
  }));

test("GitLab looks up an older pending delivery when its history gains a complete body", () =>
  use(async (f) => {
    const trigger = await f.save();
    const hook = { id: 12, url: trigger.address, alert_status: "executable" };
    const original = f.clock.now();
    const key = f.clock.newId();
    let complete = false;
    let resends = 0;
    f.setRecovery((request) => {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === groupHooks) return Response.json([hook]);
      if (pathname === `${groupHooks}/12`) return Response.json(hook);
      if (request.method === "POST") {
        resends++;
        return Response.json({ response_status: 504 });
      }
      if (pathname === `${groupHooks}/12/events`) {
        if (searchParams.get("page") === "2") {
          return Response.json([
            {
              id: 2,
              url: trigger.address,
              created_at: new Date(original).toISOString(),
              request_headers: { "Idempotency-Key": key, "X-Gitlab-Event": "Merge Request Hook" },
              response_status: "504",
              request_data: complete ? f.mr(23) : undefined,
            },
          ]);
        }
        return Response.json(
          [
            {
              id: 3,
              created_at: new Date(original + 30_000).toISOString(),
              response_status: "202",
            },
          ],
          { headers: { "x-next-page": "2" } },
        );
      }
      return Response.json([]);
    });
    f.clock.pass(5 * 60_000);
    await f.services.triggers.checkRepositoryHooks();
    expect(resends).toBe(1);
    expect((await f.list()).items[0]?.recovery?.fetched).toBe(0);
    f.clock.pass(10 * 60_000);
    complete = true;
    await f.services.triggers.checkRepositoryHooks();
    expect(resends).toBe(1);
    expect((await f.list()).items[0]?.recovery?.fetched).toBe(1);
  }));

test.each(["oversize", "non_object", "internal error", "504"])(
  "GitLab reports the full check gap for unavailable data (%s)",
  (kind) =>
    use(async (f) => {
      const trigger = await f.save();
      const from = f.clock.now();
      const at = from + 5 * 60_000;
      const delivery = f.clock.newId();
      const posts: string[] = [];
      f.clock.pass(9 * 60_000);
      f.setRecovery((request) => {
        const { pathname } = new URL(request.url);
        if (request.method === "POST") {
          posts.push(pathname);
          return new Response(null, { status: 202 });
        }
        if (pathname === groupHooks)
          return Response.json([{ id: 12, url: trigger.address, alert_status: "executable" }]);
        if (pathname === `${groupHooks}/12/events`) {
          return Response.json([
            {
              id: 2,
              url: trigger.address,
              created_at: new Date(at).toISOString(),
              request_headers: {
                "Idempotency-Key": delivery,
                "X-Gitlab-Event": "Merge Request Hook",
              },
              response_status: kind === "internal error" ? kind : "504",
              request_data:
                kind === "oversize" || kind === "non_object" ? { [kind]: true } : undefined,
            },
          ]);
        }
        return Response.json([]);
      });
      await f.services.triggers.checkRepositoryHooks();
      expect(posts).toEqual(kind === "504" ? [`${groupHooks}/12/events/2/resend`] : []);
      expect(f.store.read((tx) => tx.table("start_requests").find())).toHaveLength(0);
      expect((await f.list()).items[0]?.recovery?.gap).toEqual({ from, to: f.clock.now() });
    }),
);

test("GitLab recovers a held delivery during a pause without logging the request", () =>
  use(async (f) => {
    const trigger = await f.save();
    value(
      await f.services.system["system.pause"](f.who, { on: true, project: f.project }, f.req()),
    );
    f.clock.pass(60_000);
    const body = { ...f.mr(23), sample: "GitLab recovery body canary" };
    const headers = {
      "Idempotency-Key": f.clock.newId(),
      "X-Gitlab-Event": "Merge Request Hook",
      "X-Gitlab-Token": "GitLab recovery header canary",
    };
    const posts: string[] = [];
    f.setRecovery((request) => {
      const { pathname } = new URL(request.url);
      if (request.method === "POST") posts.push(pathname);
      if (pathname === groupHooks)
        return Response.json([{ id: 12, url: trigger.address, alert_status: "executable" }]);
      if (pathname === `${groupHooks}/12/events`) {
        return Response.json([
          {
            id: 2,
            url: trigger.address,
            created_at: new Date(f.clock.now()).toISOString(),
            response_status: "504",
            request_headers: headers,
            request_data: body,
          },
        ]);
      }
      return Response.json([]);
    });
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((name) =>
      spyOn(console, name).mockImplementation(() => {}),
    );
    try {
      await f.services.triggers.checkRepositoryHooks();
      const saved = f.store.read((tx) => tx.table("start_requests").find()[0]);
      if (!saved) throw new Error("The API delivery was not saved during the pause.");
      const beforeDispatch = f.reads();
      await f.dispatch(saved.id);
      expect(f.reads()).toBe(beforeDispatch);
      expect(f.row(saved.id)).toMatchObject({ state: "held", reason: "Runvo was paused." });
      expect(posts).toEqual([]);
      expect(f.runs()).toHaveLength(0);
      const reported = JSON.stringify([await f.list(), spies.map((spy) => spy.mock.calls)]);
      expect(reported.includes(body.sample)).toBe(false);
      expect(reported.includes(headers["X-Gitlab-Token"])).toBe(false);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }));
