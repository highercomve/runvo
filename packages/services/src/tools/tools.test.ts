import { expect, test } from "bun:test";
import {
  type ExecutionId,
  id,
  type LoginId,
  ok,
  type Result,
  type ToolDefinition,
} from "@runvo/core";
import { addOwner, agent, makeWorld, pipeline, request, script, who } from "../runs/world.test";

function value<T>(result: Result<T>) {
  if (!result.ok) throw new Error(result.problems.map((item) => item.text).join(", "));
  return result.value;
}

async function scenario() {
  const answers = new Map<string, string>();
  const current = new Map<LoginId, string>();
  let networkFaults = 0;
  let brokenImage = false;
  let oldRunner = false;
  const currentChecks = new Set<ExecutionId>();
  let heldStop: Promise<void> | undefined;
  const world = makeWorld(
    () => "never",
    (runner) => ({
      launch: async (spec) => {
        if (oldRunner && spec.footer)
          return { admitted: false, why: "footer_unavailable", again: true };
        if (spec.toolCheck === "current" && brokenImage) {
          return {
            admitted: true,
            facts: {
              execution: spec.execution,
              state: "never_started",
              final: true,
              why: "No such image",
              log: "complete",
              result: "none",
              spool: "complete",
            },
          };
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
  const project = value(
    await projects["project.save"](who, { name: "Repo" }, request("project")),
  ).id;
  const login = value(
    await tools["tool.save"](who, { name: "work", projects: [], defaults: [] }, request("login")),
  );
  const select = (allowed: boolean) =>
    tools["tool.save"](
      who,
      {
        login,
        name: "work",
        projects: allowed ? [project] : [],
        defaults: allowed ? [project] : [],
      },
      request("access"),
    );
  const yaml = pipeline(
    script("one", "    tools: [{use: gh, login: work}]\n    network: [example.com]\n"),
  );
  const save = (text = yaml) =>
    pipelines["pipeline.save"](who, { project, yaml: text }, request("pipeline"));

  const until = async (done: () => boolean) =>
    expect(await world.pass(180, done, answerChecks)).toBe(true);

  function answerChecks() {
    for (const { spec, facts } of world.runner.executions.values()) {
      if (!spec.toolCheck || facts.state !== "running") continue;
      const tool = spec.tools[0];
      if (!tool?.id || !tool.folder) throw new Error("No login for the account check");
      const account =
        spec.toolCheck === "candidate"
          ? answers.get(tool.folder)
          : (current.get(tool.id) ?? "octocat");
      const error =
        spec.toolCheck === "current" && networkFaults > 0
          ? "network unreachable"
          : account === "expired"
            ? "HTTP 401"
            : account === "forbidden"
              ? "HTTP 403"
              : undefined;
      if (error === "network unreachable") networkFaults--;
      world.runner.say(
        spec.execution,
        error ??
          (account
            ? `${["octocat", "team.bot", "public-bot"].includes(account) ? 123 : 456}\t${account}`
            : ""),
        error ? "err" : "out",
      );
      world.runner.end(spec.execution, { success: !error });
    }
  }
  const row = (which = login) => world.store.read((tx) => tx.table("tool_logins").get(which));
  async function signIn(account: string, method: "device" | "token" = "device", which = login) {
    const { terminal } = value(
      await tools["tool.sign_in"](who, { login: which, method }, request("terminal")),
    );
    const execution = id<"execution">().parse(terminal);
    const folder = world.logins.terminals.get(execution)?.folder;
    if (!folder) throw new Error("No login folder");
    answers.set(folder, account);
    world.logins.signIn(execution, account);
    await until(() => row(which)?.signIn?.step === "accept" || row(which)?.signIn === undefined);
    if (row(which)?.folder && row(which)?.signIn === undefined) current.set(which, account);
    return execution;
  }
  world.boot(program);
  return {
    world,
    program,
    breakImage: (broken: boolean) => {
      brokenImage = broken;
    },
    useOldRunner: () => {
      oldRunner = true;
    },
    holdStop: (until: Promise<void>) => {
      heldStop = until;
    },
    tools,
    project,
    starts,
    runs,
    login,
    row,
    signIn,
    select,
    save,
    until,
    current: (name: string, which = login) => {
      current.set(which, name);
    },
    fault: () => {
      networkFaults++;
    },
  };
}

test("saving and starting check project access, and switching off stops a running step", async () => {
  const s = await scenario();
  expect(await s.save()).toMatchObject({
    ok: false,
    problems: [{ code: "not_allowed", at: { step: "one", field: "tools" } }],
  });
  expect((await s.select(true)).ok).toBe(true);
  const pipelineId = value(await s.save()).id;
  expect((await s.select(false)).ok).toBe(true);
  expect(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("denied")),
  ).toMatchObject({ ok: false, problems: [{ code: "not_allowed", at: { field: "tools" } }] });
  expect((await s.select(true)).ok).toBe(true);
  await s.signIn("octocat", "token");
  const { run } = value(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")),
  );
  if (!run) throw new Error("No run");
  await s.until(() => s.world.launched("one").length === 1);
  const execution = s.world.launched("one")[0]?.spec.execution;
  expect(value(await s.runs["run.get"](who, { id: run }, request("view"))).steps[0]?.tool).toEqual({
    name: "gh",
    login: "work",
  });
  expect((await s.tools["tool.switch_off"](who, { login: s.login }, request("off"))).ok).toBe(true);
  await s.until(() => s.world.rows().some((row) => row.id === execution && row.logOver));
  expect(s.world.facts(run).attempts[0]?.state).toBe("stopped");
  expect(s.row()?.enabled).toBe(false);
  expect(s.world.launched("one")).toHaveLength(1);
  expect(s.world.runner.asked).toContainEqual({
    request: "block",
    what: [{ login: s.login, version: 0, folder: "folder-1" }],
  });
});

test("a network fault retries, an account mismatch waits without a slot, and the same login wakes the step once", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save()).id;
  await s.signIn("octocat");
  s.fault();
  s.current("other-account");
  const { run } = value(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")),
  );
  if (!run) throw new Error("No run");
  const asks = () =>
    s.world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in", state: "open" }));
  await s.until(() => asks().length === 1);
  expect(s.world.rows().find((row) => row.run === run)?.slotAt).toBeUndefined();
  expect(s.world.launched("one")).toHaveLength(0);
  const checks = () =>
    [...s.world.runner.executions.values()].filter(({ spec }) => spec.toolCheck === "current");
  expect(checks()).toHaveLength(2);
  const candidate = await s.signIn("other-account");
  expect(s.row()?.signIn).toMatchObject({ step: "accept", account: "other-account" });
  value(
    await s.tools["tool.accept"](
      who,
      { login: s.login, candidate, accept: true },
      request("accept"),
    ),
  );
  await s.until(() => s.row()?.account === "other-account");
  expect(s.world.launched("one")).toHaveLength(0);
  expect(asks()).toHaveLength(1);
  const original = await s.signIn("octocat");
  value(
    await s.tools["tool.accept"](
      who,
      { login: s.login, candidate: original, accept: true },
      request("accept again"),
    ),
  );
  s.current("octocat");
  await s.until(() => s.world.launched("one").length === 1);
  expect(asks()).toEqual([]);
  expect(s.world.launched("one")[0]?.spec.tools).toMatchObject([
    { tool: "gh", id: s.login, folder: s.row()?.folder },
  ]);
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
  const cli = {
    ...who,
    entry: "cli",
    key: { id: "test-key", name: "Test", may: "read_and_run", projects: "all" },
  } as const;
  const trySignIn = (caller: Parameters<typeof door.handle>[0], tag: string) =>
    door.handle(caller, "tool.sign_in", { login: s.login, method: "device" }, request(tag));
  expect(
    await trySignIn({ caller: cli, listener: "local", address: "127.0.0.1" }, "cli"),
  ).toMatchObject({ ok: false, problems: [{ code: "not_allowed" }] });
  expect(
    await trySignIn({ caller: who, listener: "local", address: "127.0.0.1" }, "owner"),
  ).toMatchObject({ ok: true });
});

test("an agent step resolves the project default and keeps its separate agent login", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(
    await s.save(pipeline(agent("triage", "    tools: [gh]\n    network: [example.com]\n"))),
  ).id;
  await s.signIn("octocat");
  const { run } = value(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("agent")),
  );
  if (!run) throw new Error("No run");
  const worker = () =>
    [...s.world.runner.executions.values()].find(
      ({ spec }) => spec.run === run && spec.kind === "agent",
    );
  await s.until(() => worker() !== undefined);
  expect(worker()?.spec).toMatchObject({
    kind: "agent",
    login: { folder: "folder of before" },
    tools: [{ tool: "gh", id: s.login, folder: "folder-1" }],
  });
  expect(
    [...s.world.runner.executions.values()].filter(({ spec }) => spec.toolCheck === "current"),
  ).toHaveLength(1);
});

test("an expired login opens an Inbox request and the same account continues without confirmation", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save(pipeline(agent("one", "    tools: [gh]\n")))).id;
  await s.signIn("octocat");
  s.current("expired");
  const { run } = value(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("expired")),
  );
  if (!run) throw new Error("No run");
  const waiting = () =>
    s.world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in", state: "open" }));
  await s.until(() => waiting().length === 1);
  expect(waiting()[0]?.tool).toBe("gh");
  expect(
    value(await s.runs["run.get"](who, { id: run }, request("waiting view"))).steps[0]?.reason,
  ).toBe('Sign in to gh login "work" as octocat. Then this step starts.');
  const workers = () =>
    [...s.world.runner.executions.values()].filter(
      ({ spec }) => spec.run === run && spec.kind === "agent",
    );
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
  const { run } = value(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")),
  );
  if (!run) throw new Error("No run");
  await s.until(() =>
    s.world.rows().some(({ notStarted }) => !!notStarted?.includes("GitHub CLI image")),
  );
  expect(s.world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in" }))).toEqual([]);
  s.breakImage(false);
  await s.until(() => s.world.launched("one").length === 1);
  expect(s.world.launched("one")[0]?.spec.tools[0]?.folder).toBe(folder);
});

test("a different sign-in method is refused while the existing terminal is open", async () => {
  const s = await scenario();
  const open = (method: "device" | "token", tag: string) =>
    s.tools["tool.sign_in"](who, { login: s.login, method }, request(tag));
  const device = open("device", "device");
  expect(await open("token", "concurrent token")).toMatchObject({
    ok: false,
    problems: [{ code: "changed_meanwhile" }],
  });
  const first = value(await device);
  expect(value(await open("device", "resume device"))).toEqual(first);
  expect(await open("token", "token")).toMatchObject({
    ok: false,
    problems: [{ code: "changed_meanwhile" }],
  });
  await s.signIn("octocat");
  expect(value(await open("token", "token after device")).terminal).not.toBe(first.terminal);
});

test.each(["stop_everything", "switch_off"])(
  "%s stops the account check before the step starts",
  async (action) => {
    const s = await scenario();
    value(await s.select(true));
    const pipelineId = value(await s.save()).id;
    await s.signIn("octocat");
    const { run } = value(
      await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")),
    );
    if (!run) throw new Error("No run");
    const check = () =>
      [...s.world.runner.executions.values()].find(({ spec }) => spec.toolCheck === "current");
    expect(await s.world.pass(180, () => check()?.facts.state === "running")).toBe(true);
    const { system } = s.program.services;
    const status = async () =>
      value(await system["system.status"](who, {}, request("status"))).stopping;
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
  },
);

test("a server restart during sign-in and then during an account check uses each helper once", async () => {
  const s = await scenario();
  value(await s.select(true));
  const pipelineId = value(await s.save()).id;

  const { terminal } = value(
    await s.tools["tool.sign_in"](who, { login: s.login, method: "device" }, request("terminal")),
  );
  s.program.dead = true;
  const resumed = s.world.live();
  s.world.boot(resumed);
  expect(
    value(
      await resumed.services.tools["tool.sign_in"](
        who,
        { login: s.login, method: "device" },
        request("resume"),
      ),
    ).terminal,
  ).toBe(terminal);
  s.world.logins.signIn(id<"execution">().parse(terminal), "octocat");
  expect(await s.world.pass(180, () => s.row()?.signIn?.step === "asking")).toBe(true);
  const candidate = s.row()?.signIn?.check;
  if (!candidate) throw new Error("No candidate check");
  expect(
    await s.world.pass(
      180,
      () => s.world.runner.executions.get(candidate)?.facts.state === "running",
    ),
  ).toBe(true);
  s.world.runner.say(candidate, "123\toctocat");
  s.world.runner.end(candidate, { success: true });
  await s.until(() => s.row()?.enabled === true);

  const { run } = value(
    await resumed.services.starts["start.now"](
      who,
      { pipeline: pipelineId, inputs: {} },
      request("start"),
    ),
  );
  if (!run) throw new Error("No run");
  const checks = () =>
    [...s.world.runner.executions.values()].filter(({ spec }) => spec.toolCheck === "current");
  expect(await s.world.pass(180, () => checks()[0]?.facts.state === "running")).toBe(true);
  resumed.dead = true;
  s.world.boot(s.world.live());
  await s.until(() => s.world.launched("one").length === 1);
  expect(checks()).toHaveLength(1);
  expect(s.world.launched("one")).toHaveLength(1);
});

test("GitLab sign-in is token only, and the account number belongs to its immutable host", async () => {
  const s = await scenario();
  value(await s.select(true));
  const access = { projects: [s.project], defaults: [s.project] };
  const save = (host?: string) =>
    s.tools["tool.save"](
      who,
      { tool: "glab", host, name: "work", ...access },
      request(host ?? "public GitLab"),
    );
  expect(
    await s.tools["tool.save"](
      who,
      { tool: "gh", host: "gitlab.com", name: "work", ...access },
      request("GitHub host"),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ text: "GitHub logins do not accept a host.", at: { field: "host" } }],
  });
  for (const host of [
    "https://gitlab.example.org",
    "gitlab.example.org/path",
    "user@gitlab.example.org",
    "127.0.0.1",
    "gitlab.internal",
    "gitlab",
    "gitlab.example.org:0",
    "gitlab.example.org\n",
    "gitlab.example.org:8443 ",
  ]) {
    expect(await save(host)).toMatchObject({ ok: false, problems: [{ at: { field: "host" } }] });
  }
  const login = value(await save("GitLab.Example.org:8443"));
  const publicLogin = value(
    await s.tools["tool.save"](who, { tool: "glab", name: "public", ...access }, request("public")),
  );
  expect(s.row(login)?.host).toBe("gitlab.example.org:8443");
  expect(s.row(publicLogin)?.host).toBe("gitlab.com");
  expect(s.row(login)?.defaults).toEqual([]);
  expect(s.row(s.login)?.defaults).toEqual([s.project]);
  expect(
    await s.tools["tool.save"](
      who,
      { login, host: "gitlab.com", name: "work", ...access },
      request("host change"),
    ),
  ).toMatchObject({ ok: false, problems: [{ at: { field: "host" } }] });
  expect(
    await s.tools["tool.sign_in"](who, { login, method: "device" }, request("device")),
  ).toMatchObject({ ok: false, problems: [{ text: "Paste a token to sign in to GitLab." }] });
  expect(s.world.logins.terminals.size).toBe(0);
  await s.signIn("team.bot", "token", login);
  await s.signIn("public-bot", "token", publicLogin);
  const checks = [...s.world.runner.executions.values()]
    .filter(({ spec }) => spec.toolCheck === "candidate")
    .map(({ spec }) => spec);
  expect(checks.map(({ hosts, tools }) => [hosts, tools[0]?.host])).toEqual([
    [["gitlab.example.org:8443"], "gitlab.example.org:8443"],
    [["gitlab.com"], "gitlab.com"],
  ]);
  expect(s.world.store.read((tx) => tx.table("tool_accounts").find())).toEqual(
    expect.arrayContaining([
      { id: "glab/gitlab.com/123", host: "gitlab.com", account: "public-bot" },
      {
        id: "glab/gitlab.example.org:8443/123",
        host: "gitlab.example.org:8443",
        account: "team.bot",
      },
    ]),
  );
  expect((await s.save(pipeline(script("one", "    tools: [glab]\n")))).ok).toBe(true);
});

test("a step with both tools waits for the right GitLab account and checks both before starting", async () => {
  const s = await scenario();
  value(await s.select(true));
  const login = value(
    await s.tools["tool.save"](
      who,
      { tool: "glab", name: "work", projects: [s.project], defaults: [] },
      request("GitLab"),
    ),
  );
  const pipelineId = value(
    await s.save(pipeline(script("one", "    tools: [gh, {use: glab, login: work}]\n"))),
  ).id;
  await s.signIn("octocat");
  const { run } = value(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")),
  );
  if (!run) throw new Error("No run");
  const waiting = () =>
    s.world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in", state: "open" }));
  await s.until(() => waiting()[0]?.tool === "glab");
  expect(waiting()[0]?.text).toBe('Sign in to glab login "work". Then this step starts.');
  expect(s.world.launched("one")).toEqual([]);
  await s.signIn("forbidden", "token", login);
  expect(s.row(login)).toMatchObject({
    problem: "GitLab did not confirm this sign-in. Open it again.",
  });
  await s.signIn("team.bot", "token", login);
  s.current("forbidden", login);
  const refused = () =>
    s.world
      .rows()
      .find(
        (row) =>
          row.run === run &&
          row.tools?.some(
            (tool) =>
              tool.tool === "glab" &&
              tool.failedFolder &&
              tool.failedFolder === s.row(login)?.folder,
          ),
      );
  await s.until(() => refused() !== undefined);
  expect(refused()?.notStarted).toBe(
    'Sign in to glab login "work" as team.bot. Then this step starts.',
  );
  await s.signIn("team.bot", "token", login);
  s.current("different-account", login);
  await s.until(() => refused() !== undefined);
  expect(s.world.rows().find((row) => row.run === run)?.slotAt).toBeUndefined();
  expect(s.world.launched("one")).toEqual([]);
  s.current("different-account");
  await s.signIn("team.bot", "token", login);
  await s.until(() => waiting()[0]?.tool === "gh");
  expect(s.world.launched("one")).toEqual([]);
  await s.signIn("octocat");
  await s.until(() => s.world.launched("one").length === 1);
  const step = s.world.launched("one")[0]?.spec;
  expect(step?.tools).toMatchObject([
    { tool: "gh", id: s.login, folder: s.row()?.folder },
    { tool: "glab", id: login, folder: s.row(login)?.folder, host: "gitlab.com" },
  ]);
  if (!step) throw new Error("No launch");
  const sample = "glpat-" + "example_123-part.456";
  s.world.runner.say(step.execution, sample.slice(0, 4));
  s.world.runner.say(step.execution, sample.slice(4, 17));
  s.world.runner.say(step.execution, sample.slice(17));
  s.world.runner.end(step.execution, { success: true, output: sample });
  await s.until(() => s.world.facts(run).state === "succeeded");
  expect(
    s.world.logs
      .lines(step.execution)
      .slice(-3)
      .map(({ text }) => text)
      .join(""),
  ).toBe("*".repeat(sample.length));
  expect(s.world.facts(run).attempts[0]?.output).toBe("*".repeat(sample.length));
  expect(waiting()).toEqual([]);
});

test("a first ready login offers the footer once and only the owner can approve it", async () => {
  const s = await scenario();
  const { projects, door, system } = s.program.services;
  const view = async () =>
    value(await projects["project.list"](who, {}, request("list"))).find(
      ({ id }) => id === s.project,
    );
  await s.select(true);
  expect((await view())?.footer).toBeUndefined();
  expect((await view())?.footerHint).toBeUndefined();
  await s.signIn("octocat");
  expect((await view())?.footerHint).toBe(true);
  s.world.store.change((tx) => {
    const project = tx.table("projects").get(s.project);
    if (!project) throw new Error("Missing project");
    tx.table("projects").replace(project, { ...project, footerHint: undefined });
  });
  expect((await view())?.footerHint).toBe(true);
  value(await projects["project.footer.dismiss"](who, { project: s.project }, request("dismiss")));
  await s.signIn("octocat");
  expect((await view())?.footerHint).toBeUndefined();
  expect((await view())?.footer).toBeUndefined();

  const policy = {
    template: "Runvo · {pipeline} · {step} · {run}",
    comments: true,
    descriptions: false,
  };
  const cli = {
    ...who,
    entry: "cli",
    key: { id: "test-key", name: "Test", may: "read_and_run", projects: "all" },
  } as const;
  const approve = (caller: typeof who, tag: string, template = policy.template) =>
    door.handle(
      { caller, listener: "local", address: "127.0.0.1" },
      "project.footer.save",
      { project: s.project, ...policy, template },
      request(tag),
    );
  expect(await approve(cli, "cli")).toMatchObject({
    ok: false,
    problems: [{ code: "not_allowed" }],
  });
  expect(await approve(who, "bad", "Runvo\n{run}")).toMatchObject({
    ok: false,
    problems: [{ code: "invalid" }],
  });
  expect((await view())?.footer).toBeUndefined();
  expect(value(await approve(who, "approved"))).toEqual(policy);
  expect((await view())?.footer).toEqual(policy);
  expect(value(await system["system.audit"](who, {}, request("audit"))).items).toContainEqual(
    expect.objectContaining({ action: "project.footer.save", about: s.project, who: "Owner" }),
  );
});

test("a run uses the project approval at each step start", async () => {
  const s = await scenario();
  value(await s.select(true));
  await s.signIn("octocat");
  const withTool = (step: string) => script(step, "    tools: [{use: gh, login: work}]\n");
  const pipelineId = value(
    await s.save(pipeline(withTool("one"), withTool("two"), withTool("three"))),
  ).id;
  const { run } = value(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")),
  );
  if (!run) throw new Error("Missing run");
  await s.until(() => s.world.launched("one").length === 1);
  const first = s.world.launched("one")[0]?.spec;
  if (!first) throw new Error("Missing first step");
  expect(first.footer).toBeUndefined();
  const save = (comments: boolean, descriptions: boolean) =>
    s.program.services.projects["project.footer.save"](
      who,
      {
        project: s.project,
        template: "Runvo · {pipeline} · {step} · {run}",
        comments,
        descriptions,
      },
      request("approve"),
    );
  value(await save(true, false));
  s.world.runner.end(first.execution, { success: true });
  await s.until(() => s.world.launched("two").length === 1);
  const second = s.world.launched("two")[0]?.spec;
  if (!second) throw new Error("Missing second step");
  value(await save(false, true));
  expect(second.footer).toMatchObject({
    line: `Runvo · Build · two · ${run}`,
    comments: true,
    descriptions: false,
  });
  s.world.runner.end(second.execution, { success: true });
  await s.until(() => s.world.launched("three").length === 1);
  expect(s.world.launched("three")[0]?.spec.footer).toMatchObject({
    line: `Runvo · Build · three · ${run}`,
    comments: false,
    descriptions: true,
  });
});

test("turning off the footer lets a waiting step start on an older runner", async () => {
  const s = await scenario();
  value(await s.select(true));
  await s.signIn("octocat");
  s.useOldRunner();
  const save = (comments: boolean) =>
    s.program.services.projects["project.footer.save"](
      who,
      { project: s.project, template: "Runvo {run}", comments, descriptions: false },
      request(comments ? "approve" : "disable"),
    );
  value(await save(true));
  const pipelineId = value(await s.save()).id;
  const { run } = value(
    await s.starts["start.now"](who, { pipeline: pipelineId, inputs: {} }, request("start")),
  );
  await s.until(() =>
    s.world
      .rows()
      .some(
        (row) =>
          row.run === run && row.notStarted === "Update the Runvo runner to use project footers.",
      ),
  );
  value(await save(false));
  s.world.clock.pass(60_000);
  await s.until(() => s.world.launched("one").length === 1);
  expect(s.world.launched("one")[0]?.spec.footer).toBeUndefined();
});

const customTool = {
  id: "probe",
  image: "registry.example.org/probe:1",
  commands: ["probe"],
  hosts: ["api.example.org"],
};

const customDigest = (digit: string) => `registry.example.org/probe@sha256:${digit.repeat(64)}`;

test("the owner approves a checked digest, and a running script keeps its digest during a tool update", async () => {
  let digest = customDigest("a");
  const pulls: { name: string; kind?: "tool" | string[] }[] = [];
  const world = makeWorld(
    () => "never",
    (runner) => ({
      prepare_image: (name, kind) => {
        pulls.push({ name, kind });
        return Array.isArray(kind)
          ? Promise.resolve(ok({ digest, user: "", volumes: [] }))
          : runner.prepare_image(name, kind);
      },
    }),
  );
  const program = world.live();
  addOwner(world);
  world.boot(program);
  const { tools, pipelines, projects, starts, system } = program.services;
  value(await system["system.save_settings"](who, { maxScripts: 2 }, request("two slots")));
  const project = value(
    await projects["project.save"](who, { name: "Custom tool project" }, request("project")),
  ).id;
  const yaml = pipeline(script("one", "    tools: [probe]\n    network: [pipeline.example.org]\n"));
  const save = () => pipelines["pipeline.save"](who, { project, yaml }, request("save"));
  const add = async () => value(await tools["tool.prepare"](who, customTool, request("prepare")));
  expect(await save()).toMatchObject({
    ok: false,
    problems: [{ text: 'There is no tool named "probe".' }],
  });
  expect(
    (await tools["tool.prepare"](who, { ...customTool, id: "gh" }, request("built-in"))).ok,
  ).toBe(false);
  const first = await add();
  expect(first).toMatchObject({ digest: customDigest("a") });
  expect(pulls).toContainEqual({ name: customTool.image, kind: ["probe"] });
  expect(value(await tools["tool.definitions"](who, {}, request("read")))).toEqual([]);
  value(
    await tools["tool.install"](who, { tool: "probe", ticket: first.ticket }, request("install")),
  );
  const saved = value(await save()).id;
  const start = () =>
    starts["start.now"](who, { pipeline: saved, inputs: {} }, request(world.clock.newId()));
  const run = value(await start()).run;
  expect(
    await world.pass(120, () => !!world.launched("one").find(({ spec }) => spec.run === run)),
  ).toBe(true);
  const old = world.launched("one").find(({ spec }) => spec.run === run);
  expect(old?.spec.tools).toMatchObject([
    { tool: "probe", definition: { digest: customDigest("a"), hosts: customTool.hosts } },
  ]);
  expect(old?.spec.tools[0]?.folder).toBeUndefined();
  expect(old?.spec.footer).toBeUndefined();
  digest = customDigest("b");
  const second = await add();
  expect(second).toMatchObject({ previous: customDigest("a"), digest: customDigest("b") });
  expect(value(await tools["tool.definitions"](who, {}, request("read")))[0]?.digest).toBe(
    customDigest("a"),
  );
  expect(
    await tools["tool.install"](who, { tool: "probe", ticket: first.ticket }, request("stale")),
  ).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
  value(
    await tools["tool.install"](who, { tool: "probe", ticket: second.ticket }, request("update")),
  );
  const later = value(await start()).run;
  expect(
    await world.pass(120, () => !!world.launched("one").find(({ spec }) => spec.run === later)),
  ).toBe(true);
  expect(
    world.launched("one").find(({ spec }) => spec.run === later)?.spec.tools[0]?.definition?.digest,
  ).toBe(customDigest("b"));
  expect(old?.spec.tools[0]?.definition?.digest).toBe(customDigest("a"));
  const queued = value(await start()).run;
  expect(
    await world.pass(120, () =>
      world.rows().some((entry) => entry.run === queued && entry.waitReason),
    ),
  ).toBe(true);
  const hosts = ["new.example.org"];
  const settings = value(
    await tools["tool.prepare"](who, { ...customTool, hosts }, request("check hosts")),
  );
  expect(settings.previous).toBe(settings.digest);
  value(
    await tools["tool.install"](
      who,
      { tool: "probe", ticket: settings.ticket },
      request("approve hosts"),
    ),
  );
  if (!old) throw new Error("Missing first step.");
  world.runner.end(old.spec.execution, { success: true });
  expect(
    await world.pass(120, () => !!world.launched("one").find(({ spec }) => spec.run === queued)),
  ).toBe(true);
  expect(
    world.launched("one").find(({ spec }) => spec.run === queued)?.spec.tools[0]?.definition?.hosts,
  ).toEqual(hosts);
  value(
    await pipelines["pipeline.save"](
      who,
      { id: saved, basedOn: 1, project, yaml: pipeline(script("plain")) },
      request("remove tool from current version"),
    ),
  );
  expect(await tools["tool.remove"](who, { tool: "probe" }, request("in-use"))).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("Build") }],
  });
  value(
    await pipelines["pipeline.save"](
      who,
      { id: saved, basedOn: 2, project, yaml },
      request("restore pipeline"),
    ),
  );
  value(await tools["tool.enable"](who, { tool: "probe", enabled: false }, request("off")));
  expect(await start()).toMatchObject({
    ok: false,
    problems: [{ text: 'The tool "probe" is switched off.' }],
  });
  if (!run || !later || !queued) throw new Error("The runs did not start.");
  for (const { spec, facts } of world.launched("one"))
    if (facts.state === "running") world.runner.end(spec.execution, { success: true });
  expect(
    await world.pass(120, () =>
      [run, later, queued].every((id) => world.facts(id).state === "succeeded"),
    ),
  ).toBe(true);
  value(await pipelines["pipeline.delete"](who, { id: saved }, request("delete pipeline")));
  value(await tools["tool.remove"](who, { tool: "probe" }, request("remove")));
  expect(value(await tools["tool.names"](who, {}, request("names")))).toEqual(["gh", "glab"]);
  expect(
    world.store.read((tx) =>
      tx
        .table("audit")
        .find()
        .filter(({ about }) => about === "probe")
        .map(({ action }) => action)
        .reverse(),
    ),
  ).toEqual([
    "tool.prepare",
    "tool.install",
    "tool.prepare",
    "tool.install",
    "tool.prepare",
    "tool.install",
    "tool.remove",
    "tool.enable",
    "tool.remove",
  ]);
});

test("custom sign-in shows the account before accepting, then checks a renewing login after the step", async () => {
  let refusal = false;
  let holder: ExecutionId | undefined;
  let busyOnLaunch = false;
  const world = makeWorld(
    () => "never",
    (runner) => ({
      launch: async (spec) => {
        if (spec.toolCheckAfter && refusal)
          return { admitted: false, why: "disk_full", again: true };
        if (holder && spec.tools.length && !spec.toolCheckAfter) {
          if (!spec.toolCheck || !busyOnLaunch) {
            busyOnLaunch = false;
            return { admitted: false, why: "tool_busy", again: true, holder };
          }
        }
        return runner.launch(spec);
      },
    }),
  );
  const program = world.live();
  addOwner(world);
  world.boot(program);
  const { tools, pipelines, projects, starts, system, runs } = program.services;
  const project = value(
    await projects["project.save"](who, { name: "Custom login project" }, request("project")),
  ).id;
  const definition: ToolDefinition = {
    ...customTool,
    login: {
      command: ["probe", "login"],
      account: ["probe", "whoami"],
      location: { variable: "PROBE_CONFIG_DIR" },
      renews: true,
      hosts: ["login.example.org"],
    },
  };
  const { ticket } = value(await tools["tool.prepare"](who, definition, request("prepare")));
  value(await tools["tool.install"](who, { tool: "probe", ticket }, request("install")));
  const login = value(
    await tools["tool.save"](
      who,
      { tool: "probe", name: "work", projects: [project], defaults: [project] },
      request("login"),
    ),
  );
  const personal = value(
    await tools["tool.save"](
      who,
      { tool: "probe", name: "personal", projects: [], defaults: [] },
      request("personal"),
    ),
  );
  expect(personal).not.toBe(login);
  const read = async () =>
    value(await tools["tool.list"](who, {}, request("view"))).find(({ id }) => id === login);
  const terminal = id<"execution">().parse(
    value(await tools["tool.sign_in"](who, { login, method: "device" }, request("terminal")))
      .terminal,
  );
  world.logins.signIn(terminal, "work-user");
  let account = "work-user";
  let networkFailures = 1;
  const row = () => world.store.read((tx) => tx.table("tool_logins").get(login));
  const checks = () => [...world.runner.executions.values()].filter(({ spec }) => spec.toolCheck);
  const advance = async (done: () => boolean) =>
    expect(
      await world.pass(180, done, () => {
        for (const { spec, facts } of checks()) {
          if (facts.state !== "running") continue;
          const success = networkFailures-- <= 0;
          world.runner.say(
            spec.execution,
            success ? account : "network unreachable",
            success ? "out" : "err",
          );
          world.runner.end(spec.execution, { success });
        }
      }),
    ).toBe(true);
  await advance(() => row()?.signIn?.step === "accept");
  expect(await read()).toMatchObject({
    ready: false,
    otherAccount: { account, candidate: terminal },
  });
  expect(world.store.read((tx) => tx.table("tool_accounts").find())).toEqual([]);
  value(
    await tools["tool.accept"](
      who,
      { login, accept: true, candidate: terminal },
      request("accept"),
    ),
  );
  await advance(() => !!row()?.folder);
  expect(world.store.read((tx) => tx.table("projects").get(project)?.footerHint)).toBeUndefined();
  value(await tools["tool.test"](who, { login }, request("test")));
  await advance(() => row()?.problem === "probe confirmed this login.");
  // An own tool can't say that a login has ended. After a while the owner is asked, and a good test
  // lets the step go on.
  const asking = value(
    await pipelines["pipeline.save"](
      who,
      { project, yaml: pipeline(script("ended", "    tools: [{use: probe, login: work}]\n")) },
      request("save ended"),
    ),
  ).id;
  networkFailures = Number.POSITIVE_INFINITY;
  value(await tools["tool.test"](who, { login }, request("test ended")));
  await advance(() => row()?.problem?.includes("sign in again if it has ended") === true);
  const ended = value(
    await starts["start.now"](who, { pipeline: asking, inputs: {} }, request("start ended")),
  ).run;
  const asked = () =>
    world.store.read(
      (tx) => tx.table("asks").find({ run: ended, kind: "sign_in", state: "open" }).length,
    );
  await advance(() =>
    world
      .rows()
      .some((entry) => entry.run === ended && entry.notStarted?.includes("Runvo will try again")),
  );
  expect(asked()).toBe(0);
  world.clock.pass(2 * 60_000);
  await advance(() => asked() === 1);
  networkFailures = 0;
  value(await tools["tool.test"](who, { login }, request("test back")));
  await advance(() => world.launched("ended").length === 1);
  expect(asked()).toBe(0);
  world.runner.end(world.launched("ended")[0]?.spec.execution ?? terminal, { success: true });
  await advance(() => world.rows().some((entry) => entry.run === ended && entry.cleaned));

  const yaml = pipeline(script("one", "    tools: [{use: probe, login: work}]\n"));
  const saved = value(await pipelines["pipeline.save"](who, { project, yaml }, request("save"))).id;
  value(await system["system.save_settings"](who, { maxScripts: 2 }, request("two slots")));
  const run = value(
    await starts["start.now"](who, { pipeline: saved, inputs: {} }, request("start")),
  ).run;
  networkFailures = 1;
  await advance(() => !!world.launched("one").find(({ spec }) => spec.run === run));
  const step = world.launched("one").find(({ spec }) => spec.run === run)?.spec;
  if (!step) throw new Error("The script did not start.");
  expect(step.tools).toMatchObject([
    { tool: "probe", id: login, folder: row()?.folder, definition: { login: { renews: true } } },
  ]);
  holder = step.execution;
  busyOnLaunch = true;
  const busy = value(
    await starts["start.now"](who, { pipeline: saved, inputs: {} }, request("busy")),
  ).run;
  await advance(() =>
    world
      .rows()
      .some(
        (entry) =>
          entry.run === busy && entry.notStarted?.includes("Waiting for another execution"),
      ),
  );
  const plain = value(
    await pipelines["pipeline.save"](
      who,
      { project, yaml: pipeline(script("plain")) },
      request("save plain"),
    ),
  ).id;
  value(await starts["start.now"](who, { pipeline: plain, inputs: {} }, request("start plain")));
  await advance(() => world.launched("plain").length === 1);
  value(await tools["tool.test"](who, { login }, request("test busy login")));
  await advance(() => row()?.problem?.includes("login is in use") === true);
  world.clock.pass(600_001);
  await advance(() =>
    world
      .rows()
      .some(
        (entry) => entry.run === busy && entry.notStarted?.includes('step "one" in run ' + run),
      ),
  );
  expect(
    world.store.read((tx) =>
      tx.table("asks").find({ run: busy, kind: "tool_busy", state: "open" }),
    ),
  ).toHaveLength(1);
  holder = undefined;
  refusal = true;
  world.runner.end(step.execution, { success: true });
  await advance(() => row()?.problem?.includes("checking this login after") === true);
  expect(row()).toMatchObject({ enabled: true, folder: step.tools[0]?.folder });
  refusal = false;
  networkFailures = 1;
  await advance(
    () =>
      checks().filter(
        ({ spec, facts }) => spec.toolCheckAfter === step.execution && facts.state === "over",
      ).length >= 2,
  );
  await advance(() => world.rows().some((entry) => entry.id === step.execution && entry.cleaned));
  expect(row()).toMatchObject({ enabled: true, folder: step.tools[0]?.folder });
  await advance(() => !!world.launched("one").find(({ spec }) => spec.run === busy));
  expect(
    world.store.read((tx) =>
      tx.table("asks").find({ run: busy, kind: "tool_busy", state: "open" }),
    ),
  ).toHaveLength(0);
  const renewed = world.launched("one").find(({ spec }) => spec.run === busy)?.spec;
  if (!renewed || !busy) throw new Error("The waiting script did not start.");
  account = "different-account";
  value(
    await runs["run.press"](
      who,
      { id: busy, button: "stop_step", step: "one", basis: String(world.facts(busy).basis) },
      request("stop renewing step"),
    ),
  );
  await advance(() => row()?.enabled === false);
  expect(checks().some(({ spec }) => spec.toolCheckAfter === renewed.execution)).toBe(true);
  expect(await read()).toMatchObject({
    ready: false,
    problem: expect.stringContaining("after it was used"),
  });
  const waitingRun = value(
    await starts["start.now"](who, { pipeline: saved, inputs: {} }, request("signed out")),
  ).run;
  await advance(
    () =>
      world.store.read(
        (tx) => tx.table("asks").find({ run: waitingRun, kind: "sign_in", state: "open" }).length,
      ) === 1,
  );
});

test("Stop everything tracks a pending image check and discards its late approval", async () => {
  const pulled =
    Promise.withResolvers<Result<{ digest: string; user: string; volumes: string[] }>>();
  const fence = Promise.withResolvers<void>();
  let checking: ExecutionId | undefined;
  const world = makeWorld(
    () => "never",
    (runner) => ({
      prepare_image: (name, kind, execution) => {
        if (!Array.isArray(kind)) return runner.prepare_image(name, kind);
        checking = execution;
        return pulled.promise;
      },
      stop: async (execution, reason) => {
        if (checking === execution) await fence.promise;
        return runner.stop(execution, reason);
      },
    }),
  );
  const program = world.live();
  addOwner(world);
  world.boot(program);
  const { tools, system } = program.services;
  const check = tools["tool.prepare"](who, customTool, request("check image"));
  const status = async () =>
    value(await system["system.status"](who, {}, request("status"))).stopping;
  expect(checking).toBeDefined();
  value(await system["system.stop_everything"](who, {}, request("stop")));
  expect(await status()).toMatchObject({ left: 1, done: false });
  fence.resolve();
  expect(
    await world.pass(120, () => world.runner.asked.some(({ request }) => request === "stop")),
  ).toBe(true);
  pulled.resolve(ok({ digest: customDigest("a"), user: "", volumes: [] }));
  expect(await check).toMatchObject({
    ok: false,
    problems: [{ text: "The image check was stopped." }],
  });
  await world.pass(20, () => false);
  expect(await status()).toMatchObject({ left: 0, done: true });
});
