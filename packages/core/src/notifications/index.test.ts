import { expect, test } from "bun:test";
import { id } from "../types";
import { notificationRules } from ".";

test("a push message says that a run couldn't check, not that it failed", () => {
  const run = id<"run">().parse("01890f3d-4f4a-7000-8000-000000000001");
  const body = (ending: "failed" | "couldnt_check") =>
    notificationRules.message([{ kind: "ending", run, ending, why: "No network" }], "tag")?.body;
  expect(body("couldnt_check")).toBe("Run couldn’t check\nNo network");
  expect(body("failed")).toBe("Run failed\nNo network");
});
