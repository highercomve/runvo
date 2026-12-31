import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFirst, runvoIn } from "./runvo";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const script = (path: string, text: string) => {
  writeFileSync(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
};

/** A folder like an installation, with a pretended Docker first in the path. */
function installation(start: string, { docker = "exit 0", port = 1 } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "runvo-desktop-"));
  folders.push(folder);
  script(join(folder, "docker"), docker);
  script(join(folder, "start"), start);
  writeFileSync(join(folder, ".runvo.env"), `RUNVO_INSTALLATION=x\nRUNVO_PORT=${port}\n`);
  return { folder, env: { PATH: `${folder}:${process.env.PATH}` } };
}

const status = () =>
  Response.json({
    ok: true,
    value: {
      version: "0.1.0",
      api: 1,
      needsSetUp: true,
      signedIn: false,
      problems: [],
      recoveryConfirmed: false,
    },
  });

test("a Runvo that answers isn't started again", async () => {
  using server = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === "/api/system.status"
        ? status()
        : new Response("<title>Runvo</title>"),
  });
  const { folder, env } = installation("touch started", { port: server.port });
  const runvo = runvoIn(folder, env);
  expect(runvo.address()).toBe(`http://localhost:${server.port}`);
  expect(await runvo.start()).toBeUndefined();
  expect(existsSync(join(folder, "started"))).toBe(false);
});

test("after running start, the launcher waits for Runvo's status on the configured port", async () => {
  let probes = 0;
  using server = Bun.serve({
    port: 0,
    fetch: () => (++probes >= 3 ? status() : new Response("hello")),
  });
  const { folder, env } = installation("touch started", { port: server.port });
  renameSync(join(folder, ".runvo.env"), join(folder, "custom.env"));
  const runvo = runvoIn(folder, { ...env, RUNVO_ENV_FILE: "custom.env" });
  expect(runvo.address()).toBe(`http://localhost:${server.port}`);
  expect(await runvo.start()).toBeUndefined();
  expect(existsSync(join(folder, "started"))).toBe(true);
  expect(probes).toBe(3);
});

test("a locked or updating Runvo can show its own explanation", async () => {
  for (const fetch of [
    () =>
      Response.json(
        { ok: false, problems: [{ code: "locked", text: "The database is missing." }] },
        { status: 423 },
      ),
    () =>
      Response.json(
        { ok: false, problems: [{ code: "unavailable", text: "Runvo is being updated." }] },
        { status: 503, headers: { "x-runvo-maintenance": "1" } },
      ),
  ]) {
    using server = Bun.serve({ port: 0, fetch });
    const { folder, env } = installation("touch started; exit 1", { port: server.port });
    expect(await runvoIn(folder, env).start()).toBeUndefined();
    expect(existsSync(join(folder, "started"))).toBe(false);
  }
});

test("another web server on the installation port does not prevent trying to start Runvo", async () => {
  using server = Bun.serve({ port: 0, fetch: () => new Response("hello") });
  const { folder, env } = installation("touch started; echo 'Port already in use.' >&2; exit 1", {
    port: server.port,
  });
  expect(await runvoIn(folder, env).start()).toBe("Port already in use.");
  expect(existsSync(join(folder, "started"))).toBe(true);
});

test("an explicit address also must answer as Runvo", async () => {
  using server = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) });
  const { folder, env } = installation("touch started");
  const address = `http://localhost:${server.port}`;
  expect(await runvoIn(folder, { ...env, RUNVO_ADDRESS: address }).start()).toContain(address);
  expect(existsSync(join(folder, "started"))).toBe(false);
});

test("startup explains missing Docker and a missing start script", async () => {
  const missing = installation("exit 0");
  rmSync(join(missing.folder, "docker"));
  expect(await runvoIn(missing.folder, { PATH: missing.folder }).start()).toContain(
    "Docker was not found",
  );
  const incomplete = installation("exit 0");
  rmSync(join(incomplete.folder, "start"));
  expect(await runvoIn(incomplete.folder, incomplete.env).start()).toContain(
    join(incomplete.folder, "start"),
  );
});

test("startup keeps the cause when the start script prints many service logs", async () => {
  const { folder, env } = installation(
    "echo 'No space left.' >&2; for n in 1 2 3 4 5 6 7 8 9 10 11 12; do echo \"log $n\" >&2; done; exit 1",
  );
  expect(await runvoIn(folder, env).start()).toStartWith("No space left.");
});

test("the reason is told when Runvo can't start", async () => {
  const failing = installation("echo one >&2; echo 'No space left.' >&2; exit 1");
  expect(await runvoIn(failing.folder, failing.env).start()).toBe("one\nNo space left.");
  const noDocker = installation("touch started", { docker: "exit 1" });
  expect(await runvoIn(noDocker.folder, noDocker.env).start()).toStartWith("Docker isn't running");
  expect(existsSync(join(noDocker.folder, "started"))).toBe(false);
  expect(await runvoIn("/nowhere/runvo", {}).start()).toBe(
    "There is no Runvo in this folder yet:\n/nowhere/runvo",
  );
});

test("another Runvo, named by its address, is only shown, never started or stopped", async () => {
  const { folder, env } = installation("touch started");
  const runvo = runvoIn(folder, { ...env, RUNVO_ADDRESS: "http://localhost:1" });
  expect(await runvo.start()).toBe("Nothing answers at http://localhost:1.");
  await runvo.stop();
  expect(existsSync(join(folder, "started"))).toBe(false);
});

test("stop stops the installation", async () => {
  const { folder, env } = installation('echo "$1" > said');
  await runvoIn(folder, env).stop();
  expect(await Bun.file(join(folder, "said")).text()).toBe("stop\n");
});

test("stop reports why it could not stop the installation", async () => {
  const { folder, env } = installation("echo 'Docker is unavailable.' >&2; exit 1");
  expect(await runvoIn(folder, env).stop()).toBe("Docker is unavailable.");
  rmSync(join(folder, "start"));
  expect(await runvoIn(folder, env).stop()).toContain(join(folder, "start"));
});

test("a second app asks the first to open and is not the first", async () => {
  const { folder } = installation("");
  const socket = join(folder, "app.sock");
  writeFileSync(socket, "left behind by an app that was killed");
  const asked = Promise.withResolvers<void>();
  expect(await isFirst(socket, asked.resolve)).toBe(true);
  expect(await isFirst(socket, () => {})).toBe(false);
  await asked.promise;
});
