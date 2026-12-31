import { expect, test } from "bun:test";
import type { Action, Caller, Entry, UserId } from "../types";
import { accessRules } from ".";

const owner = "owner" as string as UserId;
const other = "other" as string as UserId;
const actions = Object.keys(accessRules.table) as Action[];
const entries: Entry[] = [
  "app",
  "public_app",
  "cli",
  "telegram",
  "slack",
  "email_link",
  "main_agent",
  "service",
];
const can = (caller: Caller, action: Action, fields?: string[]) =>
  accessRules.can(caller, action, { owner, ...(fields && { fields }) });
const me = (entry: Entry): Caller => ({ actor: { user: owner }, entry });
const agent: Caller = {
  actor: { service: "main_agent", id: "chat", setUpBy: owner },
  entry: "main_agent",
};
const trigger: Caller = {
  actor: { service: "trigger", id: "t", setUpBy: owner },
  entry: "service",
};

test("a second user, and their services, may do nothing from anywhere", () => {
  for (const action of actions)
    for (const entry of entries) {
      expect(can({ actor: { user: other }, entry }, action)).toBe("no");
      expect(can({ actor: { service: "trigger", id: "t", setUpBy: other }, entry }, action)).toBe(
        "no",
      );
      expect(
        can({ actor: { service: "main_agent", id: "c", setUpBy: other }, entry }, action, ["name"]),
      ).toBe("no");
    }
  expect(accessRules.can(me("app"), "run.get", {})).toBe("no");
});

test("the owner may use app actions and program requests require a key", () => {
  const onlyPrograms: Action[] = [
    "pipeline.propose",
    "secret.request",
    "secret.request_status",
    "notification.desktop_read",
  ];
  for (const action of actions)
    expect(can(me("app"), action)).toBe(onlyPrograms.includes(action) ? "no" : "yes");
});

test("a trigger can do nothing through the Door: it asks for its own pipeline only", () => {
  expect(actions.filter((action) => can(trigger, action) !== "no")).toEqual([]);
});

test("the main agent never approves, and needs a button to change anything", () => {
  for (const action of ["inbox.permit", "inbox.approve", "inbox.allow_more_work"] as const)
    expect(can(agent, action)).toBe("no");
  expect(can(agent, "run.press", ["continue_anyway"])).toBe("no");
  expect(can(agent, "run.press", ["stop_run"])).toBe("needs_button");
  expect(can(agent, "run.log")).toBe("yes");
  expect(can(agent, "secret.save")).toBe("no");
  expect(can(agent, "inbox.answer")).toBe("no");
  expect(can(agent, "pipeline.save", ["prompt", "timeout"])).toBe("needs_button");
  expect(can(agent, "pipeline.save", ["prompt", "env"])).toBe("needs_button_in_app");
  expect(can(agent, "pipeline.save", [])).toBe("needs_button_in_app");
});

test("a CLI key never approves, and an email link only answers", () => {
  for (const action of [
    "inbox.permit",
    "inbox.approve",
    "inbox.answer",
    "secret.save",
    "person.make_key",
    "person.revoke_key",
    "system.save_settings",
    "pipeline.save",
    "project.trusted_repos.set",
  ] as const) {
    expect(can(me("cli"), action)).toBe("no");
  }
  expect(can(me("cli"), "run.press", ["continue_anyway"])).toBe("no");
  expect(actions.filter((action) => can(me("email_link"), action) !== "no")).toEqual([
    "inbox.answer",
  ]);
});

test("a CLI key honours its read/run permission and chosen projects", () => {
  const p1 = "p1" as string as import("../types").ProjectId;
  const p2 = "p2" as string as import("../types").ProjectId;
  const readOnly: Caller = {
    actor: { user: owner },
    entry: "cli",
    key: { id: "k1", name: "One", may: "read", projects: [p1] },
  };
  const runner: Caller = {
    actor: { user: owner },
    entry: "cli",
    key: { id: "k2", name: "Two", may: "read_and_run", projects: [p1] },
  };

  // Without a known project, only what answers with the key's own projects. A new action is refused until somebody decides.
  expect(actions.filter((action) => accessRules.can(runner, action, { owner }) !== "no")).toEqual([
    "project.list",
    "pipeline.list",
    "pipeline.examples",
    "start.waiting",
    "run.list",
    "tool.names",
    "person.me",
    "system.status",
    "system.about",
  ]);

  expect(accessRules.can(readOnly, "start.now", { owner, project: p1 })).toBe("no");
  expect(accessRules.can(readOnly, "run.press", { owner, project: p1, fields: ["stop_run"] })).toBe(
    "no",
  );
  expect(accessRules.can(readOnly, "run.get", { owner, project: p1 })).toBe("yes");
  expect(accessRules.can(readOnly, "run.get", { owner, project: p2 })).toBe("no");

  expect(accessRules.can(runner, "start.now", { owner, project: p1 })).toBe("yes");
  expect(accessRules.can(runner, "start.now", { owner, project: p2 })).toBe("no");
  expect(accessRules.can(runner, "run.press", { owner, project: p1, fields: ["stop_run"] })).toBe(
    "yes",
  );
  expect(
    accessRules.can(runner, "run.press", { owner, project: p1, fields: ["continue_anyway"] }),
  ).toBe("no");
});

test("the public address has no setup and no pairing", () => {
  expect(can(me("public_app"), "person.set_up")).toBe("no");
  expect(can(me("public_app"), "person.pair")).toBe("no");
  expect(can(me("public_app"), "person.sign_in")).toBe("yes");
});

test("only the owner in the app may fix a failure, explain it or stop an explanation", () => {
  for (const button of ["explain_failure", "stop_explanation", "fix_failure"]) {
    for (const entry of entries)
      expect(can(me(entry), "run.press", [button])).toBe(
        entry === "app" || entry === "public_app" ? "yes" : "no",
      );
    expect(can(agent, "run.press", [button])).toBe("no");
    const key = {
      ...me("app"),
      key: { id: "key", name: "CLI", may: "read_and_run" as const, projects: "all" as const },
    };
    expect(can(key, "run.press", [button])).toBe("no");
  }
});

test("the versions are for the owner in the app and for a key that may read, never at the public address", () => {
  expect(entries.filter((entry) => can(me(entry), "system.about") !== "no")).toEqual([
    "app",
    "cli",
  ]);
  expect(can(agent, "system.about")).toBe("no");
});

test("the desktop notification key authorizes exactly one read", () => {
  const desk: Caller = {
    ...me("cli"),
    key: {
      id: "desktop",
      name: "Runvo desktop notifications",
      may: "desktop_notifications",
      projects: "all",
    },
  };
  expect(actions.filter((action) => can(desk, action) !== "no")).toEqual([
    "notification.desktop_read",
  ]);
  for (const may of ["read", "read_and_run", "use_everything"] as const) {
    expect(
      can(
        { ...me("cli"), key: { id: "program", name: "Program", may, projects: "all" } },
        "notification.desktop_read",
      ),
    ).toBe("no");
  }
});
