// A secret through the real database, keys and logs. Only the runner is a fake.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Caller, FileId, RequestId, UserId } from "@runvo/core";
import { ok } from "@runvo/core";
import { createStore, openFiles, openLogs, openStore, openVault } from "@runvo/db";
import { fakeBackend, fakeClock } from "@runvo/fakes";
import { makeServices, UNREADABLE } from "@runvo/services";

const who: Caller = {
  actor: { user: "01890000-0000-7000-8000-000000000009" as UserId },
  entry: "app",
};

const request = (name: string) => name as RequestId;
const FILE = "01900000-0000-7000-8000-00000000000f" as FileId;
// A real database takes some seconds to make.
setDefaultTimeout(30_000);
const made: string[] = [];
afterEach(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function rig(secrets: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), "runvo-secrets-"));
  made.push(folder);
  for (const name of ["keys", "logs", "files"]) mkdirSync(join(folder, name));
  createStore(join(folder, "app.db"), undefined, 1024 * 1024);
  const store = openStore(join(folder, "app.db"), undefined, 1024 * 1024);
  const logs = openLogs(join(folder, "logs"));
  const backend = fakeBackend();
  const clock = fakeClock();
  const vault = openVault(store, join(folder, "keys"));
  if (!vault.ok) throw new Error("no vault");
  const begin = (withKeys: boolean) => {
    const services = makeServices({
      store,
      logs,
      files: openFiles(join(folder, "files")),
      backend,
      clock,
      ...(withKeys && { vault: vault.value }),
    });
    void services.runs.reconcile();
    return { services, work: services.runs.work() };
  };
  let server = begin(true);
  for (const [name, value] of Object.entries(secrets))
    await server.services.connections["secret.save"](who, { name, value }, request(name));
  const project = await server.services.projects["project.save"](
    who,
    { name: "site" },
    request("project"),
  );
  if (!project.ok) throw new Error("no project");
  const yaml = `version: 1\nname: Build\nsteps:\n  - id: one\n    type: script\n    image: alpine:3\n    run: ./one.sh\n    secrets: [${Object.keys(secrets).join(", ")}]\n`;
  const pipeline = await server.services.pipelines["pipeline.save"](
    who,
    { project: project.value.id, yaml },
    request("pipeline"),
  );
  if (!pipeline.ok) throw new Error("no pipeline");
  const until = async (done: () => boolean) => {
    // By the real clock: on a busy disk one round can take long.
    for (const end = Date.now() + 30_000; Date.now() < end && !done(); ) {
      await new Promise((next) => setTimeout(next, 5));
      clock.pass(100);
    }
    expect(done()).toBe(true);
  };
  const started = await server.services.starts["start.now"](
    who,
    { pipeline: pipeline.value.id, inputs: {} },
    request("start"),
  );
  const run = started.ok ? started.value.run : undefined;
  if (!run) throw new Error("not started");
  await until(() => backend.executions.size === 1);
  const [one] = backend.executions.keys();
  if (!one) throw new Error("nothing runs");
  const lines = () => logs.read(one, 0, 1000);
  const attempt = () => store.read((tx) => tx.table("runs").get(run))?.facts.attempts[0];
  return {
    ...{ store, backend, one, until, lines, attempt },
    restart: async (withKeys: boolean) => {
      await (await server.work).stop();
      server = begin(withKeys);
    },
    over: () =>
      until(
        () =>
          store.read((tx) => tx.table("executions").get(one))?.logOver === true &&
          ["succeeded", "failed"].includes(attempt()?.state ?? ""),
      ),
    artifacts: () => store.read((tx) => tx.table("artifacts").find()).map(({ name }) => name),
    /** Everything on the disk except the key itself. */
    disk: () =>
      readdirSync(folder, { recursive: true, withFileTypes: true }).flatMap((entry) =>
        entry.isFile() && !entry.parentPath.endsWith("keys")
          ? [readFileSync(join(entry.parentPath, entry.name))]
          : [],
      ),
    end: async () => {
      await (await server.work).stop();
      store.close();
    },
  };
}

test("a secret is nowhere on the disk: not in the log, the result, the names of files or the reason of an end", async () => {
  const values = { TOKEN: "kX9-first-secret", LONGER: "secret-and-more-Zq7" };
  const joined = "kX9-first-secret-and-more-Zq7";
  const { store, backend, one, until, lines, over, attempt, artifacts, disk, end } =
    await rig(values);
  expect(backend.executions.get(one)?.spec.secrets.map(({ value }) => value)).toEqual(
    Object.values(values),
  );
  backend.collect = async () =>
    ok({
      output: `made with ${values.TOKEN}`,
      artifacts: [{ id: FILE, name: `${values.TOKEN}.txt`, size: 0 }],
    });
  backend.read_artifact = async function* () {};
  backend.say(one, `both ${joined}.`);
  backend.say(one, `cut ${values.TOKEN.slice(0, 8)}`);
  // The rest of the cut one comes after the server has read the first half.
  await until(() => (store.read((tx) => tx.table("executions").get(one))?.position ?? 0) > 0);
  backend.say(one, "beside it", "err");
  backend.say(one, values.TOKEN.slice(8));
  backend.say(one, Buffer.from(values.TOKEN).toString("base64"));
  backend.end(one, { success: true });
  await over();
  expect((await lines()).map(({ text }) => text)).toEqual([
    `both ${"*".repeat(joined.length)}.`,
    "cut ********",
    "beside it",
    "********",
    "*".repeat(24),
  ]);
  expect(attempt()?.output).toBe(`made with ${"*".repeat(values.TOKEN.length)}`);
  expect(artifacts()).toEqual([`${"*".repeat(values.TOKEN.length)}.txt`]);
  for (const bytes of disk())
    for (const text of [...Object.values(values), values.TOKEN.slice(0, 8), "more-Zq7"])
      expect(bytes.includes(text)).toBe(false);
  await end();
});

test("the reason of an end hides a secret too", async () => {
  const TOKEN = "kX9-first-secret";
  const { backend, one, over, attempt, disk, end } = await rig({ TOKEN });
  await backend.stop(one, `${TOKEN} was refused`);
  await over();
  expect(attempt()?.reason).toBe(`${"*".repeat(TOKEN.length)} was refused`);
  for (const bytes of disk()) expect(bytes.includes(TOKEN)).toBe(false);
  await end();
});

test("a server that started without its key shows nothing of a run that has a secret", async () => {
  const TOKEN = "kX9-first-secret";
  const { backend, one, restart, over, lines, attempt, disk, end } = await rig({ TOKEN });
  await restart(false);
  backend.say(one, `it is ${TOKEN}`);
  backend.end(one, { success: true, output: TOKEN });
  await over();
  expect((await lines()).map(({ text }) => text)).toEqual([UNREADABLE]);
  expect(attempt()).toMatchObject({ state: "failed", reason: UNREADABLE });
  for (const bytes of disk()) expect(bytes.includes(TOKEN)).toBe(false);
  await end();
});
