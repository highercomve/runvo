import { expect, test } from "bun:test";
import { MAX_SKILLS } from "@runvo/core";
import { askIdOf } from "@runvo/fakes";
import { story } from "../agents/story.test";
import { agent, makeWorld, request, script, who } from "../runs/world.test";

const content = (name: string, text: string) => [
  { path: "SKILL.md", text: `---\nname: ${name}\ndescription: Test skill\n---\n${text}` },
];

const made = <T>(result: { ok: true; value: T } | { ok: false; problems: unknown }) => {
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.value;
};

test("skill names are unique and the installation limit includes switched-off skills", async () => {
  const { skills } = makeWorld().live().services;
  const save = (name: string) =>
    skills["skill.save"](who, { files: content(name, "") }, request(name));
  const first = made(await save("skill-0"));
  made(await skills["skill.switch"](who, { id: first.id, on: false }, request("off")));
  expect(await save("skill-0")).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("already has that name") }],
  });
  for (let i = 1; i < MAX_SKILLS; i++) made(await save(`skill-${i}`));
  expect(await save("one-too-many")).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("at most 50") }],
  });
});

test("an agent keeps edited and deleted skills through a checkpoint and restart of the app", async () => {
  const question = "Which way?";
  const s = await story([agent("one"), script("between"), agent("two")], {
    think: (heard, step) => (step === "one" && heard.length === 1 ? { asks: [question] } : {}),
  });
  const save = async (name: string, text: string) =>
    made(await s.services().skills["skill.save"](who, { files: content(name, text) }, s.next())).id;
  const edited = await save("edited", "Before");
  const switched = await save("switched", "Switch me off");
  const deleted = await save("deleted", "Delete me");
  await s.becomes("waiting_input");
  const original = s.launches()[0]?.spec.skills;
  if (!original) throw new Error("No skills launched");
  expect(original.items.map(({ name }) => name)).toEqual(["deleted", "edited", "switched"]);
  const current = made(await s.services().skills["skill.get"](who, { id: edited }, s.next()));
  made(
    await s
      .services()
      .skills["skill.save"](
        who,
        { id: edited, revision: current.revision, files: content("edited", "After") },
        s.next(),
      ),
  );
  made(await s.services().skills["skill.switch"](who, { id: switched, on: false }, s.next()));
  made(await s.services().skills["skill.delete"](who, { id: deleted }, s.next()));
  expect((await s.view()).steps[0]?.skills).toEqual(["deleted", "edited", "switched"]);

  const shim = [...s.world.runner.shims.values()][0];
  if (!shim) throw new Error("No agent container");
  s.world.clock.pass(600_000);
  await s.until(() => shim.commands.some(({ do: work }) => work === "checkpoint"));
  shim.emit({ is: "checkpointed" });
  await s.until(() => s.latest().quiet);
  await s.restart();
  await s.services().runs.reconcile();
  expect(s.world.runner.asked.findLast(({ request }) => request === "tidy_skills")?.what).toEqual([
    [original.hash],
  ]);
  made(
    await s
      .services()
      .inbox["inbox.answer"](who, { id: askIdOf(question), text: "Left" }, s.next()),
  );
  await s.becomes("succeeded", "two");
  expect(s.launches()[1]?.spec.skills).toEqual(original);
  expect(s.launches()[2]?.spec.skills?.items).toEqual([
    { name: "edited", files: content("edited", "After") },
  ]);
  expect(
    [...s.world.runner.executions.values()].find(({ spec }) => spec.kind === "script")?.spec.skills,
  ).toBeUndefined();
  expect((await s.view()).steps.map(({ skills }) => skills)).toEqual([
    ["deleted", "edited", "switched"],
    undefined,
    ["edited"],
  ]);
  await s.services().runs.reconcile();
  expect(s.world.runner.asked.findLast(({ request }) => request === "tidy_skills")?.what).toEqual([
    [],
  ]);
  expect(
    s.world.store.read((tx) => tx.table("skill_revisions").get(current.revision)),
  ).toBeUndefined();
  expect(
    s.world.store.read((tx) =>
      tx
        .table("skill_revisions")
        .find()
        .map(({ name }) => name)
        .sort(),
    ),
  ).toEqual(["edited", "switched"]);
  expect((await s.view()).steps[0]?.skills).toEqual(["deleted", "edited", "switched"]);
});

test("a failed cache sweep does not hold up scripts and is retried during uptime", async () => {
  let sweeps = 0;
  const s = await story([agent("one"), script("two")], {
    think: (heard) => (heard.length === 1 ? { asks: ["Continue?"] } : {}),
    change: () => ({
      tidy_skills: async () => {
        if (++sweeps === 1) throw new Error("Could not remove a directory");
        return null;
      },
    }),
  });
  const skills = s.services().skills;
  const { id } = made(await skills["skill.save"](who, { files: content("review", "") }, s.next()));
  await s.becomes("waiting_input");
  made(await skills["skill.delete"](who, { id }, s.next()));
  await s.services().runs.reconcile();
  expect(sweeps).toBe(1);
  made(
    await s
      .services()
      .inbox["inbox.answer"](who, { id: askIdOf("Continue?"), text: "Yes" }, s.next()),
  );
  await s.becomes("succeeded", "two");
  s.world.clock.pass(60_000);
  await s.until(() => sweeps > 1);
});

test("Resume and Restart choose the newest enabled skills for each new attempt", async () => {
  const s = await story([agent("one")], {
    think: (heard) => (heard.length === 1 ? { how: "timeout" } : {}),
  });
  await s.becomes("failed");
  expect(s.launches()[0]?.spec.skills).toBeUndefined();
  const { id } = made(
    await s.services().skills["skill.save"](who, { files: content("new-skill", "New") }, s.next()),
  );
  made(await s.press("resume_step", "one"));
  await s.becomes("succeeded");
  expect(s.launches()[1]?.spec.skills?.items[0]?.name).toBe("new-skill");
  made(await s.services().skills["skill.delete"](who, { id }, s.next()));
  await s.quiet();
  made(await s.press("restart_step", "one"));
  await s.becomes("failed");
  expect(s.launches()[2]?.spec.skills).toBeUndefined();
  expect((await s.view()).steps[0]?.skills).toBeUndefined();
});
