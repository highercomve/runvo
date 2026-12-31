import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeClient } from "@runvo/client";
import { bunPlatform } from "@runvo/client/bun";
import { type Followed, followRun } from "./follow";
import { execution, KEY, RUN, testServer } from "./server.test";

const folder = mkdtempSync(join(tmpdir(), "runvo-follow-"));
afterAll(() => rmSync(folder, { recursive: true }));
const keepIn = join(folder, "credentials.json");
writeFileSync(keepIn, JSON.stringify({ key: KEY }));

let server = testServer();
let quit = new AbortController();
afterEach(() => {
  quit.abort();
  server.stop();
  server = testServer();
  quit = new AbortController();
});

/** What a watcher is told, in short words. `until` ends it early. */
async function watch(
  during: (told: string[]) => unknown = () => {},
  until = (_told: string[]) => false,
) {
  const told: string[] = [];
  const words = (event: Followed): string[] => {
    if (event.is === "lines") return event.lines.map((line) => line.text);
    if (event.is === "step") return [`${event.step} ${event.state}`];
    if (event.is === "gap") return [`gap: ${event.why}`];
    if (event.is === "failed") return [`failed: ${event.problems[0]?.text}`];
    return [event.is === "over" ? `run ${event.state}` : event.is];
  };
  const work = (async () => {
    for await (const event of followRun(
      makeClient(server.url, bunPlatform({ server: server.url, keepIn })),
      RUN,
      quit.signal,
      20,
    )) {
      told.push(...words(event));
      if (until(told)) return;
    }
  })();
  void during(told);
  const hung = await Promise.race([work.then(() => false), Bun.sleep(4000).then(() => true)]);
  if (hung) told.push("HANGS");
  return told;
}

const has = async (told: string[], text: string) => {
  while (!told.includes(text)) await Bun.sleep(5);
};

const connected = async () => {
  while (!server.open()) await Bun.sleep(5);
};

const numbers = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `line ${from + i}`);

test("a finished run: every page of its log, and the step ends after its last line", async () => {
  server.step("one", "succeeded", 1);
  server.say(1, ...numbers(0, 10));
  server.end("succeeded");
  expect(await watch()).toEqual([...numbers(0, 10), "one succeeded", "run succeeded"]);
});

test("a run that ends before the live line is open is still seen to end", async () => {
  server.step("one", "running", 1);
  server.onConnect(() => {
    server.say(1, "last words");
    server.step("one", "succeeded");
    server.end("succeeded");
  });
  expect(await watch()).toEqual(["one running", "last words", "one succeeded", "run succeeded"]);
});

test("a step that begins and ends while the line changes for it loses nothing", async () => {
  server.step("one", "running", 1);
  server.onConnect((time) => {
    if (time !== 2) return;
    server.say(2, ...numbers(0, 5));
    server.step("two", "failed");
    server.end("failed");
  });
  const told = await watch(async () => {
    await connected();
    server.step("one", "succeeded");
    server.step("two", "running", 2);
  });
  expect(told).toEqual([
    "one running",
    "two running",
    "one succeeded",
    ...numbers(0, 5),
    "two failed",
    "run failed",
  ]);
});

test("lines come once and in order through breaks, bursts and the end of the run", async () => {
  server.step("one", "running", 1);
  const told = await watch(async (told) => {
    for (let round = 0; round < 3; round++) {
      await connected();
      for (let i = 0; i < 20; i++) server.say(1, `line ${round * 21 + i}`);
      if (round === 1) await has(told, "line 30");
      server.cut();
      server.say(1, `line ${round * 21 + 20}`);
    }
    server.step("one", "succeeded");
    server.end("succeeded");
  });
  expect(told).toEqual(["one running", ...numbers(0, 63), "one succeeded", "run succeeded"]);
});

test("a gap is told once, where it is", async () => {
  server.step("one", "succeeded", 1);
  server.say(1, ...numbers(0, 8));
  server.log(1).texts.delete(3);
  server.log(1).texts.delete(4);
  server.step("two", "succeeded", 2);
  server.log(2).missing = "Some lines may be missing.";
  server.say(2, "cut");
  server.end("succeeded");
  const told = await watch();
  expect(told.filter((text) => text.startsWith("line") || text.startsWith("gap: Lines"))).toEqual([
    ...numbers(0, 3),
    "gap: Lines 4 to 5 are missing.",
    ...numbers(5, 8),
  ]);
  expect(told.filter((text) => text === "gap: Some lines may be missing.")).toHaveLength(1);
});

test("a log that can't be read, or isn't complete at the end, is a gap and no silence", async () => {
  server.step("one", "succeeded", 1);
  server.log(1).broken = true;
  server.step("two", "succeeded", 2);
  server.say(2, "so far");
  server.end("succeeded");
  server.log(2).over = false;
  const told = await watch();
  expect(told).toContain("gap: Something went wrong. Try again.");
  expect(told).toContain("gap: The end of this log isn't there yet.");
  expect(told.at(-1)).toBe("run succeeded");
});

test("a key that is revoked meanwhile ends it with a reason", async () => {
  server.step("one", "running", 1);
  const told = await watch(async () => {
    await connected();
    server.revoke();
  });
  expect(told).toEqual(["one running", "failed: This key doesn't work."]);
});

test("with more logs than the line has room for, the newest are followed", async () => {
  const all = Array.from({ length: 25 }, (_, i) => i + 1);
  server.step("many", "running", ...all);
  const told = await watch(
    async (told) => {
      await connected();
      await Bun.sleep(100);
      server.say(25, "newest");
      await has(told, "newest");
    },
    (told) => told.includes("newest"),
  );
  expect(told).not.toContain("HANGS");
  expect(server.seen.topics[0]).toContain(execution(25));
  expect(JSON.parse(server.seen.topics[0] ?? "")).toHaveLength(20);
});

test("a run that waits for a decision says so once", async () => {
  server.step("ask", "waiting_input", 1);
  server.end("waiting");
  const told = await watch(async () => {
    await connected();
    server.say(1, "still here");
    server.end("stopped");
  });
  expect(told.filter((text) => text === "waiting")).toHaveLength(1);
  expect(told.at(-1)).toBe("run stopped");
});
