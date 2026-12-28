import { expect, test } from "bun:test";
import { type ExecutionId, id, type Result } from "@runvo/core";
import { addOwner, agent, makeWorld, pipeline, request, script, who } from "../runs/world.test";

function value<T>(result: Result<T>) {
  if (!result.ok) throw new Error(result.problems.map((item) => item.text).join(", "));
  return result.value;
}

async function scenario() {
  const answers = new Map<string, string>();
  let current = "octocat";
  let networkFaults = 0;
  let brokenImage = false;
  const currentChecks = new Set<ExecutionId>();
  let heldStop: Promise<void> | undefined;
  const world = makeWorld(
    () => "never",
    (runner) => ({
      launch: async (spec) => {
        if (spec.toolCheck === "current" && brokenImage) {
          return { admitted: true, facts: { execution: spec.execution, state: "never_started", final: true, why: "No such image", log: "complete", result: "none", spool: "complete" } };
        }
        if (spec.toolCheck === "current") currentChecks.add(spec.execution);
        return runner.launch(spec);
      },
      stop: async (execution, reason) => {
        if (currentChecks.has(execution)) await heldStop;
        return runner.stop(execution, reason);
      },
    }),
  );
  const program = world.live();
  addOwner(world);
  const { projects, tools, pipelines, starts, runs } = program.services;
  const project = value(await projects["project.save"](who, { name: "Repo" }, request("project"))).id;
  const login = value(await tools["tool.save"](who, { name: "work", projects: [], defaults: [] }, request("login")));
  const select = (allowed: boolean) => tools["tool.save"](who, { login, name: "work", projects: allowed ? [project] : [], defaults: allowed ? [project] : [] }, request("access"));
  const yaml = pipeline(script("one", "    tools: [{use: gh, login: work}]\n    network: [example.com]\n"));
  const save = (text = yaml) => pipelines["pipeline.save"](who, { project, yaml: text }, request("pipeline"));
  const until = async (done: () => boolean) => expect(await world.pass(180, done, answerChecks)).toBe(true);
  function answerChecks() {
    for (const { spec, facts } of world.runner.executions.values()) {
      if (!spec.toolCheck || facts.state !== "running") continue;
      const folder = spec.tools[0]?.folder ?? "";
      const account = spec.toolCheck === "candidate" ? answers.get(folder) : current;
      const error = spec.toolCheck === "current" && networkFaults > 0 ? "network unreachable" : account === "expired" ? "HTTP 401" : undefined;
      if (error === "network unreachable") networkFaults--;
      world.runner.say(spec.execution, error ?? (account ? `${account === "octocat" ? 123 : 456}\t${account}` : ""), error ? "err" : "out");
      world.runner.end(spec.execution, { success: !error });
    }
  }
  const row = () => world.store.read((tx) => tx.table("tool_logins").get(login));
  async function signIn(account: string, method: "device" | "token" = "device") {
    const { terminal } = value(await tools["tool.sign_in"](who, { login, method }, request("terminal")));
    const execution = id<"execution">().parse(terminal);
    const folder = world.logins.terminals.get(execution)?.folder;
    if (!folder) throw new Error("No login folder");
    answers.set(folder, account);
    world.logins.signIn(execution, account);
    await until(() => row()?.signIn?.step === "accept" || (!!row()?.folder && row()?.signIn === undefined));
    if (row()?.signIn === undefined) current = account;
    return execution;
  }
  world.boot(program);
  return {
    world,
    program,
    breakImage: (broken: boolean) => {
      brokenImage = broken;
    },
    holdStop: (until: Promise<void>) => {
      heldStop = until;
    },
    tools,
    starts,
    runs,
    login,
    row,
    signIn,
    select,
    save,
    until,
    current: (name: string) => {
      current = name;
    },
    fault: () => {
      networkFaults++;
    },
  };
}

test("saving and starting check project access, and switching off stops a running step", async () => {
  const s = await scenario();
  expect(await s.save()).toMatchObject({ ok: false, problems: [{ code: "not_allowed", at: { step: "one", field: "tools" } }] });
  expect((await s.select(true)).ok).toBe(true);
  const pipelineId = value(await s.save()).id;
  expect((await s.select(false)).ok).toBe(true);
  expect(await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("denied"))).toMatchObject({ ok: false, problems: [{ code: "not_allowed", at: { field: "tools" } }] });
  expect((await s.select(true)).ok).toBe(true);
  await s.signIn("octocat", "token");
  const { run } = value(await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")));
  if (!run) throw new Error("No run");
  await s.until(() => s.world.launched("one").length === 1);
  const execution = s.world.launched("one")[0]?.spec.execution;
  expect(value(await s.runs["run.get"](who, { id: run }, request("view"))).steps[0]?.tool).toEqual({ name: "gh", login: "work" });
  expect((await s.tools["tool.switch_off"](who, { login: s.login }, request("off"))).ok).toBe(true);
  await s.until(() => s.world.rows().some((row) => row.id === execution && row.logOver));
  expect(s.world.facts(run).attempts[0]?.state).toBe("stopped");
  expect(s.row()?.enabled).toBe(false);
  expect(s.world.launched("one")).toHaveLength(1);
  expect(s.world.runner.asked).toContainEqual({ request: "block", what: [{ login: s.login, version: 0, folder: "folder-1" }] });
});

test("a network fault retries, an account mismatch waits without a slot, and the same login wakes the step once", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save()).id;
  await s.signIn("octocat");
  s.fault();
  s.current("other-account");
  const { run } = value(await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")));
  if (!run) throw new Error("No run");
  const asks = () => s.world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in", state: "open" }));
  await s.until(() => asks().length === 1);
  expect(s.world.rows().find((row) => row.run === run)?.slotAt).toBeUndefined();
  expect(s.world.launched("one")).toHaveLength(0);
  const checks = () => [...s.world.runner.executions.values()].filter(({ spec }) => spec.toolCheck === "current");
  expect(checks()).toHaveLength(2);
  const candidate = await s.signIn("other-account");
  expect(s.row()?.signIn).toMatchObject({ step: "accept", account: "other-account" });
  value(await s.tools["tool.accept"](who, { login: s.login, candidate, accept: true }, request("accept")));
  await s.until(() => s.row()?.account === "other-account");
  expect(s.world.launched("one")).toHaveLength(0);
  expect(asks()).toHaveLength(1);
  const original = await s.signIn("octocat");
  value(await s.tools["tool.accept"](who, { login: s.login, candidate: original, accept: true }, request("accept again")));
  s.current("octocat");
  await s.until(() => s.world.launched("one").length === 1);
  expect(asks()).toEqual([]);
  expect(s.world.launched("one")[0]?.spec.tools).toMatchObject([{ tool: "gh", id: s.login, folder: s.row()?.folder }]);
  const execution = s.world.launched("one")[0]?.spec.execution;
  if (!execution) throw new Error("No execution");
  const sample = "ghu_" + "x".repeat(36);
  s.world.runner.say(execution, sample.slice(0, 9));
  s.world.runner.say(execution, sample.slice(9));
  s.world.runner.end(execution, { success: true, output: sample });
  await s.until(() => s.world.facts(run).state === "succeeded");
  expect(
    s.world.logs
      .lines(execution)
      .slice(-2)
      .map(({ text }) => text)
      .join(""),
  ).toBe("*".repeat(sample.length));
  expect(s.world.facts(run).attempts[0]?.output).toBe("*".repeat(sample.length));
  expect(s.world.launched("one")).toHaveLength(1);
});

test("a CLI key cannot manage a tool login", async () => {
  const s = await scenario();
  const { door } = s.program.services;
  const cli = { ...who, entry: "cli", key: { id: "test-key", name: "Test", may: "read_and_run", projects: "all" } } as const;
  const trySignIn = (caller: Parameters<typeof door.handle>[0], tag: string) => door.handle(caller, "tool.sign_in", { login: s.login, method: "device" }, request(tag));
  expect(await trySignIn({ caller: cli, listener: "local", address: "127.0.0.1" }, "cli")).toMatchObject({ ok: false, problems: [{ code: "not_allowed" }] });
  expect(await trySignIn({ caller: who, listener: "local", address: "127.0.0.1" }, "owner")).toMatchObject({ ok: true });
});

test("an agent step resolves the project default and keeps its separate agent login", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save(pipeline(agent("triage", "    tools: [gh]\n    network: [example.com]\n")))).id;
  await s.signIn("octocat");
  const { run } = value(await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("agent")));
  if (!run) throw new Error("No run");
  const worker = () => [...s.world.runner.executions.values()].find(({ spec }) => spec.run === run && spec.kind === "agent");
  await s.until(() => worker() !== undefined);
  expect(worker()?.spec).toMatchObject({ kind: "agent", login: { folder: "folder of before" }, tools: [{ tool: "gh", id: s.login, folder: "folder-1" }] });
  expect([...s.world.runner.executions.values()].filter(({ spec }) => spec.toolCheck === "current")).toHaveLength(1);
});

test("an expired login opens an Inbox request and the same account continues without confirmation", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save(pipeline(agent("one", "    tools: [gh]\n")))).id;
  await s.signIn("octocat");
  s.current("expired");
  const { run } = value(await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("expired")));
  if (!run) throw new Error("No run");
  const waiting = () => s.world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in", state: "open" }));
  await s.until(() => waiting().length === 1);
  expect(waiting()[0]?.tool).toBe("gh");
  expect(value(await s.runs["run.get"](who, { id: run }, request("waiting view"))).steps[0]?.reason).toBe('Sign in to gh login "work" as octocat. Then this step starts.');
  const workers = () => [...s.world.runner.executions.values()].filter(({ spec }) => spec.run === run && spec.kind === "agent");
  expect(workers()).toEqual([]);
  await s.signIn("octocat");
  expect(s.row()?.signIn).toBeUndefined();
  await s.until(() => workers().length === 1);
  expect(waiting()).toHaveLength(0);
});

test("a missing image keeps the step waiting and the same folder works once the image returns", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save()).id;
  await s.signIn("octocat");
  const folder = s.row()?.folder;
  s.breakImage(true);
  const { run } = value(await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")));
  if (!run) throw new Error("No run");
  await s.until(() => s.world.rows().some(({ notStarted }) => !!notStarted?.includes("GitHub CLI image")));
  expect(s.world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in" }))).toEqual([]);
  s.breakImage(false);
  await s.until(() => s.world.launched("one").length === 1);
  expect(s.world.launched("one")[0]?.spec.tools[0]?.folder).toBe(folder);
});

test("a different sign-in method is refused while the existing terminal is open", async () => {
  const s = await scenario();
  const open = (method: "device" | "token", tag: string) => s.tools["tool.sign_in"](who, { login: s.login, method }, request(tag));
  const device = open("device", "device");
  expect(await open("token", "concurrent token")).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
  const first = value(await device);
  expect(value(await open("device", "resume device"))).toEqual(first);
  expect(await open("token", "token")).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
  await s.signIn("octocat");
  expect(value(await open("token", "token after device")).terminal).not.toBe(first.terminal);
});

test.each(["stop_everything", "switch_off"])("%s stops the account check before the step starts", async (action) => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save()).id;
  await s.signIn("octocat");
  const { run } = value(await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")));
  if (!run) throw new Error("No run");
  const check = () => [...s.world.runner.executions.values()].find(({ spec }) => spec.toolCheck === "current");
  expect(await s.world.pass(180, () => check()?.facts.state === "running")).toBe(true);
  const { system } = s.program.services;
  const status = async () => value(await system["system.status"](who, {}, request("status"))).stopping;
  if (action === "stop_everything") {
    const stop = Promise.withResolvers<void>();
    s.holdStop(stop.promise);
    value(await system["system.stop_everything"](who, {}, request("stop")));
    await s.world.pass(10, () => false);
    expect(check()?.facts.state).toBe("running");
    expect(await status()).toMatchObject({ done: false });
    stop.resolve();
  } else {
    value(await s.tools["tool.switch_off"](who, { login: s.login }, request("off")));
  }
  expect(await s.world.pass(180, () => check()?.facts.cleaned === true)).toBe(true);
  expect(s.world.launched("one")).toEqual([]);
  if (action === "stop_everything") expect(await status()).toMatchObject({ done: true });
});

test("a server restart during sign-in and then during an account check uses each helper once", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save()).id;

  const { terminal } = value(await s.tools["tool.sign_in"](who, { login: s.login, method: "device" }, request("terminal")));
  s.program.dead = true;
  const resumed = s.world.live();
  s.world.boot(resumed);
  expect(value(await resumed.services.tools["tool.sign_in"](who, { login: s.login, method: "device" }, request("resume"))).terminal).toBe(terminal);
  s.world.logins.signIn(id<"execution">().parse(terminal), "octocat");
  expect(await s.world.pass(180, () => s.row()?.signIn?.step === "asking")).toBe(true);
  const candidate = s.row()?.signIn?.check;
  if (!candidate) throw new Error("No candidate check");
  expect(await s.world.pass(180, () => s.world.runner.executions.get(candidate)?.facts.state === "running")).toBe(true);
  s.world.runner.say(candidate, "123\toctocat");
  s.world.runner.end(candidate, { success: true });
  await s.until(() => s.row()?.enabled === true);

  const { run } = value(await resumed.services.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")));
  if (!run) throw new Error("No run");
  const checks = () => [...s.world.runner.executions.values()].filter(({ spec }) => spec.toolCheck === "current");
  expect(await s.world.pass(180, () => checks()[0]?.facts.state === "running")).toBe(true);
  resumed.dead = true;
  s.world.boot(s.world.live());
  await s.until(() => s.world.launched("one").length === 1);
  expect(checks()).toHaveLength(1);
  expect(s.world.launched("one")).toHaveLength(1);
});
