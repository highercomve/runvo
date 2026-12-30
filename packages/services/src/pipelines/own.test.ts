import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  fakeAgents,
  fakeBackend,
  fakeClock,
  fakeFiles,
  fakeLogs,
  fakeStore,
  fakeVault,
} from "@runvo/fakes";
import { makeServices } from "../index";
import { addOwner, request, who } from "../runs/world.test";

const folder = join(import.meta.dir, "../../../../plan/pipelines");
const files = [...new Bun.Glob("*.yml").scanSync(folder)].sort();

// Reading and compiling a pipeline isn't enough: saving it checks more, for example the form of an
// agent's answer.
test.each(files)("Runvo saves %s as it is", async (file) => {
  const ports = {
    store: fakeStore(),
    clock: fakeClock(),
    agents: { ...fakeAgents, list: () => [...fakeAgents.list(), "agy"] },
    backend: fakeBackend(),
    files: fakeFiles(),
    logs: fakeLogs(),
    vault: fakeVault(),
  };
  addOwner(ports);
  const services = makeServices(ports);
  const project = await services.projects["project.save"](
    who,
    { name: "Runvo" },
    request("project"),
  );
  if (!project.ok) throw new Error("The project was not saved.");
  await services.agents["agent.save_model_list"](
    who,
    {
      name: "building",
      levels: [
        [
          { agent: "claude", model: "opus" },
          { agent: "codex", model: "gpt" },
          { agent: "agy", model: "gemini" },
        ],
      ],
    },
    request("models"),
  );
  const yaml = await Bun.file(join(folder, file)).text();
  expect(
    await services.pipelines["pipeline.save"](
      who,
      { project: project.value.id, yaml },
      request("save"),
    ),
  ).toMatchObject({ ok: true });
});
