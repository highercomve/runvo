import { expect, test } from "bun:test";
import { isOperation, type Operations, READS } from "@runvo/api";
import type { Action, Caller, ok as Ok, RequestId, UserId } from "@runvo/core";
import { accessRules, ok, operationCatalog, refuse } from "@runvo/core";
import { fakeClock, fakeStore } from "@runvo/fakes";
import type { Ports } from "@runvo/ports";
import { makeServices } from "..";
import type { Visitor } from "../interfaces";
import { notificationHandlers } from "../notifications";
import { makeDoor } from ".";

const id = "01890000-0000-7000-8000-000000000001" as never;

/** A good question for every action; one that is missing doesn't compile. */
const good: { [A in Action]: Operations[A]["in"] } = {
  "project.list": {},
  "project.save": { name: "p" },
  "project.setup": { project: id },
  "project.setup_look": { project: id, repository: "https://github.com/a/b" },
  "project.setup_preview": { project: id, choices: {} },
  "project.setup_save": { project: id, choices: {} },
  "project.footer.save": {
    project: id,
    template: "Runvo {run}",
    comments: true,
    descriptions: false,
  },
  "project.footer.dismiss": { project: id },
  "project.delete": { id },
  "project.trusted_repos.get": { project: id },
  "project.trusted_repos.set": { project: id, repos: ["https://github.com/example/repo"] },
  "pipeline.list": {},
  "pipeline.get": { id },
  "pipeline.check": { project: id, yaml: "" },
  "pipeline.catalog": { project: id },
  "pipeline.propose": { project: id, yaml: "", why: "Improve the pipeline." },
  "pipeline.proposal": { id },
  "pipeline.proposals": {},
  "pipeline.decide_proposal": { id, decision: "save" },
  "pipeline.save": { project: id, yaml: "" },
  "pipeline.delete": { id },
  "pipeline.examples": {},
  "pipeline.save_inputs": { id, name: "n", values: null },
  "start.now": { pipeline: id, inputs: {} },
  "start.get": { id: "s" },
  "start.waiting": {},
  "start.stop": { id: "s" },
  "start.held": {},
  "start.release": { ids: [], start: false },
  "run.list": {},
  "run.get": { id },
  "run.inspect": { id },
  "run.page": { id, execution: id },
  "run.press": { id, button: "stop_run", basis: "1" },
  "run.log": { execution: id, from: 0 },
  "run.activity": { attempt: id },
  "run.given": { id, attempt: id },
  "run.files": { id },
  "inbox.list": {},
  "inbox.ignore": { ids: [id] },
  "inbox.move_back": { entries: [{ id, token: "ignored" }] },
  "inbox.get": { id },
  "inbox.answer": { id, text: "t" },
  "inbox.permit": { id, allow: true, basis: "1" },
  "inbox.approve": { id, approve: true, basis: "1" },
  "inbox.allow_more_work": { id, goOn: true },
  "inbox.finish": { id },
  "agent.list": {},
  "agent.choices": { login: id },
  "agent.usage": { login: id },
  "agent.refresh_usage": { login: id, refresh: "now" },
  "agent.sign_in": { agent: "claude" },
  "agent.accept": { login: id, candidate: id, accept: true },
  "agent.sign_out": { login: id },
  "agent.model_lists": {},
  "agent.save_model_list": { name: "building", levels: [[{ agent: "claude", model: "opus" }]] },
  "agent.delete_model_list": { name: "building" },
  "agent.saved": {},
  "agent.save": { name: "reviewer", purpose: "Review code", definition: { cli: "claude" } },
  "agent.archive": { name: "reviewer" },
  "agent.delete": { name: "reviewer" },
  "agent.update_pipelines": { name: "reviewer", version: 2, pipelines: [{ id, basedOn: 1 }] },
  "skill.list": {},
  "skill.get": { id },
  "skill.save": { files: [] },
  "skill.switch": { id, on: false },
  "skill.delete": { id },
  "trigger.text_review": { id: `github:trigger:${"0".repeat(64)}` },
  "trigger.decide_text": { id: `github:trigger:${"0".repeat(64)}` },
  "trigger.list": {},
  "trigger.save": { pipeline: id, kind: "http", on: true, settings: {} },
  "trigger.check": { id },
  "trigger.ack_gap": { id, from: 0, to: 1 },
  "trigger.delete": { id },
  "trigger.switch": { id, on: true },
  "connection.list": {},
  "connection.save": { kind: "secret", name: "n", settings: {} },
  "connection.test": { id: "c" },
  "connection.switch": { id: "c", on: false },
  "connection.delete": { id: "c" },
  "secret.save": { name: "n", value: "v" },
  "secret.list": {},
  "secret.switch": { id, on: false },
  "secret.delete": { id },
  "tool.list": {},
  "tool.names": {},
  "tool.definitions": {},
  "tool.prepare": { id: "probe", image: "probe:1", commands: ["probe"], hosts: [] },
  "tool.install": { tool: "probe", ticket: id },
  "tool.enable": { tool: "probe", enabled: false },
  "tool.remove": { tool: "probe" },
  "tool.save": { name: "work", projects: [], defaults: [] },
  "tool.sign_in": { login: id, method: "device" },
  "tool.accept": { login: id, candidate: id, accept: true },
  "tool.test": { login: id },
  "tool.switch_off": { login: id },
  "tool.delete": { login: id },
  "knowledge.search": {},
  "knowledge.learning": { project: id },
  "knowledge.learning_save": {
    project: id,
    settings: { on: true, choice: { kind: "default" }, time: "09:00", zone: "UTC" },
  },
  "knowledge.learning_start": { project: id },
  "knowledge.learning_log": { project: id, execution: id },
  "knowledge.get": { id },
  "knowledge.export": { project: null },
  "knowledge.save": {
    project: null,
    entry: { title: "t", appliesWhen: "When it applies.", body: "b" },
  },
  "knowledge.decide": { items: [{ id, version: 1 }], decision: "approve" },
  "knowledge.link": { from: id, to: id, how: "supports" },
  "knowledge.ideas": { project: null },
  "knowledge.idea_start": { id, pipeline: id, version: 1, inputs: {} },
  "knowledge.idea_link": { id, run: id, change: "" },
  "knowledge.idea_done": { id, done: true },
  "knowledge.idea_answer": { id, verdict: "yes", sentence: "It helped." },
  "knowledge.idea_compare": { id, pipeline: id, days: 7 },
  "chat.secret_give": {
    conversation: id,
    name: "TOKEN",
    note: "",
    value: "fixture",
    destination: { mode: "once" },
  },
  "chat.secret_answer": { id, decision: "no" },
  "chat.secret_inbox": {},
  "secret.request": {
    purpose: "Access a third-party service",
    fields: [{ name: "TOKEN", label: "Token", secret: true, optional: false }],
    destination: { mode: "save", name: "TOKEN", project: id },
  },
  "secret.request_status": { id },
  "chat.settings": {},
  "chat.configure": { agent: "claude", model: "model" },
  "chat.choose": { id, choice: { agent: "claude", model: "model" } },
  "chat.preference": { choice: { agent: "claude", model: "model" }, favorite: true },
  "chat.rename": { id, title: "t" },
  "chat.upload": { to: id, name: "a.txt", size: 1 },
  "chat.drop_file": { id },
  "chat.get": { id },
  "chat.activity": { id, message: id, activity: "a" },
  "chat.pending": { id, message: id, action: "send" },
  "chat.delete": { id },
  "chat.list": {},
  "chat.open": { id },
  "chat.send": { to: id, text: "t" },
  "chat.stop_turn": { id },
  "chat.decide_proposal": { id, approve: true, basis: "1" },
  "chat.without_asking": { id, on: true },
  "chat.answer_owner": { id, answers: [["Yes"]] },
  "notification.webhook_list": { project: id },
  "notification.webhook_save": {
    project: id,
    name: "Run alerts",
    address: "https://example.com",
    ownNetwork: false,
    sign: false,
    waits: false,
    pipelines: "all",
    endings: ["failed"],
  },
  "notification.webhook_switch": { project: id, id, on: false },
  "notification.webhook_delete": { project: id, id },
  "notification.webhook_test": { project: id, id },
  "notification.telegram_status": {},
  "notification.telegram_save": { projects: "all", notices: ["failed"] },
  "notification.telegram_switch": { on: false },
  "notification.telegram_remove": {},
  "notification.telegram_unlink": {},
  "notification.telegram_test": {},
  "notification.status": { device: id },
  "notification.prepare": {},
  "notification.enable": {
    device: id,
    endpoint: "https://fcm.googleapis.com/push",
    p256dh: "A".repeat(87),
    auth: "A".repeat(22),
  },
  "notification.disable": { device: id },
  "notification.test": { device: id },
  "notification.desktop_status": { id },
  "notification.desktop_switch": { id, on: false },
  "notification.desktop_read": {},
  "person.set_up": { code: "c", name: "n", password: "a long password" },
  "person.me": {},
  "person.sign_in": { password: "p" },
  "person.sign_out": {},
  "person.pair": { with: "slack" },
  "person.keys": {},
  "person.make_key": { name: "n", may: "read", projects: "all" },
  "person.revoke_key": { id: "k" },
  "system.status": {},
  "system.about": {},
  "system.pause": { on: true },
  "system.stop_everything": {},
  "system.space_to_free": { id },
  "system.free_up_space": { id, basis: "1" },
  "system.settings": {},
  "system.save_settings": {},
  "system.backups": {},
  "system.backup_settings": {
    frequency: "daily",
    hour: 4,
    timeZone: "UTC",
    limitBytes: 2000000000,
  },
  "system.backup_now": {},
  "system.backup": {},
  "system.standby": {},
  "system.go_live": { confirmOriginalOff: true },
  "system.recovery_make": { password: "password" },
  "system.recovery_confirm": { password: "password", key: "key" },
  "system.audit": {},
};

async function start() {
  const clock = fakeClock();
  const store = fakeStore();
  const ports = { store, clock } as Partial<Ports> as Ports;
  const services = makeServices(ports);
  const code = services.people.setUpCode() ?? "";
  const opened = await services.people.open(
    { code, name: "Owner", password: "a long password" },
    "local",
    "1.1.1.1",
  );
  if (!opened.ok) throw new Error("no owner");
  const owner = store.read((tx) => tx.table("users").find()[0]?.id) as UserId;
  const visitor = (user: UserId): Visitor => ({
    caller: { actor: { user }, entry: "app" },
    listener: "local",
    address: "1.1.1.1",
    session: opened.value.cookie,
  });
  let saved = 0;
  const lock: { reason?: string } = {};
  services.system = { ...services.system, locked: () => lock.reason };
  services.projects = {
    ...services.projects,
    "project.list": async () => ok([]),
    "project.save": async (_: Caller, { name }) => {
      await Promise.resolve();
      return ok({ id, name: `${name} ${++saved}`, paused: false, running: 0, asks: 0 });
    },
  };
  const audit = () => store.read((tx) => tx.table("audit").find().reverse());
  return {
    lock,
    clock,
    store,
    ports,
    services,
    door: services.door,
    owner,
    visitor,
    cookie: opened.value.cookie,
    audit,
    saved: () => saved,
  };
}

const request = (n: number) => `01890000-0000-7000-8000-0000000000${10 + n}` as RequestId;

const code = (
  result: ReturnType<typeof Ok<unknown>> | { ok: boolean; problems?: { code: string }[] },
) => ("problems" in result ? result.problems?.[0]?.code : "ok");

test("every action is refused for a made-up second user", async () => {
  const { door, visitor, store, clock } = await start();
  const second = clock.newId() as UserId;
  store.change((tx) =>
    tx.table("users").add({ id: second, name: "Second", secret: "", createdAt: clock.now() }),
  );
  for (const action of Object.keys(good) as Action[])
    expect([
      action,
      code(await door.handle(visitor(second), action, good[action], request(1))),
    ]).toEqual([action, "not_allowed"]);
});

test("without sign-in only the open actions get through", async () => {
  const { door } = await start();
  const stranger: Visitor = { listener: "local", address: "3.3.3.3" };
  const open = [];
  for (const action of Object.keys(good) as Action[])
    if (
      action !== "system.status" &&
      code(await door.handle(stranger, action, good[action], request(1))) !== "signed_out"
    )
      open.push(action);
  expect(open).toEqual(["person.set_up", "person.sign_in"]);
});

test("a locked app can be looked at, but nothing changes", async () => {
  const { door, visitor, owner, lock, saved } = await start();
  lock.reason = "a database is missing";
  expect(code(await door.handle(visitor(owner), "project.save", { name: "p" }, request(1)))).toBe(
    "locked",
  );
  expect(saved()).toBe(0);
  expect(code(await door.handle(visitor(owner), "project.list", {}))).toBe("ok");
  expect(code(await door.handle(visitor(owner), "person.sign_out", {}, request(2)))).toBe("ok");
});

test("bad input, a write without a request id and a part that isn't there are refused in words", async () => {
  const { door, visitor, owner } = await start();
  expect(await door.handle(visitor(owner), "project.save", { name: "" }, request(1))).toMatchObject(
    { ok: false, problems: [{ code: "invalid", at: { field: "name" } }] },
  );
  expect(code(await door.handle(visitor(owner), "project.save", { name: "p" }))).toBe("invalid");
  expect(code(await door.handle(visitor(owner), "inbox.list", {}))).toBe("ok");
});

test("a repeated request id gets the first answer, also while the first still runs, for a day", async () => {
  const { door, visitor, owner, saved, clock } = await start();
  const save = (name: string) => door.handle(visitor(owner), "project.save", { name }, request(1));
  const [a, b] = await Promise.all([save("a"), save("a")]);
  expect(b).toEqual(a);
  expect(await save("changed")).toEqual(a);
  expect(saved()).toBe(1);
  expect(code(await door.handle(visitor(owner), "project.delete", { id }, request(1)))).toBe(
    "invalid",
  );
  clock.pass(24 * 60 * 60_000);
  await save("a");
  expect(saved()).toBe(2);
});

test("writes and refusals are in the audit log, without values", async () => {
  const { door, visitor, owner, audit } = await start();
  const before = audit().length;
  await door.handle(visitor(owner), "project.list", {});
  await door
    .handle(visitor(owner), "secret.save", { name: "n", value: "very-secret" }, request(1))
    .catch(() => {});
  await door.handle(visitor(owner), "project.save", { id, name: "p" }, request(2));
  await door.handle(visitor("someone" as UserId), "project.list", {});
  expect(audit().slice(before)).toMatchObject([
    { action: "secret.save", allowed: true, about: "" },
    { action: "project.save", allowed: true, about: id },
    { action: "project.list", allowed: false },
  ]);
  expect(JSON.stringify(audit())).not.toContain("very-secret");
});

test("person.me carries the CSRF value of the session, and sign-out ends it", async () => {
  const { door, visitor, owner, services, cookie, store } = await start();
  const csrf = store.read((tx) => tx.table("sessions").find()[0]?.csrf) ?? "";
  expect(await door.handle(visitor(owner), "person.me", {})).toMatchObject({
    ok: true,
    value: { id: owner, csrf },
  });
  expect(code(await door.handle(visitor(owner), "person.sign_out", {}, request(1)))).toBe("ok");
  expect(services.people.callerOf({ cookie, write: false }, "local").ok).toBe(false);
});

test("two sessions that sign out with the same request id both end", async () => {
  const { door, visitor, owner, services, cookie } = await start();
  const second = await services.people.open({ password: "a long password" }, "local", "1.1.1.2");
  if (!second.ok) throw new Error("no second session");
  await door.handle(visitor(owner), "person.sign_out", {}, request(1));
  await door.handle(
    { ...visitor(owner), session: second.value.cookie },
    "person.sign_out",
    {},
    request(1),
  );
  for (const each of [cookie, second.value.cookie])
    expect(services.people.callerOf({ cookie: each, write: false }, "local").ok).toBe(false);
});

test("only ids of things get into the audit log", async () => {
  const { door, visitor, owner, audit } = await start();
  await door.handle(
    visitor(owner),
    "connection.test",
    { id: "my password by mistake" },
    request(1),
  );
  expect(audit().at(-1)).toMatchObject({ action: "connection.test", about: "" });
});

test("a write that was cut off by a crash isn't done twice", async () => {
  const { door, visitor, owner, store, clock, saved } = await start();
  store.change((tx) =>
    tx
      .table("requests")
      .add({ id: `${owner}:${request(1)}`, action: "project.save", answer: null, at: clock.now() }),
  );
  const again = await door.handle(visitor(owner), "project.save", { name: "p" }, request(1));
  expect(code(again)).toBe("changed_meanwhile");
  expect(saved()).toBe(0);
});

test("a write that failed with nothing kept may come again", async () => {
  const { door, visitor, owner, services, saved } = await start();
  const works = services.projects["project.save"];
  services.projects["project.save"] = async () => {
    throw new Error("disk");
  };
  expect(door.handle(visitor(owner), "project.save", { name: "p" }, request(1))).rejects.toThrow(
    "disk",
  );
  await Bun.sleep(1);
  services.projects["project.save"] = works;
  expect(code(await door.handle(visitor(owner), "project.save", { name: "p" }, request(1)))).toBe(
    "ok",
  );
  expect(saved()).toBe(1);
});

test("only the owner in an app session can write skills and the changes are audited", async () => {
  const { door, visitor, owner, audit } = await start();
  const app = visitor(owner);
  const files = [
    { path: "SKILL.md", text: "---\nname: review\ndescription: Review a patch\n---\n" },
  ];
  const save = { files };
  const { session: _, ...withoutSession } = app;
  const caller = { actor: { user: owner } };
  const cli = {
    ...app,
    caller: {
      ...caller,
      entry: "cli",
      key: { id, name: "CLI", may: "read_and_run", projects: "all" },
    },
  } satisfies Visitor;
  for (const attempted of [
    withoutSession,
    cli,
    { ...app, caller: { ...caller, entry: "telegram" as const } },
    {
      ...app,
      caller: {
        actor: { service: "main_agent" as const, id: "chat", setUpBy: owner },
        entry: "main_agent" as const,
      },
    },
  ]) {
    expect(code(await door.handle(attempted, "skill.save", save, request(1)))).toBe("not_allowed");
  }
  const added = await door.handle(app, "skill.save", save, request(1));
  if (!added.ok) throw new Error("The skill was not added");
  const target = { id: added.value.id };
  expect(code(await door.handle(cli, "skill.switch", { ...target, on: false }, request(2)))).toBe(
    "not_allowed",
  );
  expect(code(await door.handle(cli, "skill.delete", target, request(2)))).toBe("not_allowed");
  expect(code(await door.handle(app, "skill.switch", { ...target, on: false }, request(2)))).toBe(
    "ok",
  );
  expect(await door.handle(app, "skill.get", target)).toMatchObject({
    ok: true,
    value: { name: "review", description: "Review a patch", on: false, files },
  });
  expect(code(await door.handle(app, "skill.delete", target, request(3)))).toBe("ok");
  expect(await door.handle(app, "skill.list", {})).toEqual({ ok: true, value: [] });
  expect(
    audit()
      .filter(({ action, allowed }) => allowed && action.startsWith("skill."))
      .map(({ action, about }) => [action, about]),
  ).toEqual([
    ["skill.save", target.id],
    ["skill.switch", target.id],
    ["skill.delete", target.id],
  ]);
});

test("memory writes require the signed-in owner, including decisions made with a CLI key", async () => {
  const { door, visitor, owner, audit } = await start();
  const app = visitor(owner);
  const { session: _, ...withoutSession } = app;
  const cli = {
    ...app,
    caller: {
      actor: { user: owner },
      entry: "cli",
      key: { id, name: "CLI", may: "read_and_run", projects: "all" },
    },
  } satisfies Visitor;
  const save = {
    project: null,
    entry: {
      title: "Cache",
      appliesWhen: "When running the tests.",
      body: "Start the local cache.",
    },
  };
  expect(code(await door.handle(withoutSession, "knowledge.save", save, request(1)))).toBe(
    "not_allowed",
  );
  expect(code(await door.handle(cli, "knowledge.save", save, request(1)))).toBe("not_allowed");
  const result = await door.handle(app, "knowledge.save", save, request(1));
  if (!result.ok) throw new Error("The memory was not added");
  const items = [{ id: result.value.id, version: result.value.version }];
  expect(
    code(await door.handle(cli, "knowledge.decide", { items, decision: "retire" }, request(2))),
  ).toBe("not_allowed");
  const agent = {
    ...app,
    caller: { actor: { service: "main_agent", id: "chat", setUpBy: owner }, entry: "main_agent" },
  } satisfies Visitor;
  expect(
    code(await door.handle(agent, "knowledge.decide", { items, decision: "retire" }, request(2))),
  ).toBe("not_allowed");
  expect(code(await door.handle(agent, "knowledge.export", { project: null }))).toBe("ok");
  expect(code(await door.handle(withoutSession, "knowledge.export", { project: null }))).toBe(
    "not_allowed",
  );
  expect(
    code(await door.handle(app, "knowledge.decide", { items, decision: "retire" }, request(2))),
  ).toBe("ok");
  expect(
    audit()
      .filter(({ about, allowed }) => allowed && about === result.value.id)
      .map(({ action }) => action),
  ).toEqual(["knowledge.save", "knowledge.decide"]);
});

test("subscription usage is available to the owner and the main agent", async () => {
  const { door, visitor, owner, store } = await start();
  store.change((tx) =>
    tx.table("logins").add({
      id,
      agent: "claude",
      folder: "login",
      usage: { windows: [{ name: "Week", used: 45, counts: "all" }], at: 1 },
    }),
  );
  const app = visitor(owner);
  expect(await door.handle(app, "agent.usage", { login: id })).toMatchObject({
    value: { windows: [{ name: "Week", used: 45 }] },
  });
  for (const caller of [
    {
      actor: { user: owner },
      entry: "cli",
      key: { id, name: "CLI", may: "read_and_run", projects: "all" },
    },
    { actor: { service: "main_agent", id: "chat", setUpBy: owner }, entry: "main_agent" },
    { actor: { service: "app", id: "step", setUpBy: owner }, entry: "service" },
  ] satisfies Caller[]) {
    expect(code(await door.handle({ ...app, caller }, "agent.usage", { login: id }))).toBe(
      caller.entry === "main_agent" ? "ok" : "not_allowed",
    );
    expect(
      code(
        await door.handle({ ...app, caller }, "agent.refresh_usage", { login: id, refresh: "now" }),
      ),
    ).toBe("not_allowed");
  }
});

test("backup actions require a signed-in owner and take no filenames", async () => {
  const w = await start();
  const visitor = w.visitor(w.owner);
  const caller: Caller = {
    actor: { user: w.owner },
    entry: "cli",
    key: { id: "key", name: "Program", projects: "all", may: "read" },
  };
  for (const action of ["system.backups", "system.backup_settings", "system.backup_now"] as const) {
    expect(
      accessRules.can(
        { actor: { service: "main_agent", id: "agent", setUpBy: w.owner }, entry: "main_agent" },
        action,
        { owner: w.owner },
      ),
    ).toBe(action === "system.backups" ? "yes" : "needs_button");
    expect(
      code(await w.door.handle({ ...visitor, caller }, action, good[action], request(1))),
    ).toBe("not_allowed");
    expect(
      code(
        await w.door.handle(
          {
            listener: "local",
            address: "1.1.1.1",
            caller: { actor: { service: "app", id: "agent" }, entry: "app" },
          },
          action,
          good[action],
          request(1),
        ),
      ),
    ).toBe("not_allowed");
    expect(
      code(
        await w.door.handle(visitor, action, { ...good[action], path: "../app.db" }, request(1)),
      ),
    ).toBe("invalid");
  }
  expect(code(await w.door.handle(visitor, "system.backups", {}))).toBe("ok");
  expect(
    code(
      await w.door.handle(
        visitor,
        "system.backup_settings",
        good["system.backup_settings"],
        request(2),
      ),
    ),
  ).toBe("ok");
  expect(w.audit().some((row) => row.action === "system.backup_settings" && row.allowed)).toBe(
    true,
  );
});

test("every completed Back up now request is audited once, including early refusals", async () => {
  const w = await start();
  const visitor = w.visitor(w.owner);
  for (const id of [1, 1, 2]) {
    expect(await w.door.handle(visitor, "system.backup_now", {}, request(id))).toMatchObject({
      ok: false,
      problems: [{ text: "The backup folder is not configured." }],
    });
  }
  expect(w.audit().filter((row) => row.action === "system.backup_now")).toMatchObject([
    { allowed: false, about: "The backup folder is not configured." },
    { allowed: false, about: "The backup folder is not configured." },
  ]);
});

test("a scoped API key can see tool names and the main agent can read definitions", async () => {
  const { door, visitor, owner, store } = await start();
  store.change((tx) =>
    tx.table("tool_definitions").add({
      id: "probe",
      image: "example.org/probe:1",
      digest: `example.org/probe@sha256:${"a".repeat(64)}`,
      commands: ["probe"],
      hosts: [],
      enabled: true,
    }),
  );
  const app = visitor(owner);
  expect(await door.handle(app, "tool.definitions", {})).toMatchObject({
    ok: true,
    value: [{ id: "probe", commands: ["probe"] }],
  });
  for (const caller of [
    { actor: { user: owner }, entry: "cli", key: { id, name: "CLI", may: "read", projects: [] } },
    { actor: { service: "main_agent", id: "chat", setUpBy: owner }, entry: "main_agent" },
  ] satisfies Caller[]) {
    const program = { ...app, caller };
    expect(await door.handle(program, "tool.names", {})).toEqual({
      ok: true,
      value: ["gh", "glab", "probe"],
    });
    for (const action of [
      "tool.definitions",
      "tool.list",
      "tool.prepare",
      "tool.install",
      "tool.enable",
      "tool.remove",
      "tool.sign_in",
    ] as const) {
      expect(code(await door.handle(program, action, good[action], request(1)))).toBe(
        caller.entry === "main_agent" && (action === "tool.definitions" || action === "tool.list")
          ? "ok"
          : "not_allowed",
      );
    }
  }
});

test("every offered operation dispatches through the Door for a full key and checks scope", async () => {
  const { ports, services, visitor, owner, store, clock } = await start();
  const dispatched = new Set<Action>();
  const observed = <T extends object>(module: T): T =>
    new Proxy(module, {
      get(target, action, receiver) {
        const method = Reflect.get(target, action, receiver);
        if (typeof action !== "string" || !isOperation(action) || typeof method !== "function")
          return method;
        return async () => {
          dispatched.add(action);
          return refuse("unavailable", action);
        };
      },
    });
  const handlers = {
    ...services,
    projects: observed(services.projects),
    pipelines: observed(services.pipelines),
    starts: observed(services.starts),
    runs: observed(services.runs),
    inbox: observed(services.inbox),
    agents: observed(services.agents),
    chat: observed(services.chat),
    skills: observed(services.skills),
    knowledge: observed(services.knowledge),
    people: observed(services.people),
    system: observed(services.system),
    triggers: observed(services.triggers),
    connections: observed(services.connections),
    tools: observed(services.tools),
  };
  const door = makeDoor(
    ports,
    () => handlers,
    (...args) => observed(notificationHandlers(...args)),
  );
  const actor = { user: owner };
  store.change((tx) => {
    tx.table("projects").add({ id, name: "Project", createdBy: actor, createdAt: 0 });
    tx.table("pipelines").add({ id, project: id, name: "Pipeline", on: true, version: 1 });
    tx.table("triggers").add({
      id,
      project: id,
      pipeline: id,
      kind: "schedule",
      on: true,
      settings: { name: "Schedule" },
      by: actor,
    });
    tx.table("skills").add({
      id,
      name: "Skill",
      description: "Review changes",
      revision: id,
      on: true,
    });
    tx.table("tool_logins").add({
      id,
      tool: "gh",
      name: "Tool login",
      enabled: true,
      projects: [],
      defaults: [],
      revision: 1,
    });
    tx.table("conversations").add({ id, title: "Conversation", request: id, at: 0 });
    tx.table("chat_files").add({ id, conversation: id, name: "File", at: 0, size: 0 });
    tx.table("chat_secrets").add({
      id,
      program: "use_everything",
      requester: "Test",
      request: good["secret.request"],
      at: 0,
      state: "open",
    });
    tx.table("asks").add({
      id,
      project: id,
      kind: "question",
      title: "Question",
      text: "Answer?",
      mayAnswer: [owner],
      basis: id,
      state: "open",
    });
  });
  const key = (
    may: NonNullable<Caller["key"]>["may"],
    propose = false,
    projects: NonNullable<Caller["key"]>["projects"] = "all",
    confirm?: string,
  ): Visitor => ({
    ...visitor(owner),
    caller: { actor, entry: "cli", key: { id: may, name: may, may, projects, propose } },
    session: undefined,
    operation: { confirm },
  });
  const confirmations: Partial<Record<Action, string>> = {
    "project.delete": "Project",
    "pipeline.delete": "Pipeline",
    "pipeline.save_inputs": "n",
    "start.release": "held starts",
    "agent.delete_model_list": "building",
    "agent.delete": "reviewer",
    "skill.delete": "Skill",
    "trigger.delete": "Schedule",
    "tool.remove": "probe",
    "tool.delete": "Tool login",
    "chat.drop_file": "File",
    "chat.delete": "Conversation",
    "notification.telegram_unlink": "Telegram",
    "system.stop_everything": "everything",
    "system.free_up_space": "unused run files",
  };
  const scoped = new Set<Action>([
    "secret.request",
    "secret.request_status",
    "project.list",
    "project.setup",
    "project.setup_look",
    "project.setup_preview",
    "project.setup_save",
    "project.save",
    "project.delete",
    "project.footer.save",
    "project.footer.dismiss",
    "project.trusted_repos.get",
    "project.trusted_repos.set",
    "pipeline.list",
    "pipeline.get",
    "pipeline.check",
    "pipeline.catalog",
    "pipeline.propose",
    "pipeline.proposals",
    "pipeline.save",
    "pipeline.delete",
    "pipeline.save_inputs",
    "start.now",
    "start.waiting",
    "run.list",
    "inbox.list",
    "inbox.get",
    "inbox.answer",
    "inbox.finish",
    "agent.update_pipelines",
    "trigger.save",
    "trigger.check",
    "trigger.ack_gap",
    "trigger.delete",
    "trigger.switch",
    "knowledge.learning",
    "knowledge.learning_save",
    "knowledge.learning_start",
    "knowledge.learning_log",
    "notification.webhook_list",
    "notification.webhook_save",
    "notification.webhook_switch",
    "notification.webhook_test",
    "person.me",
  ]);
  for (const action of Object.keys(good).filter(isOperation)) {
    const item = operationCatalog[action];
    expect(item.kind === "read", action).toBe(READS.includes(action));
    const newRequest = () => clock.newId() as RequestId;
    const input =
      action === "notification.webhook_save"
        ? { ...good[action], address: undefined }
        : action === "trigger.save"
          ? { ...good[action], kind: "schedule", settings: { cron: "0 9 * * *", timeZone: "UTC" } }
          : action === "project.save"
            ? { id, name: "Project" }
            : action === "pipeline.proposals"
              ? { pipeline: id }
              : action === "inbox.list"
                ? { project: id }
                : good[action];
    dispatched.clear();
    for (const lesser of [
      key("read"),
      key("read", true),
      key("read_and_run"),
      key("read_and_run", true),
    ]) {
      expect(await door.handle(lesser, action, input, newRequest()), action).toMatchObject({
        ok: false,
        problems: [{ code: "not_allowed", text: expect.stringContaining("Use everything") }],
      });
    }
    expect([...dispatched], action).toEqual([]);
    const full = key("use_everything", false, "all", confirmations[action]);
    const answer = await door.handle(full, action, input, newRequest());
    if (item.owner) {
      expect(answer, action).toMatchObject({ ok: false, problems: [{ code: "not_allowed" }] });
      expect([...dispatched], action).toEqual([]);
    } else {
      expect(answer, action).toEqual(refuse("unavailable", action));
      expect([...dispatched], action).toEqual([action]);
      dispatched.clear();
      const selected = key("use_everything", false, [id], confirmations[action]);
      const selectedAnswer = await door.handle(selected, action, input, newRequest());
      if (scoped.has(action)) {
        expect(selectedAnswer, action).toEqual(refuse("unavailable", action));
        expect([...dispatched], action).toEqual([action]);
      } else {
        expect(selectedAnswer, action).toMatchObject({
          ok: false,
          problems: [{ code: "not_found" }],
        });
        expect([...dispatched], action).toEqual([]);
      }
    }
  }
});

test("Inbox changes require an app session and program handoffs point to the right list", async () => {
  const { door, visitor, owner } = await start();
  const app = visitor(owner);
  const noSession = { ...app, session: undefined };
  const cli = {
    ...noSession,
    caller: {
      actor: { user: owner },
      entry: "cli" as const,
      key: {
        id: "testing",
        name: "Program",
        projects: "all" as const,
        may: "use_everything" as const,
      },
    },
  };
  for (const [action, path] of [
    ["inbox.ignore", "/inbox"],
    ["inbox.move_back", "/inbox#ignored"],
  ] as const) {
    expect(code(await door.handle(noSession, action, good[action], request(1)))).toBe(
      "not_allowed",
    );
    expect(await door.handle(cli, action, good[action], request(2))).toMatchObject({
      ok: false,
      problems: [{ code: "not_allowed", url: path }],
    });
    expect(
      code(
        await door.handle(app, action, good[action], request(action === "inbox.ignore" ? 3 : 4)),
      ),
    ).toBe("ok");
  }
});

test("repeating a confirmed deletion still returns its first answer after the row is gone", async () => {
  const { door, owner, visitor, store, audit } = await start();
  const app = visitor(owner);
  const key: Visitor = {
    ...app,
    session: undefined,
    caller: {
      actor: { user: owner },
      entry: "cli",
      key: { id, name: "Cleanup", may: "use_everything", projects: "all" },
    },
    operation: { confirm: "review" },
  };
  store.change((tx) =>
    tx
      .table("skills")
      .add({ id, name: "review", description: "Review changes", revision: id, on: true }),
  );
  const first = await door.handle(key, "skill.delete", { id }, request(1));
  expect(first).toEqual(ok(null));
  expect(store.read((tx) => tx.table("skills").get(id))).toBeUndefined();
  expect(await door.handle(key, "skill.delete", { id }, request(1))).toEqual(first);
  expect(
    audit().filter(({ action, allowed }) => action === "skill.delete" && allowed),
  ).toHaveLength(1);
});

test("a desktop notification key is refused for every other operation through the Door", async () => {
  const { door, visitor, owner } = await start();
  const app = visitor(owner);
  const desktop: Visitor = {
    ...app,
    session: undefined,
    caller: {
      actor: { user: owner },
      entry: "cli",
      key: {
        id,
        name: "Runvo desktop notifications",
        may: "desktop_notifications",
        projects: "all",
      },
    },
  };
  for (const action of Object.keys(good) as Action[]) {
    if (action !== "notification.desktop_read")
      expect(code(await door.handle(desktop, action, good[action], request(1))), action).toBe(
        "not_allowed",
      );
  }
  expect(
    code(
      await door.handle(
        { ...app, session: undefined },
        "notification.desktop_switch",
        good["notification.desktop_switch"],
        request(2),
      ),
    ),
  ).toBe("not_allowed");
});
