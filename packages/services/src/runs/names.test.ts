// biome-ignore-all lint/suspicious/noTemplateCurlyInString: pipeline syntax
import { expect, test } from "bun:test";
import type { Caller, RunId } from "@runvo/core";
import { fakeVault } from "@runvo/fakes";
import type { Backend } from "@runvo/ports";
import { knownFailure } from "./explainer";
import { type LastLine, lastWords, noteLine } from "./words";
import {
  addOwner,
  makeWorld,
  type Play,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "./world.test";

const SECRET = "verylonghiddenvalue";
const COMMIT = "2d0fe80f87c3381b80ebbe6685b25ad08e8f6b8b";

const cli: Caller = {
  ...who,
  entry: "cli",
  key: { id: "cli-key", projects: "all", name: "Test key", may: "read_and_run" },
};

const PULL = "inputs:\n  commit: { type: string }\n  number: { type: number }\n";
const TITLE = 'title: "#${{ inputs.number }} ${{ steps.fetch.output.title }}"\n';

const fetched =
  (title: string): Play =>
  (step) =>
    step === "fetch" ? { success: true, output: JSON.stringify({ title }) } : { success: true };

/** The fake runner gives no reason for a failure, so it is added here as the real one says it. */
const failing =
  (reason = "exit code 1", more: object = {}) =>
  (runner: Backend): Partial<Backend> => ({
    async inspect(id) {
      const facts = await runner.inspect(id);
      return facts?.state === "over" && facts.ending?.known && !facts.ending.success
        ? { ...facts, ending: { ...facts.ending, reason }, ...more }
        : facts;
    },
  });

async function begin(
  yaml: string,
  {
    inputs = {},
    play,
    change,
  }: {
    inputs?: Record<string, string | number>;
    play?: Play;
    change?: (backend: Backend) => Partial<Backend>;
  } = {},
) {
  const world = makeWorld(play, change, fakeVault());
  addOwner(world);
  const program = world.live();
  const { services } = program;
  const saved = await services.connections["secret.save"](
    who,
    { name: "HIDDEN", value: SECRET },
    request("secret"),
  );
  if (!saved.ok) throw new Error("not saved");
  const pipe = await savePipeline(program, yaml);
  const started = await services.starts["start.now"](
    who,
    { pipeline: pipe, inputs },
    request("start"),
  );
  if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
  const run: RunId = started.value.run;
  const view = async (as = who) => {
    const answer = await services.runs["run.get"](as, { id: run }, request("get"));
    if (!answer.ok) throw new Error("no view");
    return answer.value;
  };

  const line = async (as = who) => {
    const answer = await services.runs["run.list"](as, { pipeline: pipe }, request("list"));
    if (!answer.ok || !answer.value.items[0]) throw new Error("no line");
    return answer.value.items[0];
  };

  const until = async (state: string) => {
    await world.pass(400, () => world.facts(run).state === state);
    expect(world.facts(run).state as string).toBe(state);
  };

  const untrusted = () =>
    world.store.change((tx) => {
      const row = tx.table("runs").get(run);
      if (row) tx.table("runs").replace(row, { ...row, trust: "untrusted" });
    });
  return { world, services, run, view, line, until, untrusted, boot: () => world.boot(program) };
}

/** A run whose only step writes these lines and fails. */
async function fail(lines: string[], change = failing()) {
  const run = await begin(pipeline(script("verdict", "    secrets: [HIDDEN]\n")), {
    play: () => "never",
    change,
  });
  run.boot();
  expect(await run.world.pass(100, () => run.world.launched("verdict").length === 1)).toBe(true);
  // The scripts of this world say three lines of their own first.
  await run.world.pass(6, () => false);
  const execution = run.world.launched("verdict")[0]?.spec.execution;
  if (!execution) throw new Error("not launched");
  for (const line of lines) run.world.runner.say(execution, line);
  run.world.runner.end(execution, { success: false });
  await run.until("failed");
  const attempt = run.world.facts(run.run).attempts[0];
  if (!attempt) throw new Error("no attempt");
  return { ...run, attempt };
}

test("a run is called what its pipeline says as soon as all of it is known, and until then as before", async () => {
  const run = await begin(TITLE + PULL + pipeline(script("fetch"), script("check")), {
    inputs: { commit: COMMIT, number: 56 },
    play: fetched("Desktop app: a window and tray icon"),
  });
  expect((await run.line()).title).toBeUndefined();
  expect((await run.view()).name).toBe("Build");
  run.boot();
  await run.world.pass(200, () => run.world.facts(run.run).attempts[0]?.state === "succeeded");
  expect(run.world.facts(run.run).state).not.toBe("succeeded");
  for (const shown of [await run.line(), await run.view()])
    expect(shown.title).toBe("#56 Desktop app: a window and tray icon");
});

test("a name whose step failed is made as before", async () => {
  const run = await begin(
    `${TITLE}inputs:\n  number: { type: number }\n  what: { type: string }\n${pipeline(script("fetch"))}`,
    {
      inputs: { number: 56, what: "The input" },
      play: () => ({ success: false }),
    },
  );
  run.boot();
  await run.until("failed");
  expect((await run.line()).title).toBe("The input");
});

test("a name is masked, one line, at most 200 characters, and withheld from others for an untrusted run", async () => {
  const run = await begin(TITLE + PULL + pipeline(script("fetch", "    secrets: [HIDDEN]\n")), {
    inputs: { number: 5 },
    play: fetched(`Say ${SECRET}\r\n  twice ${"a".repeat(300)}`),
  });
  run.boot();
  await run.until("succeeded");
  const title = (await run.line()).title ?? "";
  expect(title).toStartWith(`#5 Say ${"*".repeat(SECRET.length)} twice aaa`);
  expect(title).toHaveLength(200);
  run.untrusted();
  expect((await run.line()).title).toBe(title);
  expect((await run.line(cli)).title).toBeUndefined();
  expect(JSON.stringify(await run.line(cli))).not.toContain("twice");
});

test("a secret that came with an input is masked in the name", async () => {
  const run = await begin(
    `title: "Say \${{ inputs.what }}"\ninputs:\n  what: { type: string }\n${pipeline(script("one", "    secrets: [HIDDEN]\n"))}`,
    { inputs: { what: SECRET } },
  );
  run.boot();
  await run.until("succeeded");
  expect((await run.line()).title).toBe(`Say ${"*".repeat(SECRET.length)}`);
});

test("a commit id is never a name", async () => {
  const named = async (inputs: Record<string, string>) =>
    (
      await (
        await begin(
          `inputs:\n  commit: { type: string }\n  what: { type: string }\n${pipeline(script("one"))}`,
          { inputs },
        )
      ).line()
    ).title;
  for (const commit of [COMMIT, ` ${COMMIT.toUpperCase()}\n`, "a1".repeat(32)]) {
    expect(await named({ commit, what: "The next text" })).toBe("The next text");
    expect(await named({ commit })).toBeUndefined();
  }
  expect(await named({ commit: `Undo ${COMMIT}` })).toBe(`Undo ${COMMIT}`);
  expect(await named({ commit: COMMIT.slice(1) })).toBe(COMMIT.slice(1));
});

test("the Inbox names the run that asks", async () => {
  const run = await begin(
    TITLE + PULL + pipeline(script("fetch"), "  - { id: gate, type: approval, message: Go on? }\n"),
    { inputs: { commit: COMMIT, number: 56 }, play: fetched("Desktop app") },
  );
  run.boot();
  await run.until("waiting");
  const names = async () => {
    const inbox = await run.services.inbox["inbox.list"](who, {}, request("inbox"));
    return inbox.ok && inbox.value.items.map(({ runName }) => runName);
  };
  expect(await names()).toEqual(["#56 Desktop app"]);
});

test("a failed script says its last words, also past empty lines, and the reason stays", async () => {
  const run = await fail([
    "Checking.",
    "main moved during the validation. Start it again.",
    "",
    "  ",
    "\t",
    "\u001b[0m",
    "\u200b",
  ]);
  expect(run.attempt).toMatchObject({
    reason: "exit code 1",
    words: "main moved during the validation. Start it again.",
  });
  const words = {
    state: "failed",
    reason: "exit code 1",
    words: "main moved during the validation. Start it again.",
  };
  expect((await run.line()).progress[0]).toMatchObject(words);
  expect((await run.view()).steps[0]).toMatchObject(words);
});

test("a secret in the last line is masked before it is stored, also when a colour cuts it", async () => {
  const cut = `Can't use ${SECRET.slice(0, 8)}\u001b[31m${SECRET.slice(8)}.`;
  for (const line of [`Can't use ${SECRET}.`, cut, `${"\u001b[0m".repeat(995)}${cut}`]) {
    const run = await fail([line]);
    expect(run.attempt.words).toBe(`Can't use ${"*".repeat(SECRET.length)}.`);
    expect(JSON.stringify(run.world.store.everything()).includes(SECRET)).toBe(false);
  }
});

test("words that say timeout decide nothing", async () => {
  const run = await fail(["timeout"]);
  expect(run.attempt).toMatchObject({ state: "failed", reason: "exit code 1", words: "timeout" });
  expect(knownFailure(run.attempt, run.world.rows()[0])).toBeUndefined();
  const plain = await fail(["something else"]);
  const [mine, other] = [await run.view(), await plain.view()];
  expect(mine.buttons.map(({ name }) => name)).toEqual(other.buttons.map(({ name }) => name));
  expect(mine.steps[0]?.explain).toEqual(other.steps[0]?.explain);
});

test("Runvo's own reasons win over the words", async () => {
  for (const reason of ["timeout", "It ran out of memory.", "log_limit", "disk"]) {
    const { attempt } = await fail(["main moved."], failing(reason));
    expect(attempt.reason).toBe(reason === "disk" ? "The disk is full." : reason);
    expect(attempt.words).toBeUndefined();
  }
});

test("a log with a gap gives no words and the same ending", async () => {
  const { attempt } = await fail(
    ["main moved."],
    failing("exit code 1", { logGap: "The end is missing." }),
  );
  expect(attempt).toMatchObject({ state: "failed", reason: "exit code 1" });
  expect(attempt.words).toBeUndefined();
});

test("the words of an untrusted run are withheld from others", async () => {
  const run = await fail(["words of a stranger"]);
  run.untrusted();
  expect((await run.line()).progress[0]?.words).toBe("words of a stranger");
  expect(JSON.stringify(await run.line(cli))).not.toContain("stranger");
  const inspected = await run.services.runs["run.inspect"](
    cli,
    { id: run.run },
    request("inspect"),
  );
  expect(JSON.stringify(inspected)).not.toContain("words of a stranger");
});

const words = (...lines: [text: string, stream?: "out" | "err", lineEnd?: boolean][]) => {
  const last: LastLine = { open: { out: "", err: "" }, text: "" };
  for (const [text, stream = "out", lineEnd] of lines) noteLine(last, stream, text, lineEnd);
  return lastWords(last, (text) => text);
};

test("a long secret that a colour cuts is whole when it is masked", () => {
  const secret = "s".repeat(65_536);
  const last: LastLine = { open: { out: "", err: "" }, text: "" };
  noteLine(last, "out", `Key ${secret.slice(0, 9)}\u001b[31m${secret.slice(9)}`);
  expect(lastWords(last, (text) => text.replace(secret, "***"))).toBe("Key ***");
});

test("without any output there are no words", () => {
  expect(words()).toBeUndefined();
  expect(words([""], ["  "])).toBeUndefined();
});

test("words are whole lines of one stream, the last state of a progress bar and at most 200 characters", () => {
  expect(words(["main ", "out", false], ["noise", "err"], ["moved", "out", true])).toBe(
    "main moved",
  );
  expect(words(["10%\r50%\r100% failed"])).toBe("100% failed");
  expect(words(["broken\r"])).toBe("broken");
  expect(words(["a".repeat(900)])).toHaveLength(200);
  expect(words(["\u001b[3", "out", false], ["1mred", "out", true])).toBe("red");
  expect(words([`${"a".repeat(199)}😀`])).toBe("a".repeat(199));
});
