import { expect, test } from "bun:test";
import type { LiveEvent, RunView } from "@runvo/api";
import { type Caller, type ExecutionId, ok, type RunId, type UserId } from "@runvo/core";
import { fakeClock, fakeLogs, fakeStore } from "@runvo/fakes";
import type { Ports, Row, SavedEvent } from "@runvo/ports";
import { makeServices } from "..";
import type { Runs } from "../interfaces";

const who: Caller = { actor: { user: "u" as UserId }, entry: "app" };
const run = "run" as RunId;
const execution = "execution" as ExecutionId;

function start() {
  const store = fakeStore();
  const logs = fakeLogs();
  const services = makeServices({ store, logs, clock: fakeClock() } as Partial<Ports> as Ports);
  services.runs = {
    "run.get": async () => ok({ id: run, steps: [] } as unknown as RunView),
  } as Partial<Runs> as Runs;
  const add = (is: string, about: SavedEvent["about"], data: unknown = {}) =>
    store.change((tx) => void tx.events.add({ at: 0, about, is, data }));
  return { store, logs, services, add };
}

async function take(lines: AsyncIterator<LiveEvent>, count: number) {
  const found: LiveEvent[] = [];
  for (let i = 0; i < count; i++) {
    const next = await lines.next();
    if (!next.done) found.push(next.value);
  }
  return found;
}

test("a page hears what is new, and one that was away what it missed", async () => {
  const { services, logs, add } = start();
  add("changed", {}, { what: "projects" });
  const live = services.live.follow(who, ["overview", { log: execution }])[Symbol.asyncIterator]();
  const heard = take(live, 2);
  add("run_changed", { run });
  await logs.create(execution);
  await logs.append(execution, [{ at: 0, stream: "out", text: "hi", position: 0 }]);
  add("log", { run, execution }, { from: 0, to: 1 });
  expect(await heard).toEqual([
    { number: 2, is: "run", run: { id: run, steps: [] } as unknown as RunView },
    { number: 3, is: "log", execution, lines: [{ at: 0, stream: "out", text: "hi", position: 0 }] },
  ]);

  const again = services.live.follow(who, ["overview"], 0)[Symbol.asyncIterator]();
  expect((await take(again, 2)).map((e) => [e.number, e.is])).toEqual([
    [1, "changed"],
    [2, "run"],
  ]);
});

test("the log of a run from outside reaches the app and nobody else", async () => {
  const { store, services, logs, add } = start();
  store.change((tx) => {
    tx.table("runs").add({ id: run, trust: "untrusted" } as unknown as Row<"runs">);
    tx.table("executions").add({ id: execution, run } as unknown as Row<"executions">);
  });
  await logs.create(execution);
  await logs.append(execution, [{ at: 0, stream: "out", text: "from a stranger", position: 0 }]);
  const callers: [Caller, LiveEvent["is"][]][] = [
    [who, ["log", "changed"]],
    [{ ...who, entry: "telegram" }, ["changed"]],
    [
      {
        ...who,
        entry: "cli",
        key: { id: "key", name: "Agent", may: "read_and_run", projects: "all" },
      },
      ["changed"],
    ],
  ];
  add("changed", {}, { what: "projects" });
  add("log", { run, execution }, { from: 0, to: 1 });
  add("changed", {}, { what: "projects" });
  for (const [caller, expected] of callers) {
    const lines = services.live.follow(caller, [{ log: execution }], 1)[Symbol.asyncIterator]();
    expect((await take(lines, expected.length)).map(({ is }) => is)).toEqual(expected);
  }
});

test("a number the server doesn't have, or one far behind, starts over", async () => {
  const { services, add } = start();
  expect(await take(services.live.follow(who, [], 7)[Symbol.asyncIterator](), 1)).toEqual([
    { number: 0, is: "start_over" },
  ]);
  for (let i = 0; i < 1001; i++) add("changed", {}, { what: "system" });
  expect(await take(services.live.follow(who, [], 0)[Symbol.asyncIterator](), 1)).toEqual([
    { number: 1001, is: "start_over" },
  ]);
});

test("leaving ends a line that is waiting", async () => {
  const { services } = start();
  const lines = services.live.follow(who, [])[Symbol.asyncIterator]();
  const waiting = lines.next();
  await lines.return?.();
  expect(await waiting).toEqual({ done: true, value: undefined });
});
