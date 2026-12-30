import { join } from "node:path";
import { type AttemptState, id, pipelineText, type RunState } from "@runvo/core";
import { serve } from "../../apps/server/src/web";
import { makeServices } from "../../packages/services/src";
import { activityId } from "../../packages/services/src/agents/line";
import {
  fakeBackend,
  fakeChatAgents,
  fakeClock,
  fakeFiles,
  fakeLogs,
  fakeStore,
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
    prompt: Check the guide for missing captions and unclear directions.
  - id: publish
    type: approval
    message: Publish the corrected elevation chart?
`;

const about = {
  build: { version: "1.0.0" },
  schema: 1,
  bun: "1.0.8",
  sqlite: "1.0.9",
  system: "Linux 1.0.0",
  processor: "x64",
  updatedAt: now,
};

async function start(pages: string) {
  const clock = fakeClock(now);
  const store = fakeStore();
  const files = fakeFiles();
  const backend = fakeBackend();
  const services = makeServices({
    store,
    files,
    backend,
    logs: fakeLogs(),
    agents: fakeChatAgents,
    clock,
    about,
  });
  const address = "http://localhost";
  const server = await serve(
    { services, store, files, pages, clock, backend },
    { listener: "local", address, hostname: "127.0.0.1", port: 0 },
  );
  const origin = `http://127.0.0.1:${server.port}`;
  return { clock, store, files, services, address, server, origin };
}

export const worldForFirstUse = start;

export async function world(pages: string) {
  const { clock, store, files, services, address, server, origin } = await start(pages);
  const next = <T extends string>() => id<T>().parse(clock.newId());
  try {
    const code = services.people.setUpCode();
    const password = clock.secret();
    const call = (action: string, input: unknown) =>
      fetch(`${origin}/api/${action}`, {
        method: "POST",
        headers: { origin: address },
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
    const asked = next<"ask">();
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
        images: {},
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
        images: {},
        by,
        at: now,
      });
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
        const end = reason ? begin + 50_000 : undefined;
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
      tx.table("asks").add({
        id: asked,
        run: running.run,
        attempt: running.attempt,
        step: "check-guide",
        project,
        kind: "question",
        title: "Winter route notes",
        text: question,
        choices: ["Include the diversion", "Keep the summer route"],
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
      tx.table("settings").add({
        id: "chat_preferences",
        value: { '["claude","offered"]': { favorite: true, effort: "deep" } },
      });
      tx.table("settings").add({
        id: "main_agent",
        value: { agent: "claude", model: "offered", effort: "deep" },
      });
      const talk = conversation(now).map((message) => ({ ...message, id: clock.newId() }));
      tx.table("conversations").add({
        id: chat,
        request: "pictures",
        title: "Distances in the winter guide",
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
        secretsChat,
        running: running.run,
        failed: failed.run,
        waiting: waiting.run,
        execution: failed.execution,
      };
    });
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
      cookie,
      project,
      empty,
      pipeline,
      asked,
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
