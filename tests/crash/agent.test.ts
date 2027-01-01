// An agent step with the real server, runner and shim, in real containers. Only the CLI is a
// stand-in: it writes down what it is given.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { RunId } from "@runvo/core";
import { AgentLab } from "./agent-lab";
import { docker, until as untilFor, value } from "./lab";

const enabled = process.env.RUNVO_DOCKER === "1";
let lab: AgentLab;
const row = (name: string, work: () => Promise<void>) => test.skipIf(!enabled)(name, work, 60_000);

/**
 * Shorter than a test: one that is cut off takes the server with it, and then the next ones fail
 * too.
 */
const until = <T>(what: string, check: () => Promise<T | undefined>) =>
  untilFor(what, check, 20_000);

const QUESTION = "What should I use?";
const ASK = `ask ${JSON.stringify({ question: QUESTION })}`;
const HOLD = "until /workspace/c1-release";
/** What a resumed agent is told of its earlier try, whose end nobody knows. */
const triedBefore = (calls = "") =>
  `\n\nPrevious tries in this run (records and quoted words, for context):\nagent: unclear. Reason: "The agent's last turn is unclear.".${calls && ` Recorded calls (agent labels): ${calls}.`}`;

const answered = (text: string) => `You asked: ${QUESTION}\nAnswer: ${text}`;

beforeAll(async () => {
  if (!enabled) return;
  lab = new AgentLab();
  await lab.prepare();
  await lab.server();
  await lab.signIn();
}, 90_000);
afterAll(async () => {
  await lab?.close();
}, 60_000);

const REQUESTS = ["question", "permission"];

const requestsOf = async (run: RunId) =>
  (await lab.call("inbox.list", {})).items.filter(
    (item) => item.run === run && REQUESTS.includes(item.kind),
  );

const inbox = (run: RunId, kind: "question" | "permission") =>
  until(`the ${kind} in the Inbox`, async () =>
    (await requestsOf(run)).find((item) => item.kind === kind),
  );

const permit = ({ id, basis }: Awaited<ReturnType<typeof inbox>>) =>
  lab.client.call("inbox.permit", { id, basis, allow: true });

async function answer(run: RunId, text: string) {
  await lab.state(run, "waiting_input");
  await lab.call("inbox.answer", { id: (await inbox(run, "question")).id, text });
}

async function expectAnswerInDoubt(run: RunId, text: string) {
  const lost = await lab.state(run, "lost");
  if (!lost.attempt) throw new Error("The step has no attempt.");
  expect(lost.inDoubt).toContainEqual({ kind: "answer" });
  expect(await lab.call("run.given", { id: run, attempt: lost.attempt })).toMatchObject({
    type: "agent",
    text: {
      messages: expect.arrayContaining([
        expect.objectContaining({ kind: "answer", text, inDoubt: true }),
      ]),
    },
  });
  return lost;
}

async function resume(run: RunId, sendAgain?: boolean) {
  const { basis } = await lab.get(run);
  return lab.client.call("run.press", {
    id: run,
    button: "resume_step",
    step: "agent",
    basis,
    ...(sendAgain !== undefined && { sendAgain }),
  });
}

const messages = (scenario: string, count: number) =>
  until(`message ${count} at the CLI`, async () => {
    const heard = await lab.messages(scenario);
    return heard.length >= count ? heard : undefined;
  });

/** Later than the last thing that could still arrive twice. */
const settle = () => Bun.sleep(1500);

row("row 46 · a question outlives its container, and the answer wakes the step once", async () => {
  const run = await lab.start("46", [ASK, "say complete"]);
  const waiting = await lab.state(run, "waiting_input");
  const question = await inbox(run, "question");
  await docker("rm", "-f", await lab.container(waiting.executions[0]));
  await lab.isOver(waiting.executions[0]);
  await settle();
  const still = await lab.state(run, "waiting_input");
  expect({ attempt: still.attempt, executions: still.executions }).toEqual({
    attempt: waiting.attempt,
    executions: waiting.executions,
  });
  expect((await requestsOf(run)).map(({ id }) => id)).toEqual([question.id]);

  await lab.call("inbox.answer", { id: question.id, text: "wake" });
  const done = await lab.state(run, "succeeded");
  expect(done.attempt).toBe(waiting.attempt);
  expect(done.executions).toHaveLength(2);
  expect(await lab.messages("46")).toEqual(["Do 46.", answered("wake")]);
});

for (const [choice, sendAgain, told] of [
  ["go on without it", false, `Continue.${triedBefore()}`],
  ["send it again", true, `${answered("hold")}\n\nContinue.${triedBefore()}`],
] as const) {
  row(
    `row 11 · an answer in a cut-off turn waits for the owner, who chooses: ${choice}`,
    async () => {
      const scenario = sendAgain ? "11-again" : "11-without";
      const run = await lab.start(scenario, [ASK, HOLD, "say complete"]);
      await answer(run, "hold");
      const before = await messages(scenario, 2);
      expect(before).toEqual([`Do ${scenario}.`, answered("hold")]);
      const active = await lab.state(run, "running");
      await docker("kill", await lab.container(active.executions[0]));

      const lost = await expectAnswerInDoubt(run, "hold");
      expect((await lab.get(run)).buttons).toContainEqual(
        expect.objectContaining({ name: "resume_step", needsSendAgain: true }),
      );
      // The third choice is to leave it. Without a choice nothing goes on, also after a new start
      // of the server.
      expect((await resume(run)).ok).toBe(false);
      await lab.server();
      await settle();
      expect((await lab.state(run, "lost")).executions).toEqual(active.executions);
      expect(await lab.messages(scenario)).toEqual(before);

      value(await resume(run, sendAgain));
      expect((await lab.state(run, "succeeded")).attempt).not.toBe(lost.attempt);
      expect(await lab.messages(scenario)).toEqual([...before, told]);
    },
  );
}

for (const when of ["before", "after"] as const) {
  row(
    `row 53 · the server dies ${when} it tells the shim about an allowed permission`,
    async () => {
      const scenario = `53-${when}`;
      const run = await lab.start(scenario, [
        `run echo allowed >> /workspace/allowed\n${HOLD}\nrun cat /workspace/allowed\nsay complete`,
      ]);
      const permission = await inbox(run, "permission");
      const { executions } = await lab.state(run, "waiting_input");
      if (when === "before") {
        lab.dieBeforeDecision();
        // The server may die before it answers this tap.
        const tap = permit(permission).catch(() => undefined);
        // The code of a container that was killed.
        const died = await until("the end of the server", () =>
          Promise.race([lab.outcome("server"), Bun.sleep(10_000)]).then((end) => end ?? undefined),
        );
        expect(died.code).toBe(137);
        expect(await lab.decisions(scenario)).toEqual([]);
        await lab.server();
        await tap;
      } else {
        value(await permit(permission));
        await until("the decision at the CLI", async () =>
          (await lab.decisions(scenario)).length ? true : undefined,
        );
        await lab.kill("server");
        await lab.server();
      }
      await until("the decision at the CLI", async () =>
        (await lab.decisions(scenario)).length ? true : undefined,
      );
      await settle();
      expect(await lab.decisions(scenario)).toEqual(["allow"]);
      expect(await requestsOf(run)).toEqual([]);

      // The same container goes on, and what it asks next is a new request.
      await lab.release(executions[0]);
      value(await permit(await inbox(run, "permission")));
      const done = await lab.state(run, "succeeded");
      expect(done.executions).toEqual(executions);
      expect(await lab.decisions(scenario)).toEqual(["allow", "allow"]);
      if (!done.attempt) throw new Error("The step has no attempt.");
      const { items } = await lab.call("run.activity", { attempt: done.attempt });
      expect(items.find(({ title }) => title.includes("cat /workspace/allowed"))?.result).toBe(
        "allowed",
      );
    },
  );
}

/** The power fails in a turn after a call and its result, and the owner taps Resume. */
async function powerFails(
  scenario: string,
  last: string,
  meanwhile?: (execution: string) => Promise<void>,
) {
  const run = await lab.start(scenario, [
    ASK,
    `run echo result-59\nsay mid-turn-59\n${HOLD}`,
    last,
  ]);
  await answer(run, "power");
  value(await permit(await inbox(run, "permission")));
  const { attempt, executions } = await lab.state(run, "running");
  const [execution] = executions;
  if (!attempt || !execution) throw new Error("The step has no execution.");
  await until("the text after the call", async () =>
    (await lab.call("run.activity", { attempt })).items.some((item) =>
      JSON.stringify(item).includes("mid-turn-59"),
    )
      ? true
      : undefined,
  );
  const container = await lab.container(execution);
  await Promise.all([lab.kill("server"), lab.kill("runner"), docker("kill", container)]);
  await meanwhile?.(execution);
  await lab.runner();
  await lab.server();
  await expectAnswerInDoubt(run, "power");
  value(await resume(run, false));
  return { run, execution };
}
row(
  "row 59 · the power fails in a turn, and Resume goes on in the conversation that has that turn",
  async () => {
    const { run, execution } = await powerFails("59", HOLD);
    const heard = await messages("59", 3);
    expect(heard).toEqual([
      "Do 59.",
      answered("power"),
      `Continue.${triedBefore('"echo result-59" (done)')}`,
    ]);
    expect(await lab.conversations(execution)).toEqual([heard]);
    await lab.release((await lab.state(run, "running")).executions.at(-1));
    await lab.state(run, "succeeded");
  },
);

row(
  "row 23 · a permission dies with its container, and the old approval does nothing",
  async () => {
    const command = "run echo permission-23";
    const run = await lab.start("23", [command, `${command}\nsay complete`]);
    const old = await inbox(run, "permission");
    const waiting = await lab.state(run, "waiting_input");
    await docker("kill", await lab.container(waiting.executions[0]));
    await lab.state(run, "lost");
    expect(await requestsOf(run)).toEqual([]);
    expect((await permit(old)).ok).toBe(false);

    value(await resume(run));
    const next = await inbox(run, "permission");
    expect(next.id).not.toBe(old.id);
    expect(next.text).toBe(old.text);
    expect((await permit(old)).ok).toBe(false);
    await settle();
    await lab.state(run, "waiting_input");
    expect(await lab.decisions("23")).toEqual([]);
    value(await permit(next));
    await lab.state(run, "succeeded");
    expect(await lab.decisions("23")).toEqual(["allow"]);
    expect(await lab.messages("23")).toEqual([
      "Do 23.",
      `Continue.${triedBefore('"echo permission-23" (no result)')}\n\nWhat you had asked was closed without an answer. Ask again if you still need it.`,
    ]);
  },
);

row(
  "row 41 · the shim dies right after ask_human returned: one question in the Inbox",
  async () => {
    const run = await lab.start("41", [
      `${ASK}\nleave touch /workspace/returned\n${HOLD}`,
      "say complete",
    ]);
    const { executions } = await lab.state(run, "running");
    const container = await lab.container(executions[0]);
    await until("ask_human to return", () =>
      docker("exec", container ?? "", "test", "-f", "/workspace/returned").then(
        () => true,
        () => undefined,
      ),
    );
    await docker("kill", container);
    await lab.state(run, "lost");
    const question = await inbox(run, "question");
    await lab.server();
    await settle();
    expect((await requestsOf(run)).map(({ id, text }) => ({ id, text }))).toEqual([
      { id: question.id, text: QUESTION },
    ]);
    // Resume keeps the question, and its answer arrives.
    value(await resume(run));
    await lab.call("inbox.answer", { id: question.id, text: "once" });
    await lab.state(run, "succeeded");
    expect(await requestsOf(run)).toEqual([]);
    expect((await lab.messages("41")).join("\n").split(answered("once"))).toHaveLength(2);
  },
);

// From here on the server's clock runs ahead.
row("row 57 · a hanging container doesn't take the answer: a new one does, once", async () => {
  const run = await lab.start("57", [ASK, "say complete"]);
  const waiting = await lab.state(run, "waiting_input");
  await docker("pause", await lab.container(waiting.executions[0]));
  await answer(run, "thaw");
  await settle();
  expect(await lab.messages("57")).toEqual(["Do 57."]);
  lab.skip(6);
  await lab.isOver(waiting.executions[0]);
  await lab.state(run, "waiting_input");
  expect(await lab.messages("57")).toEqual(["Do 57."]);
  lab.skip(2);
  const done = await lab.state(run, "succeeded");
  expect(done.attempt).toBe(waiting.attempt);
  expect(done.executions).toHaveLength(2);
  expect(await lab.messages("57")).toEqual(["Do 57.", answered("thaw")]);
});

row(
  "row 59 · the power also takes the conversation: Resume tells the agent what is on record about it",
  async () => {
    const { run } = await powerFails("59-record", "say complete", (execution) =>
      lab.loseConversation(execution),
    );
    // It tries to load it twice, a minute apart.
    await lab.state(run, "waiting_input");
    lab.skip(2);
    await lab.state(run, "succeeded");
    const heard = await lab.messages("59-record");
    expect(heard).toHaveLength(3);
    for (const known of ["Do 59-record.", "- echo result-59", "mid-turn-59"])
      expect(heard[2]).toContain(known);
    expect(await lab.decisions("59-record")).toEqual(["allow"]);
  },
);

// Last, since a container that starts after it looks a day old to this server.
row(
  "an answer a day later: the container was given back, and a new one goes on in the same conversation",
  async () => {
    await lab.realTime();
    const run = await lab.start("day", [ASK, "say complete"]);
    const waiting = await lab.state(run, "waiting_input");
    const [execution] = waiting.executions;
    const question = await inbox(run, "question");
    const container = await lab.container(execution);
    lab.skip(9);
    await settle();
    expect(await docker("inspect", "--format", "{{.State.Running}}", container)).toBe("true");
    lab.skip(2);
    await lab.isOver(execution);
    lab.skip(24 * 60);
    await lab.server();
    expect((await lab.state(run, "waiting_input")).executions).toEqual(waiting.executions);
    expect((await requestsOf(run)).map(({ id }) => id)).toEqual([question.id]);

    await lab.call("inbox.answer", { id: question.id, text: "tomorrow" });
    const done = await lab.state(run, "succeeded");
    expect(done.attempt).toBe(waiting.attempt);
    expect(done.executions).toHaveLength(2);
    const heard = await lab.messages("day");
    expect(heard).toEqual(["Do day.", answered("tomorrow")]);
    expect(await lab.conversations(execution ?? "")).toEqual([heard]);
  },
);

row(
  "quota switch saved before a server crash starts one clean replacement after the old agent is quiet",
  async () => {
    await lab.signIn("codex");
    const scenario = "quota-switch-crash";
    const run = await lab.start(
      scenario,
      [
        `leave touch /workspace/quota-old
say First agent worked here
quota`,
      ],
      "Work on this step.",
      "pick_from: [[{agent: claude, model: default}], [{agent: codex, model: gpt}]]\n    on_limit: next",
    );
    const [first] = (await lab.state(run, "waiting_input")).executions;
    if (!first) throw new Error("The first agent did not start.");
    const container = await lab.container(first);
    await until("the shim to finish checkpointing", () =>
      docker("exec", container, "test", "-f", "/run/runvo-shim/c1-checkpoint-exited").then(
        () => true,
        () => undefined,
      ),
    );
    await settle();
    expect((await lab.ask("inspect", first))?.state).toBe("running");
    const waiting = await lab.state(run, "waiting_input");
    expect(waiting.executions).toEqual([first]);
    expect(waiting.quotaChanges ?? []).toEqual([]);
    lab.arm("server", "server.quota_switch_saved");
    await lab.release(first);
    await lab.hit("server", "server.quota_switch_saved");
    expect((await lab.outcome("server")).code).toBe(137);
    await lab.isOver(first);

    await lab.server();
    const done = await lab.state(run, "succeeded");
    expect(done.executions).toHaveLength(2);
    expect(done.quotaChanges).toHaveLength(1);
    const old = done.quotaChanges?.[0];
    if (!old || !done.attempt) throw new Error("The run did not keep both attempts.");
    expect((await lab.call("run.activity", { attempt: old.attempt })).items.length).toBeGreaterThan(
      0,
    );
    expect(await lab.call("run.given", { id: run, attempt: done.attempt })).toMatchObject({
      agent: "codex",
      model: "gpt",
    });
    const archive = await lab.downloadWorkspace(run, old.attempt);
    expect(archive.status).toBe(200);
    expect(archive.headers.get("content-type")).toBe("application/x-tar");
    expect(await archive.text()).toContain("workspace/quota-old");
    await settle();
    expect((await lab.state(run, "succeeded")).executions).toEqual(done.executions);
  },
);
