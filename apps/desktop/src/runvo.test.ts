import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("a Runvo that answers isn't started again", async () => {
  using server = Bun.serve({ port: 0, fetch: () => new Response("hello") });
  const { folder, env } = installation("touch started", { port: server.port });
  const runvo = runvoIn(folder, env);
  expect(runvo.address()).toBe(`http://localhost:${server.port}`);
  expect(await runvo.start()).toBeUndefined();
  expect(existsSync(join(folder, "started"))).toBe(false);
});

test("the reason is told when Runvo can't start", async () => {
  const failing = installation("echo one >&2; echo 'No space left.' >&2; exit 1");
  expect(await runvoIn(failing.folder, failing.env).start()).toBe("one\nNo space left.");
  const noDocker = installation("touch started", { docker: "exit 1" });
  expect(await runvoIn(noDocker.folder, noDocker.env).start()).toStartWith("Docker isn't running");
  expect(existsSync(join(noDocker.folder, "started"))).toBe(false);
  expect(await runvoIn("/nowhere/runvo", {}).start()).toBe("There is no Runvo in this folder yet:\n/nowhere/runvo");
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

test("a second app asks the first to open and is not the first", async () => {
  const { folder } = installation("");
  const socket = join(folder, "app.sock");
  writeFileSync(socket, "left behind by an app that was killed");
  const asked = Promise.withResolvers<void>();
  expect(await isFirst(socket, asked.resolve)).toBe(true);
  expect(await isFirst(socket, () => {})).toBe(false);
  await asked.promise;
});
