import { expect, test } from "bun:test";
import { accessRules } from "./access";
import { canIgnoreAsk } from "./inbox";
import { type AskKind, type Entry, id, type KeyScope, runState } from "./types";

test("only an unclear entry from a finished run can be ignored", () => {
  const kinds = {
    approval: false,
    question: false,
    permission: false,
    work_limit: false,
    finish: false,
    knowledge: false,
    start: false,
    sign_in: false,
    quota_switch: false,
    model_pick: false,
    tool_busy: false,
    unclear: true,
  } satisfies Record<AskKind, boolean>;
  const finished = new Set(["failed", "succeeded", "stopped", "interrupted"]);
  for (const [kind, can] of Object.entries(kinds)) {
    for (const state of [...runState.options, undefined]) {
      expect([kind, state, canIgnoreAsk(kind as AskKind, state)]).toEqual([
        kind,
        state,
        can && state !== undefined && finished.has(state),
      ]);
    }
  }
});

test("only the owner in the app can change ignored entries, or confirm a main agent proposal", () => {
  const owner = id<"user">().parse("01900000-0000-7000-8000-000000000001");
  const stranger = id<"user">().parse("01900000-0000-7000-8000-000000000002");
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
  const keys: KeyScope["may"][] = ["read", "read_and_run", "use_everything"];
  for (const action of ["inbox.ignore", "inbox.move_back"] as const) {
    for (const entry of entries) {
      const actor =
        entry === "main_agent"
          ? ({ service: entry, id: "agent", setUpBy: owner } as const)
          : { user: owner };
      const expected =
        entry === "app" || entry === "public_app"
          ? "yes"
          : entry === "main_agent"
            ? "needs_button_in_app"
            : "no";
      expect(accessRules.can({ actor, entry }, action, { owner })).toBe(expected);
      expect(accessRules.can({ actor: { user: stranger }, entry }, action, { owner })).toBe("no");
      for (const may of keys)
        expect(
          accessRules.can(
            { actor, entry, key: { id: "key", name: "Test", may, projects: "all" } },
            action,
            { owner },
          ),
        ).toBe("no");
    }
  }
});
