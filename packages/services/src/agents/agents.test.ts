import { expect, test } from "bun:test";
import type { ProjectId } from "@runvo/core";
import { askIdOf, fakeVault } from "@runvo/fakes";
import { DAY_MS, tidyUp } from "../retention";
import { agent, LOGIN, makeWorld, pipeline, request, savePipeline, script, who } from "../runs/world.test";
import { answered, story } from "./story.test";

const asks = (text: string) => (heard: string[]) => (heard.length === 1 ? { asks: [text] } : {});

test("the launch says what the pipeline asks for, and nothing else", async () => {
  const s = await story([agent("one", "    model: best\n    effort: high\n    max_tool_calls: 7\n    timeout: 5m\n    network: [example.com]\n    env: { WHO: me }\n")]);
  await s.becomes("succeeded");
  expect(s.launches()[0]?.spec).toMatchObject({
    kind: "agent",
    image: "agent",
    agent: { agent: "claude", model: "best", effort: "high", permissions: "allow", callLimit: 7 },
    login: { folder: "folder of before" },
    hosts: ["api.claude.example", "example.com"],
    env: { WHO: "me" },
  });
  expect(s.launches()[0]?.spec.limits.seconds).toBe(300);
  expect((await s.view()).steps[0]).toMatchObject({ model: "best", calls: 0, callLimit: 7 });
});

test("an answer counts once: the second, a late one and one for another text are refused", async () => {
  const s = await story([agent("one", "    interaction: { permissions: ask, timeout: 1m }\n")], {
    think: (heard) => (heard.length === 1 ? { asks: ["Which way?"] } : heard.length === 2 ? { permission: "rm" } : {}),
  });
  await s.becomes("waiting_input");
  const { inbox } = s.services();
  const id = askIdOf("Which way?");
  expect((await s.view()).steps[0]?.waitsFor).toMatchObject([{ kind: "question", ask: id }]);
  expect(await inbox["inbox.get"](who, { id }, s.next())).toMatchObject({ ok: true, value: { message: "Which way?" } });
  expect(await inbox["inbox.permit"](who, { id, allow: true, basis: "" }, s.next())).toMatchObject({ ok: false });
  expect(await inbox["inbox.answer"](who, { id, text: "left" }, s.next())).toEqual({ ok: true, value: null });
  expect(await inbox["inbox.answer"](who, { id, text: "right" }, s.next())).toMatchObject({ ok: false, problems: [{ text: "This was already answered." }] });
  await s.until(() => s.asks().some((ask) => ask.kind === "permission"));
  const permission = askIdOf("rm");
  expect(await inbox["inbox.permit"](who, { id: permission, allow: true, basis: "old" }, s.next())).toMatchObject({ problems: [{ code: "changed_meanwhile" }] });
  await s.becomes("failed");
  expect(s.latest().reason).toBe("Expired.");
  expect(await inbox["inbox.permit"](who, { id: permission, allow: true, basis: s.asks()[0]?.basis ?? "" }, s.next())).toMatchObject({ ok: false });
  expect(s.heard()).toEqual([["Do one.", answered("Which way?", "left")]]);
});

test("an interactive step ends only when the owner says so", async () => {
  const s = await story([agent("one", "    interactive: true\n")]);
  await s.becomes("waiting_input");
  const first = s.asks()[0];
  expect(first?.kind).toBe("finish");
  if (!first) return;
  expect((await s.services().inbox["inbox.answer"](who, { id: first.id, text: "Do more." }, s.next())).ok).toBe(true);
  await s.until(() => s.asks().some((ask) => ask.kind === "finish" && ask.id !== first.id));
  const second = s.asks()[0];
  if (second) expect((await s.services().inbox["inbox.finish"](who, { id: second.id }, s.next())).ok).toBe(true);
  await s.becomes("succeeded");
  expect(s.heard()).toEqual([["Do one.", "Do more."]]);
});

const schema = "    output_schema: { type: object, required: [ok], properties: { ok: { type: boolean } } }\n";
test("an output that doesn't match may be corrected once", async () => {
  const s = await story([agent("one", schema), script("two", `    when: { steps.one.output.ok: true }\n`)], { think: (heard) => ({ says: heard.length === 1 ? "yes" : '{ "ok": true }' }) });
  await s.becomes("succeeded", "two");
  expect(s.heard()[0]).toHaveLength(2);
  expect(s.latest().output).toBe('{ "ok": true }');
});
test("an output that never matches fails the step", async () => {
  const s = await story([agent("one", schema)], { think: () => ({ says: '{ "ok": 1 }' }) });
  await s.becomes("failed");
  expect(s.heard()[0]).toHaveLength(2);
});

test("retry, continue_on_error, when and groups hold for agents as for scripts", async () => {
  const member = (id: string, more: string) => `      - { id: ${id}, type: agent, agent: claude, prompt: Do ${id}., ${more} }\n`;
  const s = await story(
    [`  - id: both\n    parallel:\n${member("one", "retry: 1, continue_on_error: true")}${member("two", "")}`, agent("three"), agent("four", "    when: { steps.one.status: succeeded }\n")],
    {
      think: (_heard, step) => (step === "one" ? { how: "timeout" } : {}),
    },
  );
  await s.until(() => s.world.facts(s.run).state === "succeeded");
  await s.quiet();
  const states = ["one", "two", "three", "four"].map((step) => s.latest(step).state);
  expect(states).toEqual(["failed", "succeeded", "succeeded", "skipped"]);
  expect(s.latest().reason).toBe("timeout");
  const third = s.launches().find(({ spec }) => spec.owner.endsWith("/three"));
  expect(third?.spec.env).toEqual({ RUNVO_FAILED_SIBLINGS: "one" });
  expect(Object.keys(third?.spec.files.siblings ?? {}).sort()).toEqual(["two"]);
  expect(s.world.broken()).toEqual([]);
});

test("Resume goes on with the files and the conversation, Restart begins new ones", async () => {
  const s = await story([agent("one")], { think: (heard) => (heard.length === 1 ? { how: "timeout" } : {}) });
  await s.becomes("failed");
  expect((await s.press("resume_step", "one")).ok).toBe(true);
  await s.becomes("succeeded");
  const [first, second] = s.launches();
  expect(second?.spec.files.goOnWith).toBe(first?.spec.execution);
  expect(second?.spec.agent?.session).toBe("session 1");
  await s.quiet();
  expect((await s.press("restart_step", "one")).ok).toBe(true);
  await s.becomes("failed");
  expect(s.launches()[2]?.spec.agent?.session).toBeUndefined();
  expect(s.heard()).toEqual([["Do one.", "Continue."], ["Do one."]]);
});

test("a lost line, a runner that was away and a restart lose no event and repeat none", async () => {
  const s = await story([agent("one")], { think: (heard) => (heard.length < 4 ? { asks: [`Question ${heard.length}`] } : {}) });
  for (const [count, disturb] of [
    () => [...s.world.runner.shims.values()][0]?.loseLine(),
    () => {
      s.world.runner.power(false);
      s.world.clock.after(3000, () => s.world.runner.power(true));
    },
    s.restart,
  ].entries()) {
    const id = askIdOf(`Question ${count + 1}`);
    await s.until(() => s.asks().some((ask) => ask.id === id));
    disturb();
    expect((await s.services().inbox["inbox.answer"](who, { id, text: "yes" }, s.next())).ok).toBe(true);
  }
  await s.becomes("succeeded");
  expect(s.heard()[0]?.slice(1)).toEqual([1, 2, 3].map((count) => answered(`Question ${count}`, "yes")));
});

test("a shim that repeats events or leaves one out changes nothing until it is right", async () => {
  let first = true;
  const s = await story([agent("one")], {
    think: asks("Which way?"),
    change: (backend) => ({
      async connect_shim(id) {
        const line = await backend.connect_shim(id);
        if (!first) return line;
        first = false;
        return {
          ...line,
          async *events(after) {
            for await (const event of line.events(after)) {
              yield event;
              yield event;
              yield { ...event, number: event.number + 2 };
            }
          },
        };
      },
    }),
  });
  await s.becomes("waiting_input");
  expect(s.asks()).toHaveLength(1);
  expect((await s.services().inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next())).ok).toBe(true);
  await s.becomes("succeeded");
});

test("a container that only waits is let go for an update; the answer starts a new one with everything", async () => {
  const s = await story([agent("one")], { think: asks("Which way?") });
  await s.becomes("waiting_input");
  await s.services().agents.rest();
  await s.quiet();
  expect(s.launches().map(({ facts }) => facts.state)).toEqual(["over"]);
  expect(s.latest().state).toBe("waiting_input");
  expect((await s.services().inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next())).ok).toBe(true);
  await s.becomes("succeeded");
  await s.quiet();
  const [first, second] = s.launches();
  expect(second?.spec.files.goOnWith).toBe(first?.spec.execution);
  expect(first?.files).toBe("none");
  expect(s.heard()).toEqual([["Do one.", answered("Which way?", "left")]]);
  expect(s.world.broken()).toEqual([]);
});

test("a conversation that can't be loaded twice goes on in a new one that knows the old", async () => {
  let runner: ReturnType<typeof makeWorld>["runner"] | undefined;
  const s = await story([agent("one")], {
    think: (heard) => (heard.length === 1 && heard[0] === "Do one." ? { asks: ["Which way?"], calls: ["npm test"] } : {}),
    prepare: (world) => {
      runner = world.runner;
    },
    change: (backend) => ({
      async launch(spec) {
        const answer = await backend.launch(spec);
        if (spec.agent?.session) runner?.end(spec.execution, { success: false });
        return answer;
      },
    }),
  });
  await s.becomes("waiting_input");
  await s.services().agents.rest();
  await s.quiet();
  await s.services().inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next());
  // The second try comes after some minutes.
  await s.until(() => s.latest().state === "succeeded", 3000);
  expect(s.launches().map(({ spec }) => spec.agent?.session)).toEqual([undefined, "session 1", "session 1", undefined]);
  const [heard = ""] = s.heard()[1] ?? [];
  for (const part of ["Do one.", "npm test", answered("Which way?", "left")]) expect(heard).toContain(part);
});

test("a full log ends the step for that reason, not as unclear", async () => {
  const s = await story([agent("one")], { think: () => ({ holds: true }) });
  await s.until(() => s.latest().agent?.active === true);
  const [execution, shim] = [...s.world.runner.shims][0] ?? [];
  shim?.emit({ is: "log_limit" });
  if (execution) s.world.runner.end(execution, { success: false });
  await s.becomes("failed");
  expect(s.latest().reason).toBe("log_limit");
  await s.quiet();
  expect((await s.press("resume_step", "one")).ok).toBe(true);
});

test("what the runner ends has its reason, and an end that nobody knows is unclear", async () => {
  const s = await story([agent("one"), agent("two")], { think: () => ({ holds: true }) });
  await s.becomes("running");
  const execution = s.launches()[0]?.spec.execution;
  if (execution) await s.world.runner.stop(execution, "It used too much disk.");
  await s.becomes("failed");
  expect(s.latest().reason).toBe("It used too much disk.");
  await s.quiet();
  await s.press("restart_step", "one");
  await s.until(() => s.launches().length === 2 && s.latest().agent?.active === true);
  const again = s.launches()[1]?.spec.execution;
  if (again) s.world.runner.end(again, "unknown");
  await s.becomes("lost");
  expect(s.asks().map((ask) => ask.kind)).toEqual(["unclear"]);
  expect((await s.view()).steps[0]?.inDoubt).toHaveLength(1);
  await s.press("continue_anyway", "one");
  expect(s.asks()).toEqual([]);
});

test("each Resume of an unclear step goes on from what was done last, also when a start was refused between", async () => {
  let refusals = 0;
  const s = await story([agent("one")], {
    think: (heard) => (heard.length < 3 ? { holds: true } : {}),
    change: (backend) => ({ launch: async (spec) => (refusals-- > 0 ? { admitted: false, why: "login_changed", again: true } : backend.launch(spec)) }),
  });
  for (let time = 0; time < 2; time++) {
    await s.until(() => s.latest().agent?.active === true, 2000);
    const running = s.launches().at(-1)?.spec.execution;
    if (running) s.world.runner.end(running, "unknown");
    await s.becomes("lost");
    refusals = 2;
    expect((await s.press("resume_step", "one")).ok).toBe(true);
  }
  await s.until(() => s.latest().state === "succeeded", 2000);
  const launches = s.launches().map(({ spec }) => spec);
  expect(launches.map((spec) => spec.files.goOnWith)).toEqual([undefined, launches[0]?.execution, launches[1]?.execution]);
  expect(s.world.broken()).toEqual([]);
});

test("what an agent did is kept masked, in its order, once for each id, and goes with its logs", async () => {
  const vault = fakeVault();
  const s = await story([agent("one", "    secrets: [HIDDEN]\n")], { think: () => ({ holds: true }), vault });
  await s.becomes("running");
  const [execution, shim] = [...s.world.runner.shims][0] ?? [];
  if (!execution || !shim) throw new Error("no shim");
  expect(s.launches()[0]?.spec.secrets).toMatchObject([{ as: "HIDDEN", value: "verylonghiddenvalue" }]);
  const attempt = s.latest().id;
  const tell = (id: string, status: "running" | "done", title: string) =>
    shim.emit({ is: "activity", activity: { id, kind: "command", status, title, begin: 0, input: { command: ["echo", "verylonghiddenvalue"] } } });
  const live = s
    .services()
    .live.follow(who, [{ activity: attempt }])
    [Symbol.asyncIterator]();
  tell("a", "running", "echo verylonghiddenvalue");
  for (let i = 0; i < 120; i++) tell(`b${i}`, "done", `call ${i}`);
  tell("a", "done", "echo verylonghiddenvalue");
  await s.until(() => s.world.store.read((tx) => tx.table("activities").find({ attempt, key: "a" })[0]?.activity.status) === "done");
  expect((await live.next()).value).toMatchObject({ is: "activity", attempt, activity: { id: "a", status: "done" } });
  const { runs } = s.services();
  const first = await runs["run.activity"](who, { attempt }, s.next());
  if (!first.ok || !first.value.next) throw new Error("no second page");
  const second = await runs["run.activity"](who, { attempt, next: first.value.next }, s.next());
  const items = [...first.value.items, ...(second.ok ? second.value.items : [])];
  expect(items.map((item) => item.id)).toEqual(["a", ...Array.from({ length: 120 }, (_, i) => `b${i}`)]);
  expect(items[0]).toMatchObject({ status: "done", title: "echo *******************", input: { command: ["echo", "*******************"] } });
  expect(JSON.stringify(s.world.store.everything())).not.toContain("verylonghiddenvalue");
  expect((await s.view()).steps[0]?.calls).toBe(121);
  const project = s.world.store.read((tx) => tx.table("runs").get(s.run)?.project) ?? LOGIN;
  const seenBy = (projects: string) => {
    const caller = { ...who, entry: "cli" as const, key: { id: "k", name: "Job", may: "read" as const, projects: [projects as ProjectId] } };
    return s.services().door.handle({ caller, listener: "local", address: "1.1.1.1" }, "run.activity", { attempt });
  };
  expect((await seenBy(project)).ok).toBe(true);
  expect(await seenBy(LOGIN)).toMatchObject({ ok: false, problems: [{ code: "not_found" }] });
  await s.press("stop_run");
  await s.becomes("stopped");
  await s.quiet();
  await tidyUp({ ...s.world, backend: s.world.runner, clock: { ...s.world.clock, now: () => s.world.clock.now() + 40 * DAY_MS } });
  expect(s.world.store.read((tx) => tx.table("activities").find())).toEqual([]);
});

test("only so much activity is kept, and one line says so", async () => {
  const s = await story([agent("one")], { think: () => ({ holds: true }) });
  await s.becomes("running");
  const shim = [...s.world.runner.shims.values()][0];
  const attempt = s.latest().id;
  for (let i = 0; i < 7; i++) shim?.emit({ is: "activity", activity: { id: `big ${i}`, kind: "command", status: "done", title: `${i}`, begin: 0, result: "x".repeat(8_000_000) } });
  const titles = () => s.world.store.read((tx) => tx.table("activities").find({ attempt })).map((row) => row.activity.title);
  await s.until(() => titles().length === 7);
  await s.world.pass(5, () => false);
  expect(titles().reverse()).toEqual(["0", "1", "2", "3", "4", "5", "There is more, but only this much of an agent's activity is kept."]);
});

test("what an agent step can't do yet is refused when it is saved", async () => {
  const world = makeWorld();
  const program = world.live();
  const project = await program.services.projects["project.save"](who, { name: "site" }, request("p"));
  if (!project.ok) throw new Error("no project");
  const step = (more: string) => pipeline(`  - id: one\n    type: agent\n    prompt: Go.\n${more}`);
  const cases = {
    "    use: reviewer\n": "Saved agents can't run yet. Name the agent in the step instead.",
    "    agent: claude\n    tools: [github]\n": "Agent steps can't use tools of connections yet.",
    "    agent: claude\n    knowledge: read\n": "Agent steps can't use knowledge yet.",
    "    agent: claude\n    interaction: { notify: [telegram] }\n": "Questions of agents can't be sent to channels yet. They are in the Inbox.",
    "    agent: gemini\n": 'There is no agent "gemini". Use one of: claude, codex.',
    "    agent: claude\n    output_schema: { type: object, properties: { a: { pattern: x } } }\n":
      "output_schema.properties.a.pattern can't be checked. Use only type, properties, required, enum, items and additionalProperties.",
  };
  for (const [more, text] of Object.entries(cases)) {
    const input = { project: project.value.id, yaml: step(more) };
    expect(await program.services.pipelines["pipeline.save"](who, input, request(more))).toMatchObject({ ok: false, problems: [{ text }] });
    expect(await program.services.pipelines["pipeline.check"](who, input, request(more))).toMatchObject({ ok: true, value: { problems: [{ text, at: { step: "one" } }] } });
  }
  expect(await savePipeline(program, step("    agent: claude\n    knowledge: off\n")).catch(() => "refused")).not.toBe("refused");
});
