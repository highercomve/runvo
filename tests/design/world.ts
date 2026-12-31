import { join } from "node:path";
import {
  type AttemptState,
  type ExecutionId,
  id,
  pipelineText,
  type RunId,
  type RunState,
} from "@runvo/core";
import { serveMaintenance } from "../../apps/server/src/update";
import { serve } from "../../apps/server/src/web";
import { CSRF_HEADER } from "../../packages/api/src/web";
import { makeServices } from "../../packages/services/src";
import { activityId } from "../../packages/services/src/agents/line";
import {
  fakeAgent,
  fakeBackend,
  fakeChatAgents,
  fakeClock,
  fakeFiles,
  fakeLogins,
  fakeLogs,
  fakeStore,
  fakeVault,
} from "../fakes/src";
import { conversation } from "./conversation";

export const now = Date.UTC(2026, 11, 29, 12);
export const projectName = "Lantern Trail Editions";
export const pipelineName = "Prepare the winter trail guide and accessible print edition";
export const question = "Should the route notes include the winter diversion through the orchard?";
export const approval = "Publish the corrected elevation chart?";
export const activity = "Checked distance labels against the route notes";
const yaml = `version: 1
name: ${pipelineName}
inputs:
  edition: { type: string, default: "Winter field guide" }
steps:
  - id: collect
    type: script
    image: "oven/bun:1"
    run: echo "Collect the route notes"
  - id: check-guide
    type: agent
    agent: codex
    max_tool_calls: 3
    prompt: Check the guide for missing captions and unclear directions.
  - id: publish
    type: approval
    message: Publish the corrected elevation chart?
`;

// Already fetched and approved, so that a person can start a run.
const images = { "oven/bun:1": { digest: `oven/bun@sha256:${"a".repeat(64)}` } };
const about = {
  build: { version: "1.0.0" },
  schema: 1,
  bun: "1.0.8",
  sqlite: "1.0.9",
  system: "Linux 1.0.0",
  processor: "x64",
  updatedAt: now,
};

async function start(pages: string, decision?: { kind: "question" | "work_limit"; run?: RunId }) {
  const clock = fakeClock(now);
  const store = fakeStore();
  const files = fakeFiles();
  const runner = fakeBackend();
  const logins = fakeLogins(runner, clock);
  const backend = new Proxy(runner, {
    get: (target, name) => Reflect.get(logins.requests, name) ?? Reflect.get(target, name),
  });
  const cli = fakeAgent(runner, (heard, _, launch) => {
    if (decision?.run && launch.run === decision.run && heard.length === 1) {
      if (decision.kind === "question") return { asks: [question] };
      return {
        how: "work_limit",
        calls: ["Read the trail notes", "Check the map", "Check the captions"],
      };
    }
    return { says: "I checked the stand-in trail notes.", calls: ["Read the trail notes"] };
  });
  const logs = fakeLogs();
  const vault = fakeVault();
  const makeProgram = () =>
    makeServices({ store, files, backend, logs, agents: fakeChatAgents, clock, about, vault });
  let services = makeProgram();
  const hostname = "127.0.0.1";
  const reserved = Bun.serve({ hostname, port: 0, fetch: () => new Response(null) });
  const port = reserved.port;
  await reserved.stop(true);
  if (!port) throw new Error("No browser port.");
  const origin = `http://${hostname}:${port}`;
  const address = origin;
  const listen = () =>
    serve(
      { services, store, files, pages, clock, backend },
      { listener: "local", address, hostname, port },
    );
  let current = await listen();
  let work: ReturnType<typeof services.runs.work> | undefined;
  let working = false;
  async function beginWork() {
    await services.runs.reconcile();
    work = services.runs.work();
  }
  // What is saved and the runner outlive the server, as they do after an update or a crash.
  const server = {
    port,
    async stop() {
      current.stop();
      await work?.stop();
      work = undefined;
    },
    async start() {
      services = makeProgram();
      current = await listen();
      if (working) await beginWork();
    },
    async showUpdate(observe: () => Promise<void>) {
      await server.stop();
      const maintenance = serveMaintenance({ port, hostname });
      try {
        await observe();
      } finally {
        await maintenance.stop(true);
        await server.start();
      }
    },
  };
  async function runStandIns(tickMs = 250) {
    const saved = store.read((tx) => tx.table("logins").find());
    for (const login of saved) {
      if (login.folder) logins.current.set(login.id, login.folder);
      if (login.models) logins.models.set(login.agent, JSON.stringify(login.models));
    }
    working = true;
    await beginWork();
    const scripts = new Set<ExecutionId>();
    const tick = setInterval(() => {
      clock.pass(250);
      cli.goOn();
      for (const { spec, facts } of runner.executions.values()) {
        if (spec.kind === "script" && facts.state === "running" && scripts.has(spec.execution)) {
          runner.say(spec.execution, "The stand-in step ran.");
          runner.end(spec.execution, { success: true, output: "Stand-in result" });
        } else if (spec.kind === "script" && facts.state === "running") scripts.add(spec.execution);
        const shim = runner.shims.get(spec.execution);
        if (
          facts.state === "running" &&
          shim?.commands.some((command) => command.do === "checkpoint")
        )
          shim.emit({ is: "checkpointed" });
      }
    }, tickMs);
    return async () => {
      clearInterval(tick);
      working = false;
      await work?.stop();
      work = undefined;
    };
  }
  return {
    clock,
    store,
    files,
    setUpCode: () => services.people.setUpCode(),
    address,
    server,
    origin,
    runStandIns,
  };
}

export const worldForFirstUse = start;

export async function world(pages: string, size?: "day" | "much") {
  const much = size === "much";
  const decision: { kind: "question" | "work_limit"; run?: RunId } = {
    kind: much ? "work_limit" : "question",
  };
  const { clock, store, files, setUpCode, address, server, origin, runStandIns } = await start(
    pages,
    decision,
  );
  const next = <T extends string>() => id<T>().parse(clock.newId());
  try {
    const code = setUpCode();
    const password = clock.secret();
    const call = (action: string, input: unknown, headers?: Record<string, string>) =>
      fetch(`${origin}/api/${action}`, {
        method: "POST",
        headers: { origin: address, ...headers },
        body: JSON.stringify({ input, request: clock.newId() }),
      });
    const setup = await call("person.set_up", {
      code,
      name: "Lantern Trail Editor",
      password,
      timeZone: "UTC",
    });
    if (!(await setup.json()).ok) throw new Error("Could not set up the picture world.");
    const signIn = await call("person.sign_in", { password });
    const cookie = signIn.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Could not sign in to the picture world.");
    const me = await (await fetch(`${origin}/api/person.me`, { headers: { cookie } })).json();
    const owner = id<"user">().parse(me.value.id);
    const by = { user: owner };
    const project = next<"project">();
    const pipeline = next<"pipeline">();
    const indexPipeline = next<"pipeline">();
    const empty = next<"project">();
    const missing = next<"run">();
    const terminal = next<"execution">();
    const read = pipelineText.read(yaml);
    if (!read.ok) throw new Error("The picture pipeline could not be read.");
    const compiled = pipelineText.compile(read.value);
    if (!compiled.ok) throw new Error("The picture pipeline could not be compiled.");
    const indexName = "Index trail names for the pocket edition";
    const indexYaml = `version: 1\nname: ${indexName}\nsteps:\n  - { id: index, type: script, image: "oven/bun:1", run: "echo Index trail names" }\n`;
    const indexRead = pipelineText.read(indexYaml);
    if (!indexRead.ok) throw new Error("The index pipeline could not be read.");
    const indexed = pipelineText.compile(indexRead.value);
    if (!indexed.ok) throw new Error("The index pipeline could not be compiled.");
    const knowledge = next<"knowledge">();
    const idea = next<"knowledge">();
    const approved = next<"ask">();
    const runs = store.change((tx) => {
      tx.table("projects").add({
        id: empty,
        name: "Rain Gauge Archive",
        createdBy: by,
        createdAt: now,
      });
      tx.table("projects").add({ id: project, name: projectName, createdBy: by, createdAt: now });
      tx.table("pipelines").add({
        id: pipeline,
        project,
        name: pipelineName,
        on: true,
        version: 1,
      });
      tx.table("pipeline_versions").add({
        id: `${pipeline}/1`,
        pipeline,
        version: 1,
        yaml,
        compiled: compiled.value,
        images,
        by,
        at: now,
      });
      tx.table("pipelines").add({
        id: indexPipeline,
        project,
        name: indexName,
        on: false,
        version: 1,
      });
      tx.table("pipeline_versions").add({
        id: `${indexPipeline}/1`,
        pipeline: indexPipeline,
        version: 1,
        yaml: indexYaml,
        compiled: indexed.value,
        images,
        by,
        at: now,
      });
      if (much) {
        for (let number = 2; number < 200; number++) {
          const extra = next<"pipeline">();
          const name = `${number} ${"دليل المسار ".repeat(10)}`.slice(0, 96);
          const extraYaml = yaml.replace(pipelineName, name);
          const definition = pipelineText.read(extraYaml);
          if (!definition.ok) throw new Error("Could not read the large world pipeline.");
          const extraCompiled = pipelineText.compile(definition.value);
          if (!extraCompiled.ok) throw new Error("Could not compile the large world pipeline.");
          tx.table("pipelines").add({ id: extra, project, name, on: true, version: 1 });
          tx.table("pipeline_versions").add({
            id: `${extra}/1`,
            pipeline: extra,
            version: 1,
            yaml: extraYaml,
            compiled: extraCompiled.value,
            images,
            by,
            at: now,
          });
        }
      }
      const addRun = (
        state: RunState,
        age: number,
        check: AttemptState,
        publish: AttemptState,
        edition: string,
      ) => {
        const run = next<"run">();
        const collect = next<"attempt">();
        const attempt = next<"attempt">();
        const gate = next<"attempt">();
        const execution = next<"execution">();
        const begin = now - age;
        const reason =
          check === "failed"
            ? "The elevation chart was missing a caption. Add one before printing the guide."
            : undefined;
        const end = reason || state === "succeeded" ? begin + 50_000 : undefined;
        const message = {
          message: approval,
          shown: [
            {
              name: "Print notes",
              value: "The chart now uses metres and includes a text description.",
            },
          ],
        };
        tx.table("runs").add({
          id: run,
          project,
          pipeline,
          version: 1,
          startKey: run,
          by,
          trust: "trusted",
          state,
          begin,
          end,
          facts: {
            id: run,
            compiled: compiled.value,
            inputs: { edition },
            state,
            wantStop: false,
            basis: 1,
            attempts: [
              {
                id: collect,
                step: "collect",
                state: "succeeded",
                epoch: 1,
                held: false,
                quiet: false,
                tries: 1,
              },
              {
                id: attempt,
                step: "check-guide",
                state: check,
                reason,
                epoch: 1,
                held: false,
                quiet: false,
                tries: 1,
              },
              {
                id: gate,
                step: "publish",
                state: publish,
                ...(publish === "waiting_input" && { approval: message }),
                epoch: 1,
                held: false,
                quiet: false,
                tries: 0,
              },
            ],
          },
        });
        tx.table("executions").add({
          id: execution,
          attempt,
          run,
          step: "check-guide",
          agent: "codex",
          epoch: 1,
          generation: 1,
          position: 0,
          logOver: !!end,
          cleaned: !!end,
          begin,
          end,
        });
        return { run, attempt, gate, begin, execution };
      };
      const failed = addRun(
        "failed",
        350_000,
        "failed",
        "pending",
        "Winter guide proofs with the enlarged elevation key",
      );
      const waiting = addRun(
        "waiting",
        100_000,
        "succeeded",
        "waiting_input",
        "Winter field guide",
      );
      const running = addRun("running", 44_000, "running", "pending", "Large print edition");
      addRun(
        "running",
        24_000,
        "running",
        "pending",
        "Pocket edition without the route photographs",
      );
      // The run that asks for a decision brings the total to 5,000.
      if (much)
        for (let number = 4; number < 4999; number++)
          addRun("succeeded", 400_000 + number, "succeeded", "succeeded", `Proof ${number}`);
      tx.table("activities").add({
        id: activityId(running.attempt, 0),
        key: "route-labels",
        attempt: running.attempt,
        activity: {
          id: "route-labels",
          kind: "message",
          status: "done",
          title: activity,
          begin: running.begin,
          end: running.begin + 4000,
          result:
            "The orchard diversion adds 600 metres. Two distance markers already agree with the new route.",
        },
      });
      tx.table("activities").add({
        id: activityId(running.attempt, 1),
        key: "captions",
        attempt: running.attempt,
        activity: {
          id: "captions",
          kind: "plan",
          status: "running",
          title: "Check the captions for the print edition",
          begin: running.begin + 5000,
        },
      });
      tx.table("asks").add({
        id: approved,
        run: waiting.run,
        attempt: waiting.gate,
        step: "publish",
        project,
        kind: "approval",
        title: "Review before publishing",
        parts: {
          message: approval,
          results: [
            {
              name: "Distance check",
              value: "The updated route is 4.2 km. The map and captions agree.",
            },
          ],
          facts: [],
        },
        text: approval,
        state: "open",
        mayAnswer: [owner],
        basis: "1",
      });
      const chat = next<"conversation">();
      const login = next<"login">();
      const execution = next<"execution">();
      tx.table("logins").add({
        id: login,
        agent: "claude",
        main: true,
        folder: "main",
        account: "owner@example.com",
        models: [
          {
            id: "offered",
            name: "Claude Opus 5.6",
            efforts: ["low", "medium", "deep"],
            default: true,
          },
          { id: "sonnet", name: "Claude Sonnet 5.6", efforts: ["low", "medium"] },
          ...Array.from({ length: much ? 38 : size ? 8 : 0 }, (_, index) => ({
            id: `trail-${index + 1}`,
            name:
              much && index === 0
                ? "دليل المسار ".repeat(20).slice(0, 200)
                : `Trail model ${index + 1}`,
            efforts: ["low", "deep"],
          })),
        ],
        modelsAt: now,
        usage: {
          at: now,
          windows: [{ name: "Week", counts: "all", used: 45, resetsAt: now + 86_400_000 }],
        },
      });
      tx.table("logins").add({
        id: next<"login">(),
        agent: "codex",
        main: true,
        folder: "main/codex",
        account: "owner@example.com",
        modelsAt: now,
        models: [{ id: "codex-example", name: "Codex", default: true }],
      });
      // Steps have a sign-in of their own.
      tx.table("logins").add({
        id: next<"login">(),
        agent: "codex",
        folder: "codex",
        account: "owner@example.com",
        modelsAt: now,
        models: [{ id: "codex-example", name: "Codex", default: true }],
      });
      tx.table("settings").add({
        id: "chat_preferences",
        value: { '["claude","offered"]': { favorite: true, effort: "deep" } },
      });
      tx.table("settings").add({
        id: "main_agent",
        value: { agent: "claude", model: "offered", effort: "deep" },
      });
      const supplied = conversation(now);
      if (much) {
        while (supplied.length < 2000) {
          const number = supplied.length + 1;
          supplied.push({
            at: now,
            state: "answered",
            text: `رسالة عن دليل المسار ${number}`,
            answer:
              number === 2000
                ? "Trail notes. ".repeat(80_000).slice(0, 1_000_000)
                : `Orchard notes ${number}`,
          });
        }
      }
      const talk = supplied.map((message) => ({ ...message, id: clock.newId() }));
      tx.table("conversations").add({
        id: chat,
        request: "pictures",
        title: much ? "دليل المسار ".repeat(20).slice(0, 200) : "Distances in the winter guide",
        at: now,
        box: {
          id: execution,
          agent: "claude",
          model: "offered",
          effort: "deep",
          login,
          folder: "main",
          generation: 1,
          cursor: 0,
          turn: 3,
          idleAt: now,
          ready: true,
          handed: true,
          message: talk.at(-1)?.id,
        },
      });
      for (const message of talk)
        tx.table("chat_messages").add({
          ...message,
          conversation: chat,
          request: message.id,
          via: "app",
          order: message.id,
        });
      const cardsChat = next<"conversation">();
      tx.table("conversations").add({
        id: cardsChat,
        request: "card-pictures",
        title: "Proof for the winter guide",
        at: now,
      });
      const message = clock.newId();
      tx.table("chat_messages").add({
        id: message,
        request: message,
        order: message,
        conversation: cardsChat,
        text: "Start the winter guide proof.",
        via: "app",
        at: now,
        state: "answered",
        answer: "Review the start and choose the edition for the proof.",
      });
      const card = { conversation: cardsChat, message, at: now, state: "open" as const };
      tx.table("chat_cards").add({
        ...card,
        id: next<"proposal">(),
        delivery: "start",
        operation: "start.now",
        input: { pipeline, version: 1, inputs: { edition: "Winter field guide" } },
        shown: [
          "Start Prepare the winter trail guide, version 1.",
          "",
          "Inputs",
          '{ "edition": "Winter field guide" }',
        ].join("\n"),
      });
      tx.table("chat_cards").add({
        ...card,
        id: next<"proposal">(),
        delivery: "question",
        question: {
          questions: [
            {
              question: "Which edition should the proof show?",
              choices: [
                {
                  label: "Field guide",
                  explanation: "Make the compact print edition.",
                  recommended: true,
                },
                { label: "Accessible guide", explanation: "Use large type and more space." },
              ],
            },
          ],
        },
      });
      tx.table("chat_cards").add({
        ...card,
        id: next<"proposal">(),
        delivery: "watch",
        state: "done",
        operation: "run.inspect",
        run: waiting.run,
      });
      const runsChat = next<"conversation">();
      tx.table("conversations").add({
        id: runsChat,
        request: "run-pictures",
        title: "Preparing the winter guide",
        at: now,
      });
      const pocket = tx
        .table("runs")
        .find({ state: "running" })
        .find(
          ({ facts }) => facts.inputs.edition === "Pocket edition without the route photographs",
        )?.id;
      const updates = [
        [
          "Start preparing the pocket edition.",
          "I started the guide. It is checking the updated route and captions.",
        ],
        ["Start the field guide as well.", "The field guide needs approval before publishing."],
        ...Array.from({ length: 10 }, (_, index) => [
          `Review trail note ${index + 1}.`,
          index === 9
            ? "The orchard diversion is the last change. The print notes now agree with the map."
            : "The route notes are ready for the next proof.",
        ]),
      ];
      for (const [index, [text, answer]] of updates.entries()) {
        if (!text) continue;
        const message = clock.newId();
        const at = now - (updates.length - index) * 1000;
        tx.table("chat_messages").add({
          id: message,
          request: message,
          order: message,
          conversation: runsChat,
          text,
          answer,
          via: "app",
          at,
          state: "answered",
        });
        const run = index === 0 ? pocket : index === 1 ? waiting.run : undefined;
        if (run)
          tx.table("chat_cards").add({
            id: next<"proposal">(),
            conversation: runsChat,
            message,
            at,
            delivery: message,
            state: "done",
            operation: "start.now",
            run,
          });
      }
      const secretsChat = next<"conversation">();
      tx.table("conversations").add({
        id: secretsChat,
        request: "secret-pictures",
        title: "Connect the guide repository",
        at: now,
      });
      const secretMessage = clock.newId();
      tx.table("chat_messages").add({
        id: secretMessage,
        conversation: secretsChat,
        request: secretMessage,
        order: secretMessage,
        text: "Check the open issues in the guide repository.",
        via: "app",
        at: now,
        state: "answered",
        answer: "Could you give me a repository token?",
      });
      tx.table("chat_secrets").add({
        id: clock.newId(),
        conversation: secretsChat,
        message: secretMessage,
        state: "open",
        at: now,
        requester: "claude",
        request: {
          purpose: "Read open issues in the guide repository.",
          destination: { mode: "once" },
          link: "https://github.com/settings/personal-access-tokens",
          fields: [
            { name: "GITHUB_TOKEN", label: "GitHub token", secret: true, optional: false },
            { name: "EMAIL", label: "Account email", secret: false, optional: true },
          ],
        },
      });
      const note = (
        item: typeof knowledge,
        kind: "lesson" | "idea",
        title: string,
        body: string,
      ) => {
        tx.table("knowledge_items").add({
          id: item,
          project_id: project,
          kind,
          state: kind === "lesson" ? "in_use" : "suggested",
          version: 1,
          created_at: now,
        });
        tx.table("knowledge_versions").add({
          id: `${item}/1`,
          item_id: item,
          version: 1,
          title,
          body,
          applies_when: "When preparing a new print edition",
          actor: by,
          created_at: now,
        });
      };
      note(
        knowledge,
        "lesson",
        "Write the distance in the caption",
        "Readers use the text description to plan the same walk. Include both the distance and the reason for any diversion when you update a map.",
      );
      note(
        idea,
        "idea",
        "Add a fold-out route finder for the winter guide",
        "Group the walks by terrain and daylight. Start with the orchard loop and include a version for large print.",
      );
      tx.table("connections").add({
        id: next<"secret">(),
        kind: "gitlab",
        name: "Guide workshop",
        address: "https://workshop.invalid",
        version: 1,
        sealed: "",
        old: [],
        on: false,
        createdAt: now,
        createdBy: by,
      });
      tx.table("triggers").add({
        id: next<"trigger">(),
        project,
        pipeline,
        kind: "schedule",
        on: true,
        settings: { name: "Friday proof", cron: "0 9 * * 5", timeZone: "UTC" },
        by,
        nextAt: now + 3 * 86400_000,
      });
      tx.table("saved_agents").add({ id: "Proof reader", version: 1, archived: false });
      tx.table("saved_agent_versions").add({
        id: "Proof reader/1",
        name: "Proof reader",
        version: 1,
        purpose: "Check the trail guide before printing.",
        definition: { cli: "codex", instructions: "Check distances and captions." },
      });
      return {
        chat,
        cardsChat,
        runsChat,
        secretsChat,
        running: running.run,
        failed: failed.run,
        waiting: waiting.run,
        execution: failed.execution,
      };
    });
    // Let the real run create its Inbox item and the matching agent wait.
    const started = await (
      await call(
        "start.now",
        { pipeline, inputs: { edition: much ? "Work limit proof" : "Winter diversion proof" } },
        { cookie, [CSRF_HEADER]: me.value.csrf },
      )
    ).json();
    if (!started.ok) throw new Error("Could not start the stand-in decision run.");
    decision.run = id<"run">().parse(started.value.run);
    const run = decision.run;
    const stop = await runStandIns(10);
    const findAsk = () =>
      store.read((tx) => {
        const ask = tx.table("asks").find({ run, kind: decision.kind, state: "open" })[0];
        const attempt = tx
          .table("runs")
          .get(run)
          ?.facts.attempts.find(({ id }) => id === ask?.attempt);
        return ask && (!much || attempt?.quiet) ? ask : undefined;
      });
    let ask = findAsk();
    try {
      for (let i = 0; i < 200 && !ask; i++) {
        await Bun.sleep(50);
        ask = findAsk();
      }
      if (!ask) throw new Error("The stand-in run did not ask for a decision.");
    } finally {
      await stop();
    }
    await server.stop();
    await server.start();
    const shown = ask;
    store.change((tx) =>
      tx.table("asks").replace(shown, {
        ...shown,
        ...(much
          ? { title: "Work limit reached" }
          : {
              title: "Winter route notes",
              choices: ["Include the diversion", "Keep the summer route"],
            }),
      }),
    );
    const artifact = async (name: string, bytes: Uint8Array) => {
      const file = next<"file">();
      await files.save(
        file,
        (async function* () {
          yield bytes;
        })(),
      );
      store.change((tx) =>
        tx.table("artifacts").add({
          id: file,
          run: runs.failed,
          step: "check-guide",
          execution: runs.execution,
          name,
          size: bytes.length,
          at: now,
        }),
      );
    };
    await artifact(
      "proof-preview.png",
      new Uint8Array(await Bun.file(join(pages, "icon-192.png")).arrayBuffer()),
    );
    await artifact("interrupted-preview.png", Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10));
    const clearInbox = () => {
      const { open, suggested } = store.change((tx) => {
        const asks = tx.table("asks");
        const knowledge = tx.table("knowledge_items");
        const open = asks.find({ state: "open" });
        const suggested = knowledge.find({ state: "suggested" });
        for (const item of open) asks.replace(item, { ...item, state: "answered", by, at: now });
        for (const item of suggested) knowledge.replace(item, { ...item, state: "rejected" });
        return { open, suggested };
      });
      return () =>
        store.change((tx) => {
          const asks = tx.table("asks");
          const knowledge = tx.table("knowledge_items");
          for (const original of open) {
            const cleared = asks.get(original.id);
            if (cleared) asks.replace(cleared, original);
          }
          for (const original of suggested) {
            const dismissed = knowledge.get(original.id);
            if (dismissed) knowledge.replace(dismissed, original);
          }
        });
    };
    return {
      server,
      origin,
      clock,
      store,
      runStandIns,
      cookie,
      project,
      empty,
      pipeline,
      asked: shown.id,
      approved,
      knowledge,
      idea,
      missing,
      terminal,
      clearInbox,
      ...runs,
    };
  } catch (error) {
    server.stop();
    throw error;
  }
}
