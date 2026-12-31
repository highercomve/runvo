import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CSRF_HEADER, OPERATION_HEADER } from "@runvo/api";
import { id, type ProjectId } from "@runvo/core";
import {
  askIdOf,
  fakeAgent,
  fakeAgents,
  fakeBackend,
  fakeClock,
  fakeFiles,
  fakeLogins,
  fakeLogs,
  fakeStore,
  fakeVault,
} from "@runvo/fakes";
import { makeServices } from "@runvo/services";
import { serve } from "./web";

test("an agent manages a project, schedule, run and conversation over MCP on the private listener", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runvo-mcp-server-"));
  const store = fakeStore();
  const clock = fakeClock();
  const runner = fakeBackend();
  const files = fakeFiles();
  const logs = fakeLogs();
  const logins = fakeLogins(runner, clock);
  const backend = new Proxy(runner, {
    get: (target, name) => Reflect.get(logins.requests, name) ?? Reflect.get(target, name),
  });
  const login = id<"login">().parse(clock.newId());
  logins.current.set(login, "agent folder");
  const main = id<"login">().parse(clock.newId());
  logins.current.set(main, "main agent folder");
  store.change((tx) => {
    tx.table("logins").add({
      id: login,
      agent: "claude",
      folder: "agent folder",
      account: "Owner",
    });
    tx.table("logins").add({
      id: main,
      agent: "claude",
      folder: "main agent folder",
      account: "Owner",
      main: true,
      models: [{ id: "model", name: "Model" }],
      modelsAt: clock.now(),
    });
  });
  const question = "Who should we greet?";
  const agent = fakeAgent(runner, (heard) =>
    heard.length === 1 ? { asks: [question] } : { says: "Thank you." },
  );
  const vault = fakeVault();
  const services = makeServices({
    store,
    clock,
    backend,
    files,
    logs,
    vault,
    agents: fakeAgents,
    webhooks: { valid: async () => true, send: async () => 204 },
  });
  const address = "http://127.0.0.1";
  const server = await serve(
    { store, clock, backend, services, files, pages: dir },
    { listener: "private", address, port: 0, hostname: "127.0.0.1" },
  );
  const url = `${address}:${server.port}`;
  const setup = await services.people.open(
    {
      code: services.people.setUpCode() ?? "",
      name: "Owner",
      password: "integration test password",
    },
    "private",
    "local",
  );
  if (!setup.ok) throw new Error("Setup failed.");
  const session = setup.value.cookie;
  const owner = store.read((tx) => tx.table("users").find()[0]?.id);
  if (!owner) throw new Error("No owner.");
  const page = {
    caller: { entry: "app" as const, actor: { user: owner } },
    listener: "private" as const,
    address,
    session,
  };
  const makeKey = async (
    name: string,
    projects: "all" | ProjectId[],
    may: "read" | "use_everything" = "use_everything",
  ) => {
    const made = await services.door.handle(
      page,
      "person.make_key",
      { name, may, projects },
      id<"request">().parse(clock.newId()),
    );
    if (!made.ok) throw new Error("Could not make a key.");
    return made.value.key;
  };
  const key = await makeKey("MCP story", "all");
  const config = join(dir, "credentials.json");
  await Bun.write(config, JSON.stringify({ address: url, key }), { mode: 0o600 });
  const cli = Bun.spawn([process.execPath, join(import.meta.dir, "../../cli/src/main.ts"), "mcp"], {
    env: { ...process.env, RUNVO_CONFIG_DIR: dir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = cli.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let reply = "";
  let seq = 0;
  async function rpc(method: string, params: object) {
    cli.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params })}\n`);
    cli.stdin.flush();
    while (!reply.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("The MCP process ended before it replied.");
      reply += chunk.value;
    }
    const end = reply.indexOf("\n");
    const message = reply.slice(0, end);
    reply = reply.slice(end + 1);
    expect(Buffer.byteLength(message)).toBeLessThan(50_000);
    return JSON.parse(message).result;
  }
  const result = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
  async function call(name: string, args: object) {
    const reply = await result(name, args);
    if (reply.isError) throw new Error(reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  }

  const read = (operation: string, input: object = {}, offset?: number) =>
    call("read", { operation, input, offset });

  const change = (operation: string, input: object = {}, extra: object = {}) =>
    call("change", { operation, input, ...extra });

  const reject = async (operation: string, input: object, text: string, extra: object = {}) => {
    const reply = await result("change", { operation, input, ...extra });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain(text);
  };

  const post = async (as: string, operation: string, input: object, confirm?: string) =>
    (
      await fetch(`${url}/api/${operation}`, {
        method: "POST",
        headers: { authorization: `Bearer ${as}`, [OPERATION_HEADER]: "1", [CSRF_HEADER]: "" },
        body: JSON.stringify({ input, confirm, request: clock.newId() }),
      })
    ).json();
  try {
    expect((await rpc("initialize", { protocolVersion: "2025-11-25" })).instructions).toContain(
      "find_operations",
    );
    expect((await call("find_operations", { words: "schedule" })).items).toContainEqual(
      expect.objectContaining({ name: "trigger.save", kind: "change" }),
    );
    expect(
      (await call("describe_operation", { operation: "pipeline.save" })).inputSchema.properties
        .basedOn.description,
    ).toContain("Version");
    const requestId = clock.newId();
    const project = await change("project.save", { name: "From MCP" }, { requestId });
    expect(await change("project.save", { name: "From MCP" }, { requestId })).toEqual(project);
    const destination = {
      mode: "save",
      project: id<"project">().parse(project.id),
      name: "REPOSITORY_TOKEN",
    } as const;
    const secretRequest = {
      requestId: clock.newId(),
      purpose: "Use the repository API",
      destination,
      fields: [{ name: "TOKEN", label: "Token", secret: true, optional: false }],
    };
    const secretAnswer = call("request_secret", secretRequest);
    let card: string | undefined;
    for (let i = 0; i < 100 && !card; i++) {
      card = store.read((tx) => tx.table("chat_secrets").find()[0]?.id);
      if (!card) await Bun.sleep(20);
    }
    if (!card) throw new Error("MCP did not open the secret card.");
    const secretMarker = crypto.randomUUID();
    const saved = await services.door.handle(
      page,
      "chat.secret_answer",
      { id: card, decision: "give", destination, values: [secretMarker] },
      id<"request">().parse(clock.newId()),
    );
    expect(saved).toEqual({ ok: true, value: null });
    expect(await secretAnswer).toEqual({ name: "REPOSITORY_TOKEN" });
    expect(await call("request_secret", secretRequest)).toEqual({ name: "REPOSITORY_TOKEN" });
    expect(await call("get_secret_request", { id: card })).toEqual({ name: "REPOSITORY_TOKEN" });
    expect(store.read((tx) => tx.table("chat_secrets").find())).toHaveLength(1);
    expect(JSON.stringify(store.everything()).includes(secretMarker)).toBe(false);
    const savedToken = store.read(
      (tx) => tx.table("secrets").find({ name: "REPOSITORY_TOKEN" })[0],
    );
    if (!savedToken) throw new Error("Missing saved credential.");
    expect(
      (
        await services.connections["secret.delete"](
          page.caller,
          { id: savedToken.id },
          id<"request">().parse(clock.newId()),
        )
      ).ok,
    ).toBe(true);
    expect((await read("project.list")).map(({ name }: { name: string }) => name)).toEqual([
      "From MCP",
    ]);
    const cliProcess = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../../cli/src/main.ts"), "call", "project.list"],
      {
        env: { ...process.env, RUNVO_CONFIG_DIR: dir },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const cliCall = await new Response(cliProcess.stdout).json();
    expect(await cliProcess.exited).toBe(0);
    expect(cliCall).toEqual(await read("project.list"));
    const described = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../../cli/src/main.ts"),
        "describe",
        "trigger.switch",
      ],
      {
        env: { ...process.env, RUNVO_CONFIG_DIR: config },
        stdout: "pipe",
      },
    );
    expect(JSON.parse(await new Response(described.stdout).text())).toMatchObject({
      name: "trigger.switch",
      inputSchema: { required: ["id", "on"] },
    });
    const operations = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../../cli/src/main.ts"), "operations", "schedule"],
      {
        env: { ...process.env, RUNVO_CONFIG_DIR: dir },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const listed = await new Response(operations.stdout).text();
    expect(await operations.exited).toBe(0);
    expect(listed).toContain("trigger.save");

    const handoff = await result("change", {
      operation: "person.make_key",
      input: { name: "Project helper", may: "read", projects: [project.id] },
    });
    expect(handoff.isError).toBe(true);
    const keysLink = handoff.content[0].text.match(/https?:\/\/\S+/)?.[0]?.replace(/\.$/, "");
    if (!keysLink) throw new Error("No owner link returned.");
    expect(JSON.parse(new URL(keysLink).searchParams.get("draft") ?? "{}")).toEqual({
      name: "Project helper",
      may: "read",
      projects: [project.id],
    });

    await change("project.setup_save", {
      project: project.id,
      choices: { branchPrefix: "mcp", pipelines: [] },
    });
    expect((await read("project.setup", { project: project.id })).choices.branchPrefix).toBe("mcp");
    expect((await read("system.audit")).items).toContainEqual(
      expect.objectContaining({
        action: "project.setup_save",
        about: `${project.id} preferences changed`,
        who: 'Owner, key "MCP story"',
      }),
    );

    const agentSignIn = await change("agent.sign_in", { agent: "claude" });
    const agentTerminal = id<"execution">().parse(
      new URL(agentSignIn.url).pathname.split("/").at(-1),
    );
    expect(agentSignIn.url).toBe(`${url}/agents/sign-in/${agentTerminal}`);
    expect(logins.terminals.has(agentTerminal)).toBe(true);
    for (const [tool, method] of [
      ["gh", "device"],
      ["glab", "token"],
    ]) {
      const saved = await result("change", {
        operation: "tool.save",
        input: { tool, name: `${tool}-probe`, projects: [], defaults: [] },
      });
      expect(saved.isError).toBe(false);
      const login = id<"login">().parse(saved.content[0].text);
      const signIn = await change("tool.sign_in", { login, method });
      const terminal = id<"execution">().parse(new URL(signIn.url).pathname.split("/").at(-1));
      expect(signIn.url).toBe(`${url}/agents/tools/sign-in/${terminal}?tool=${tool}`);
      expect(store.read((tx) => tx.table("tool_logins").get(login)?.signIn)).toMatchObject({
        method,
        execution: terminal,
        step: "terminal",
      });
      expect(logins.terminals.has(terminal)).toBe(true);
    }
    const exampleInput = { project: project.id };
    const first = await read("pipeline.examples", exampleInput);
    let examples = first;
    if (first.encoding === "json-text") {
      let json = first.text;
      let next = first.nextOffset;
      while (next !== undefined) {
        const more = await read("pipeline.examples", exampleInput, next);
        json += more.text;
        next = more.nextOffset;
      }
      examples = JSON.parse(json);
    }
    const hello = examples.find(({ name }: { name: string }) => name === "Hello");
    const yaml = `${hello.yaml}  - id: ask\n    type: agent\n    agent: claude\n    prompt: Ask who to greet.\n`;
    const pipeline = await change("pipeline.save", { project: project.id, yaml });
    expect((await read("pipeline.get", { id: pipeline.id })).yaml).toBe(yaml);
    const followUp = await change("pipeline.save", {
      project: project.id,
      yaml: yaml.replace("name: Hello", "name: Follow up"),
      on: false,
    });
    expect(followUp.on).toBe(false);
    await reject("start.now", { pipeline: followUp.id, inputs: {} }, "switched off");
    const reenabled = await change("pipeline.save", {
      project: project.id,
      id: followUp.id,
      basedOn: followUp.version,
      yaml: yaml.replace("name: Hello", "name: Follow up"),
      on: true,
    });
    expect(reenabled).toMatchObject({ on: true, version: 2 });
    const trigger = await change("trigger.save", {
      pipeline: followUp.id,
      kind: "run",
      on: true,
      settings: { source: pipeline.id, endings: ["failed"] },
    });
    expect(trigger.url).toBe(
      `${url}/projects/${project.id}/pipelines/${followUp.id}#trigger-${trigger.id}`,
    );
    expect((await read("trigger.list", { pipeline: followUp.id })).items).toContainEqual(
      expect.objectContaining({ id: trigger.id, url: trigger.url }),
    );
    await change(
      "pipeline.delete",
      { id: followUp.id, basedOn: reenabled.version },
      { confirm: "Follow up" },
    );
    const scheduleExample = (await call("describe_operation", { operation: "trigger.save" }))
      .example.input;
    const schedule = await change("trigger.save", { ...scheduleExample, pipeline: pipeline.id });
    expect(schedule).toMatchObject({ kind: "schedule", on: true });
    const updatedSchedule = {
      ...scheduleExample,
      id: schedule.id,
      pipeline: pipeline.id,
      on: false,
      basedOn: schedule.revision,
    };
    const savedSchedule = await change("trigger.save", updatedSchedule);
    await reject("trigger.save", updatedSchedule, `revision ${savedSchedule.revision}`);
    const inputsBasis = (await read("pipeline.get", { id: pipeline.id })).savedInputsRevision;
    const preset = await change("pipeline.save_inputs", {
      id: pipeline.id,
      name: "Morning",
      values: {},
      basedOn: inputsBasis,
    });
    await reject(
      "pipeline.save_inputs",
      { id: pipeline.id, name: "Morning", values: null, basedOn: inputsBasis },
      `revision ${preset.savedInputsRevision}`,
      { confirm: "Morning" },
    );

    await reject(
      "trigger.save",
      { pipeline: pipeline.id, kind: "http", settings: { name: "Call" }, on: true },
      "?trigger=http",
    );
    expect((await read("trigger.list", { pipeline: pipeline.id })).items).toHaveLength(1);
    const existing = id<"trigger">().parse(clock.newId());
    store.change((tx) =>
      tx.table("triggers").add({
        id: existing,
        project: project.id,
        pipeline: pipeline.id,
        kind: "http",
        on: true,
        revision: 1,
        settings: { name: "Call", proof: "bearer" },
        httpProof: { sealed: "sealed box", version: 1 },
        by: { user: owner },
      }),
    );
    await reject(
      "trigger.save",
      {
        id: existing,
        pipeline: pipeline.id,
        kind: "http",
        basedOn: 1,
        settings: { name: "Call", rotate: true },
      },
      `?trigger=${existing}`,
    );
    expect(store.read((tx) => tx.table("triggers").get(existing)?.httpProof?.version)).toBe(1);

    const check = await change("tool.prepare", {
      id: "probe",
      image: "example.org/probe:1",
      commands: ["probe"],
      hosts: [],
    });
    expect(check).toMatchObject({
      digest: expect.stringContaining("sha256:"),
      url: `${url}/agents/tools?tool=probe&ticket=${check.ticket}`,
    });
    await reject("tool.install", { tool: "probe", ticket: check.ticket }, check.url);
    expect(await post(key, "tool.install", { tool: "probe", ticket: check.ticket })).toMatchObject({
      ok: false,
    });
    expect(store.read((tx) => tx.table("tool_definitions").get("probe"))).toBeUndefined();

    const webhook = {
      project: project.id,
      name: "Run alerts",
      ownNetwork: false,
      sign: true,
      waits: false,
      pipelines: "all",
      endings: ["failed"],
    } as const;
    await reject("notification.webhook_save", webhook, "?webhook=new");
    const madeWebhook = await services.door.handle(
      page,
      "notification.webhook_save",
      { ...webhook, endings: [...webhook.endings], address: "https://example.org/events" },
      id<"request">().parse(clock.newId()),
    );
    expect(madeWebhook.ok).toBe(true);
    const savedWebhook = (await read("notification.webhook_list", { project: project.id }))
      .addresses[0];
    await reject(
      "notification.webhook_save",
      { ...webhook, id: savedWebhook.id, sign: false },
      `?webhook=${savedWebhook.id}`,
    );
    await reject(
      "notification.webhook_delete",
      { project: project.id, id: savedWebhook.id },
      `?webhook=${savedWebhook.id}&removeWebhook=true`,
      { confirm: webhook.name },
    );
    await change("notification.webhook_save", {
      ...webhook,
      id: savedWebhook.id,
      name: "Filtered alerts",
      waits: true,
    });
    const address = store.read((tx) => tx.table("projects").get(project.id)?.webhooks?.[0]);
    expect(address).toMatchObject({
      id: savedWebhook.id,
      name: "Filtered alerts",
      waits: true,
      signing: expect.any(String),
    });
    await services.runs.reconcile();
    void services.runs.work();
    const { run } = await change("start.now", {
      pipeline: pipeline.id,
      version: pipeline.version,
      inputs: {},
    });
    let logged = false;
    async function advance() {
      for (const { spec, facts } of runner.executions.values()) {
        if (spec.kind === "script" && facts.state === "running") {
          runner.say(spec.execution, "Hello from the runner.");
          runner.end(spec.execution, { success: true });
          logged = true;
        }
      }
      agent.goOn();
      clock.pass(250);
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (
      let turn = 0;
      turn < 100 && !store.read((tx) => tx.table("asks").get(askIdOf(question)));
      turn++
    )
      await advance();
    expect(logged).toBe(true);
    const inspected = await read("run.inspect", { id: run });
    const execution = inspected.run.steps.find(({ name }: { name: string }) => name === "greet")
      .executions[0];
    expect((await read("run.page", { id: run, execution })).text).toContain(
      "Hello from the runner.",
    );
    expect(inspected.questions).toContainEqual(
      expect.objectContaining({ kind: "question", text: question }),
    );
    await change("inbox.answer", { id: askIdOf(question), text: "Ada" });
    for (
      let turn = 0;
      turn < 100 && store.read((tx) => tx.table("runs").get(run)?.state) !== "succeeded";
      turn++
    )
      await advance();
    expect((await read("run.inspect", { id: run })).run.state).toBe("succeeded");
    const renamed = `${yaml.replace("name: Hello", "name: Hello again")}# ${"λ".repeat(24_000)}\n`;
    expect(
      await change("pipeline.save", {
        project: project.id,
        id: pipeline.id,
        basedOn: 1,
        yaml: renamed,
      }),
    ).toMatchObject({ version: 2 });
    await reject(
      "pipeline.save",
      { project: project.id, id: pipeline.id, basedOn: 1, yaml },
      "version 2",
    );
    let nextOffset: number | undefined = 0;
    let stitched = "";
    while (nextOffset !== undefined) {
      const part = await read("pipeline.get", { id: pipeline.id }, nextOffset);
      expect(part.encoding).toBe("json-text");
      stitched += part.text;
      nextOffset = part.nextOffset;
    }
    expect(JSON.parse(stitched).yaml === renamed).toBe(true);
    await reject("pipeline.delete", { id: pipeline.id, basedOn: 2 }, "Hello again");
    await change("pipeline.delete", { id: pipeline.id, basedOn: 2 }, { confirm: "Hello again" });
    expect((await read("pipeline.list", { project: project.id })).items).toEqual([]);

    await change("chat.configure", { agent: "claude", model: "model" });
    const chatRequest = clock.newId();
    const conversation = await change("chat.open", { kind: "normal" }, { requestId: chatRequest });
    expect(await change("chat.open", { kind: "normal" }, { requestId: chatRequest })).toMatchObject(
      { id: conversation.id },
    );
    const data = Buffer.from("Hello attachment.").toString("base64");
    const attachment = await change(
      "chat.upload",
      { to: conversation.id, name: "hello.txt", size: 17 },
      { data },
    );
    expect(
      await (await fetch(attachment.url, { headers: { authorization: `Bearer ${key}` } })).text(),
    ).toBe("Hello attachment.");
    const messageRequest = clock.newId();
    const message = { to: conversation.id, text: "Read this attachment.", files: [attachment.id] };
    const sent = await change("chat.send", message, { requestId: messageRequest });
    expect(await change("chat.send", message, { requestId: messageRequest })).toMatchObject({
      id: sent.id,
    });
    expect(await read("chat.get", { id: conversation.id })).toMatchObject({
      id: conversation.id,
      messages: [{ id: sent.id, parts: [{ is: "text", markdown: message.text }] }],
    });
    await change("chat.stop_turn", { id: conversation.id });

    const entry = {
      title: "Greeting",
      appliesWhen: "When greeting people",
      body: "Use their name.",
    };
    const suggestion = await change("knowledge.save", { project: project.id, entry });
    expect(suggestion.state).toBe("suggested");
    const revised = await change("knowledge.save", {
      id: suggestion.id,
      basedOn: 1,
      project: project.id,
      entry: { ...entry, body: "Say their name." },
    });
    expect(revised).toMatchObject({ version: 2, state: "suggested" });
    expect(
      (
        await read("knowledge.search", {
          project: project.id,
          state: "suggested",
          words: "greeting",
        })
      ).items,
    ).toContainEqual(expect.objectContaining({ id: suggestion.id, version: 2 }));
    await reject(
      "knowledge.decide",
      { items: [{ id: suggestion.id, version: 1 }], decision: "approve" },
      `/projects/${project.id}/knowledge?item=${suggestion.id}&version=1`,
    );
    await reject("inbox.approve", { id: askIdOf(question), basis: "1", approve: true }, "/inbox");
    await reject("inbox.permit", { id: askIdOf(question), basis: "1", allow: true }, "/inbox");
    await reject("inbox.allow_more_work", { id: askIdOf(question), goOn: true }, "/inbox");
    await reject(
      "run.press",
      { id: run, button: "continue_anyway", basis: inspected.run.basis },
      `/runs/${run}`,
    );
    await reject(
      "secret.save",
      { name: "DEPLOY", value: "example value" },
      "/connections-and-secrets",
    );
    expect((await change("secret.save", { name: "DEPLOY", project: project.id })).url).toContain(
      "name=DEPLOY",
    );
    await reject(
      "person.make_key",
      { name: "Wrong", may: "use_everything", projects: "all" },
      "/keys",
    );
    // The same policy applies when the caller skips the tool and sends the request directly.
    for (const [action, input] of [
      ["inbox.approve", { id: askIdOf(question), basis: "1", approve: true }],
      ["run.press", { id: run, button: "continue_anyway", basis: inspected.run.basis }],
      ["secret.save", { name: "DEPLOY", value: "example value" }],
      ["person.make_key", { name: "Wrong", may: "use_everything", projects: "all" }],
    ] as const)
      expect(await post(key, action, input)).toMatchObject({
        ok: false,
        problems: [{ code: "not_allowed" }],
      });
    const other = await change("project.save", { name: "Other" });
    const scoped = await makeKey("Project A", [id<"project">().parse(project.id)]);
    const scopedId = (await read("person.keys")).find(
      ({ name }: { name: string }) => name === "Project A",
    ).id;
    await reject("person.revoke_key", { id: scopedId }, `/keys?revoke=${scopedId}`);
    const marker = `test-marker-${clock.newId()}`;
    const secret = await services.door.handle(
      page,
      "secret.save",
      { name: "INSTALLATION_CREDENTIAL", value: marker },
      id<"request">().parse(clock.newId()),
    );
    expect(secret.ok).toBe(true);
    store.change((tx) =>
      tx.table("model_lists").add({
        id: "Installation models",
        version: 1,
        levels: [[{ agent: "claude", model: "model" }]],
      }),
    );
    expect((await read("pipeline.catalog", { project: project.id })).secrets).toContain(
      "INSTALLATION_CREDENTIAL",
    );
    expect(await post(scoped, "pipeline.catalog", { project: project.id })).toMatchObject({
      ok: true,
      value: { secrets: [], agents: [], modelLists: [], connections: [], savedAgents: [] },
    });
    const scopedSetup = await post(scoped, "project.setup", { project: project.id });
    expect(scopedSetup).toMatchObject({
      ok: true,
      value: { choices: { modelList: "building" }, options: { modelLists: [], connections: [] } },
    });
    expect(JSON.stringify(scopedSetup).includes("Installation models")).toBe(false);
    // A short value stands in many answers by chance: it must not lock out every program.
    expect(
      (
        await services.door.handle(
          page,
          "secret.save",
          { name: "ENVIRONMENT", value: "test" },
          id<"request">().parse(clock.newId()),
        )
      ).ok,
    ).toBe(true);
    expect((await read("project.setup", { project: project.id })).choices).toBeDefined();
    expect((await change("project.save", { name: "A test project" })).id).toBeDefined();
    const unsafe = { project: project.id, yaml: `${yaml}# ${marker}\n` };
    await reject("pipeline.save", unsafe, "INSTALLATION_CREDENTIAL");
    expect(await post(key, "pipeline.propose", { ...unsafe, why: "Try a comment" })).toMatchObject({
      ok: false,
    });
    const ownerSaved = await services.door.handle(
      page,
      "pipeline.save",
      unsafe,
      id<"request">().parse(clock.newId()),
    );
    if (!ownerSaved.ok) throw new Error("Owner could not save pipeline.");
    for (const [name, args] of [
      ["read", { operation: "pipeline.get", input: { id: ownerSaved.value.id } }],
      ["get_pipeline", { id: ownerSaved.value.id }],
    ] as const) {
      const reply = await result(name, args);
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text.includes(marker)).toBe(false);
    }

    const readerKey = await makeKey("Legacy reader", "all", "read");
    const legacyConfig = join(dir, "legacy");
    await Bun.write(
      join(legacyConfig, "credentials.json"),
      JSON.stringify({ address: url, key: readerKey }),
      { mode: 0o600 },
    );
    store.change((tx) => {
      for (let i = 0; i < 550; i++)
        tx.table("projects").add({
          id: id<"project">().parse(clock.newId()),
          name: `Project ${i} ${"a".repeat(75)}`,
          createdAt: clock.now(),
          createdBy: { user: owner },
        });
    });
    const legacyPage = async (offset?: number) => {
      const cli = Bun.spawn(
        [process.execPath, join(import.meta.dir, "../../cli/src/main.ts"), "mcp"],
        {
          env: { ...process.env, RUNVO_CONFIG_DIR: legacyConfig },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      cli.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_projects", arguments: { offset } },
        }) + "\n",
      );
      cli.stdin.end();
      const reply = JSON.parse(await new Response(cli.stdout).text()).result;
      expect(await cli.exited).toBe(0);
      expect(reply.isError).toBe(false);
      return JSON.parse(reply.content[0].text);
    };
    const firstLegacy = await legacyPage();
    expect(firstLegacy).toMatchObject({ encoding: "json-text", nextOffset: expect.any(Number) });
    expect(await legacyPage(firstLegacy.nextOffset)).toMatchObject({
      encoding: "json-text",
      nextOffset: expect.any(Number),
    });

    const connect = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../../cli/src/main.ts"), "connect", url],
      {
        env: { ...process.env, RUNVO_CONFIG_DIR: join(dir, "scoped") },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    connect.stdin.write(scoped);
    connect.stdin.end();
    expect(await connect.exited).toBe(0);
    expect(await post(scoped, "project.list", {})).toMatchObject({
      ok: true,
      value: [{ id: project.id }],
    });
    expect(await post(scoped, "system.status", {})).toMatchObject({ ok: false });
    expect(
      (await fetch(`${url}/api/system.status`, { headers: { authorization: `Bearer ${scoped}` } }))
        .status,
    ).toBe(404);
    expect(await post(scoped, "secret.save", { project: other.id, name: "DEPLOY" })).toMatchObject({
      ok: false,
      problems: [{ code: "not_found" }],
    });
    expect(
      await post(scoped, "secret.save", { project: project.id, name: "DEPLOY" }),
    ).toMatchObject({ ok: false, problems: [{ url: expect.stringContaining("name=DEPLOY") }] });

    store.change((tx) => {
      for (let i = 0; i < 60; i++) {
        const ask = id<"ask">().parse(clock.newId());
        tx.table("asks").add({
          id: ask,
          project: i >= 50 && i % 2 === 0 ? other.id : project.id,
          kind: "question",
          title: "Question",
          text: "Answer?",
          mayAnswer: [owner],
          basis: ask,
          state: "open",
        });
      }
    });
    const firstAsks = await post(scoped, "inbox.list", { project: project.id });
    expect(firstAsks.value.items).toHaveLength(50);
    const laterAsks = await post(scoped, "inbox.list", {
      project: project.id,
      next: firstAsks.value.next,
    });
    expect(laterAsks.value.items).toHaveLength(5);
    expect(laterAsks.value.next).toBeUndefined();
    expect(await post(scoped, "project.save", { id: other.id, name: "Crossed" })).toMatchObject({
      ok: false,
      problems: [{ code: "not_found" }],
    });
    expect(await post(scoped, "system.pause", { on: true })).toMatchObject({ ok: false });
    expect(
      await post(scoped, "system.save_settings", { project: project.id, maxScripts: 2 }),
    ).toMatchObject({ ok: false });
    expect(
      await post(scoped, "knowledge.search", { project: project.id, global: true }),
    ).toMatchObject({ ok: false });
    expect(await post(scoped, "project.save", { id: project.id, name: "In scope" })).toMatchObject({
      ok: true,
    });

    const artifact = id<"file">().parse(clock.newId());
    const savedFile = await files.save(
      artifact,
      (async function* () {
        yield new TextEncoder().encode("Run output.");
      })(),
    );
    store.change((tx) =>
      tx.table("artifacts").add({
        id: artifact,
        run,
        step: "greet",
        execution,
        size: savedFile.size,
        name: "output.txt",
        at: clock.now(),
      }),
    );
    expect((await read("run.files", { id: run })).items).toContainEqual(
      expect.objectContaining({ id: artifact, url: `${url}/api/files/${artifact}` }),
    );
    expect(await call("get_artifact", { id: run, artifactId: artifact })).toMatchObject({
      text: "Run output.",
    });
    store.change((tx) => {
      const row = tx.table("runs").get(id<"run">().parse(run));
      if (!row) throw new Error("No run to taint.");
      const queueKey = "same-pipeline";
      tx.table("runs").replace(row, {
        ...row,
        trust: "run_as_trusted",
        queueKey,
        queueState: "holder",
        facts: { ...row.facts, inputs: { ...row.facts.inputs, title: "Title from a stranger" } },
      });
      tx.table("runs").add({
        ...row,
        id: id<"run">().parse(clock.newId()),
        startKey: "waiting",
        queueKey,
        queueState: "waiting",
        state: "queued",
      });
    });
    const queue = await read("run.list");
    expect(
      queue.items.find(({ waitingFor }: { waitingFor?: { id: string } }) => waitingFor?.id === run)
        ?.waitingFor,
    ).toMatchObject({ id: run, name: "Hello" });
    expect(JSON.stringify(queue)).not.toContain("Title from a stranger");
    expect(await read("run.page", { id: run, execution })).toMatchObject({ hidden: true });
    expect((await read("run.inspect", { id: run })).hidden).toBe(true);
    expect(await post(key, "run.log", { execution, from: 0 })).toMatchObject({ ok: false });
    expect(await call("stop_run", { id: run })).toMatchObject({ run, state: expect.any(String) });
    const audit = (await read("system.audit")).items;
    for (const action of ["pipeline.save", "pipeline.delete"])
      expect(audit).toContainEqual(
        expect.objectContaining({
          action,
          about: expect.stringContaining(pipeline.id),
          who: 'Owner, key "MCP story"',
        }),
      );
    await reject("system.stop_everything", {}, "confirm");
    await change("system.stop_everything", {}, { confirm: "everything" });
    await services.system.lock("Test installation lock");
    await reject(
      "project.save",
      { name: "Locked project" },
      `restore a backup into a new installation. Open ${url}/backups`,
    );
  } finally {
    cli.kill();
    await cli.exited;
    server.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
