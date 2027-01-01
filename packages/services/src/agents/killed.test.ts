// The server is killed after every single transaction, and before and after every request to the runner, while an agent works.
// Whatever the moment: the step ends as plan/model/agent.model.ts says, and the agent hears
// everything exactly once.
import { expect, test } from "bun:test";
import type { Attempt, RunFacts, RunId } from "@runvo/core";
import { askIdOf, type Turn } from "@runvo/fakes";
import type { Services } from "../interfaces";
import {
  addOwner,
  agent,
  makeWorld,
  pipeline,
  request,
  savePipeline,
  who,
} from "../runs/world.test";

const last = (facts: RunFacts) => facts.attempts.at(-1);

/** Something the owner does. It is done again until it shows. */
type Act = {
  when(attempt: Attempt): boolean;
  act(services: Services, run: RunId, facts: RunFacts): Promise<unknown>;
  took(attempt: Attempt, facts: RunFacts): boolean;
};

type Story = {
  yaml: string;
  think?: (heard: string[]) => Turn;
  acts?: Act[];
  state: RunFacts["state"];
  heard: string[];
  output?: string;
};

const waitsFor =
  (text: string) =>
  ({ agent: facts }: Attempt) =>
    facts?.waits.some((wait) => wait.text === text) === true;

const answerTo = (question: string, text: string): Act => ({
  when: waitsFor(question),
  act: ({ inbox }) =>
    inbox["inbox.answer"](who, { id: askIdOf(question), text }, request("answer")),
  took: ({ agent: facts }) =>
    facts?.messages.some((message) => message.about === question) === true,
});

const press = (
  button: "stop_run" | "resume_step",
  when: Act["when"],
  took: Act["took"],
  sendAgain?: boolean,
): Act => ({
  when,
  act: ({ runs }, id, facts) =>
    runs["run.press"](
      who,
      {
        id,
        button,
        basis: String(facts.basis),
        ...(button === "resume_step" && { step: "one" }),
        ...(sendAgain !== undefined && { sendAgain }),
      },
      request("tap"),
    ),
  took,
});

const answered = (question: string, text: string) => `You asked: ${question}\nAnswer: ${text}`;

/**
 * Lives the story, where each program dies after so many points. Answers how many points the first
 * one had.
 */
async function tell(
  story: Story,
  kills: (life: number) => number,
): Promise<{ points: number; lives: number }> {
  const world = makeWorld(undefined, undefined, undefined, story.think);
  addOwner(world);
  const id = await savePipeline(world.live(), story.yaml);
  let lives = 0;
  let program = world.live(kills(lives++));
  const first = program;
  world.boot(program);
  let run: RunId | undefined;
  const acts = [...(story.acts ?? [])];
  const owner = async () => {
    for (const { spec, facts } of world.runner.executions.values()) {
      const shim = world.runner.shims.get(spec.execution);
      if (
        facts.state === "running" &&
        shim?.commands.some((command) => command.do === "checkpoint")
      )
        shim.emit({ is: "checkpointed" });
    }
    if (program.dead) {
      program = world.live(kills(lives++));
      world.boot(program);
    }
    if (!run) {
      void program.services.starts["start.now"](
        who,
        { pipeline: id, inputs: {} },
        request("start"),
      ).then(
        (answer) => (run = answer.ok ? answer.value.run : undefined),
        () => {},
      );
      return;
    }
    const facts = world.facts(run);
    const attempt = last(facts);
    const [act] = acts;
    if (!attempt || !act) return;
    if (act.took(attempt, facts)) acts.shift();
    else if (act.when(attempt)) await act.act(program.services, run, facts).catch(() => {});
  };
  const over = (facts: RunFacts) => !["queued", "running", "waiting"].includes(facts.state);
  const ended = await world.pass(
    1500,
    () => run !== undefined && !acts.length && over(world.facts(run)) && world.idle(),
    owner,
  );
  if (!ended || !run)
    throw new Error(
      `it hangs: ${JSON.stringify(run && world.facts(run).attempts)} ${JSON.stringify(world.store.everything().jobs)}`,
    );
  const facts = world.facts(run);
  expect(world.broken()).toEqual([]);
  expect({ state: facts.state, heard: [...world.cli.conversations.values()] }).toEqual({
    state: story.state,
    heard: [story.heard],
  });
  if (story.output !== undefined) expect(last(facts)?.output).toBe(story.output);
  const open = world.store.read((tx) => tx.table("asks").find({ state: "open" }));
  expect(open.map((ask) => ask.text)).toEqual([]);
  const sent = [...world.runner.shims.values()].flatMap((shim) =>
    shim.commands.map((command) => command.id),
  );
  expect(new Set(sent).size).toBe(sent.length);
  // Only the newest container's files are kept, and only as long as Resume needs them.
  const kept = [...world.runner.executions.values()].filter((entry) => entry.files === "copy");
  expect(kept.length).toBe(facts.state === "succeeded" ? 0 : 1);
  return { points: first.points, lives };
}

const cut: Pick<Story, "yaml" | "think"> = {
  yaml: pipeline(agent("one")),
  think: (heard) =>
    heard.length === 1 ? { asks: ["Which way?"] } : heard.length === 2 ? { dies: true } : {},
};

const lost: Act["when"] = ({ state }) => state === "lost";
const resumed: Act["took"] = (_, facts) => facts.attempts.length > 1 || facts.restart !== undefined;

const stories: Record<string, Story> = {
  "a plain agent step": {
    yaml: pipeline(agent("one")),
    think: () => ({ says: "All done", calls: ["ls"] }),
    state: "succeeded",
    heard: ["Do one."],
    output: "All done",
  },
  "a question is answered while the server is down": {
    yaml: pipeline(agent("one")),
    think: (heard) => (heard.length === 1 ? { asks: ["Which way?"] } : { says: "Went left" }),
    acts: [answerTo("Which way?", "left")],
    state: "succeeded",
    heard: ["Do one.", answered("Which way?", "left")],
    output: "Went left",
  },
  "two questions, one expires": {
    yaml: pipeline(agent("one", "    interaction: { timeout: 30s, on_timeout: continue }\n")),
    think: (heard) => (heard.length === 1 ? { asks: ["Which way?", "How far?"] } : {}),
    acts: [answerTo("Which way?", "left")],
    state: "succeeded",
    heard: [
      "Do one.",
      `${answered("Which way?", "left")}\n\n${answered("How far?", "No answer in time. Decide yourself.")}`,
    ],
  },
  "a permission is allowed just before the crash": {
    yaml: pipeline(agent("one", "    interaction: { permissions: ask }\n")),
    think: (heard) => (heard.length === 1 ? { permission: "rm -r build" } : {}),
    acts: [
      {
        when: waitsFor("rm -r build"),
        act: async ({ inbox }) => {
          const listed = await inbox["inbox.list"](who, {}, request("list"));
          const ask = listed.ok
            ? listed.value.items.find((item) => item.kind === "permission")
            : undefined;
          return (
            ask &&
            inbox["inbox.permit"](
              who,
              { id: ask.id, allow: true, basis: ask.basis },
              request("permit"),
            )
          );
        },
        took: ({ agent: facts }) =>
          facts?.requests.length === 1 && !facts.waits.some((wait) => !wait.decision),
      },
    ],
    state: "succeeded",
    heard: ["Do one.", "allowed"],
  },
  "the work limit": {
    yaml: pipeline(agent("one", "    max_tool_calls: 3\n")),
    think: (heard) => (heard.length === 1 ? { how: "work_limit", calls: ["a", "b", "c"] } : {}),
    acts: [
      {
        when: ({ quiet, agent: facts }) =>
          quiet && facts?.waits.some((wait) => wait.for === "work_limit") === true,
        act: async ({ inbox }) => {
          const listed = await inbox["inbox.list"](who, {}, request("list"));
          const ask = listed.ok
            ? listed.value.items.find((item) => item.kind === "work_limit")
            : undefined;
          return (
            ask && inbox["inbox.allow_more_work"](who, { id: ask.id, goOn: true }, request("more"))
          );
        },
        took: ({ agent: facts }) =>
          facts?.messages.some((message) => message.kind === "continue") === true,
      },
    ],
    state: "succeeded",
    heard: ["Do one.", "Continue."],
  },
  "a cut-off turn, and the answer in doubt is sent again": {
    ...cut,
    acts: [answerTo("Which way?", "left"), press("resume_step", lost, resumed, true)],
    state: "succeeded",
    heard: [
      "Do one.",
      answered("Which way?", "left"),
      `${answered("Which way?", "left")}\n\nContinue.\n\nPrevious tries in this run (records and quoted words, for context):\none: unclear. Reason: "The agent's last turn is unclear.". Agent said: "turn 1".`,
    ],
  },
  "a cut-off turn, and the answer in doubt isn't sent again": {
    ...cut,
    acts: [answerTo("Which way?", "left"), press("resume_step", lost, resumed, false)],
    state: "succeeded",
    heard: [
      "Do one.",
      answered("Which way?", "left"),
      `Continue.\n\nPrevious tries in this run (records and quoted words, for context):\none: unclear. Reason: "The agent's last turn is unclear.". Agent said: "turn 1".`,
    ],
  },
  "Stop while it waits": {
    yaml: pipeline(agent("one")),
    think: () => ({ asks: ["Which way?"] }),
    acts: [press("stop_run", waitsFor("Which way?"), (_, facts) => facts.wantStop)],
    state: "stopped",
    heard: ["Do one."],
  },
};

for (const [name, story] of Object.entries(stories)) {
  test(`killed at any point: ${name}`, async () => {
    const { points } = await tell(story, () => Number.POSITIVE_INFINITY);
    expect(points).toBeGreaterThan(20);
    for (let kill = 1; kill <= points; kill++) {
      const lived = await tell(story, (life) =>
        life === 0 ? kill : Number.POSITIVE_INFINITY,
      ).catch((error: Error) => {
        throw new Error(`killed at point ${kill} of ${points}: ${error.message}`);
      });
      expect(lived.lives).toBe(2);
    }
  }, 60_000);
}
