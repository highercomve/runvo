import { expect, test } from "bun:test";
import type { Operations } from "@runvo/api";
import { ok, refuse } from "@runvo/core";
import { fakeClient, sampleId } from "@runvo/fakes";
import { openWaitingStarts } from "./starts";

test("a failed Stop is no longer shown once the start has ended in another way", async () => {
  const start = {
    id: "page:one",
    name: "Build",
    project: sampleId<"project">(1),
    pipeline: sampleId<"pipeline">(2),
    at: 1,
    since: 1,
    startedBy: "Owner",
    reason: "Checking the code.",
  };
  const answer: Operations["start.waiting"]["out"] = { items: [start] };
  const client = fakeClient({
    "start.waiting": () => ok({ ...answer }),
    "start.stop": () => refuse("unavailable", "Check the connection."),
  });
  const screen = openWaitingStarts(client, {}, { now: () => 1, later: () => () => {} });
  await Bun.sleep(1);
  await screen.stop(start.id);
  expect(screen.now().problems[0]?.text).toBe("Check the connection.");
  answer.items = [];
  client.tell({ number: 1, is: "changed", what: "triggers" });
  await Bun.sleep(1);
  expect(screen.now()).toMatchObject({ items: [], problems: [] });
});
