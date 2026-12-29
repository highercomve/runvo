import { expect, test } from "bun:test";
import type { Row } from "@runvo/ports";
import { isTrustedRepo } from "./github-repository";

test("an approval saved by address still lets the owner start, but never an event", () => {
  const url = "https://github.com/acme/app";
  const own: Row<"start_requests"> = {
    id: "start",
    startKey: "start",
    pipeline: "01a2bf5d-0000-7000-8000-000000000001" as Row<"start_requests">["pipeline"],
    version: 1,
    inputs: {},
    at: 0,
    by: { service: "app", id: "test" },
    origin: { starter: "owner", code: { none: true }, text: [] },
    state: "checking",
  };
  const event = { ...own, githubEvent: "Pull request opened", githubRepositoryId: 7 };
  const pinned = { url, origin: "https://github.com", id: 7 };
  expect(isTrustedRepo([url], url, own)).toBe(true);
  expect(isTrustedRepo([url], url, event)).toBe(false);
  expect(isTrustedRepo([pinned], url, event)).toBe(true);
  expect(isTrustedRepo([{ ...pinned, id: 8 }], url, event)).toBe(false);
  expect(isTrustedRepo([], url, own)).toBe(false);
});
