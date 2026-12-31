import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInstallation } from "@runvo/installation";
import { createJournal } from "@runvo/runner";

const folder = mkdtempSync(join(tmpdir(), "runvo-program-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

test("a journal of another installation locks the runner, and nothing is written into its volume", async () => {
  const installation = Bun.randomUUIDv7();
  const at = (name: string) => join(folder, name);
  for (const volume of ["runner", "files", "run"] as const) {
    mkdirSync(at(volume));
    expect(await openInstallation(installation).mark(volume, at(volume))).toMatchObject({
      ok: true,
    });
  }
  createJournal(join(at("runner"), "runner.db"), Bun.randomUUIDv7(), 1);
  const state = () =>
    readdirSync(at("runner")).map((name) => [
      name,
      Bun.hash(readFileSync(join(at("runner"), name))),
    ]);
  const before = state();
  const socket = join(at("run"), "runner.sock");
  const program = Bun.spawn(["bun", join(import.meta.dir, "index.ts")], {
    env: {
      ...process.env,
      RUNVO_INSTALLATION: installation,
      RUNVO_RUNNER_FOLDER: at("runner"),
      RUNVO_FILES_FOLDER: at("files"),
      RUNVO_FILES_VOLUME: "none",
      RUNVO_PROXY_CONTAINER: "none",
      RUNVO_HELPER_IMAGE: "none",
      RUNVO_RUNNER_SOCKET: socket,
      RUNVO_SERVER_USER: String(process.getuid?.()),
    },
    stderr: "pipe",
  });
  try {
    const ask = () =>
      fetch("http://runner/collect", {
        unix: socket,
        method: "POST",
        body: JSON.stringify([Bun.randomUUIDv7()]),
      }).then((answer) => answer.text());
    let answer = "";
    for (const end = Date.now() + 10_000; !answer && Date.now() < end; await Bun.sleep(50))
      answer = await ask().catch(() => "");
    expect(answer).toContain("another installation");
    expect(state()).toEqual(before);
  } finally {
    const start = Date.now();
    program.kill("SIGTERM");
    const code = await program.exited;
    expect(code).toBe(0);
    expect(Date.now() - start).toBeLessThan(1000);
  }
}, 20_000);

test("a runner with only glab checks ownership of the tool logins volume", async () => {
  const installation = Bun.randomUUIDv7();
  const root = join(folder, installation);
  const at = (name: string) => join(root, name);
  for (const volume of ["runner", "files", "run"] as const) {
    mkdirSync(at(volume), { recursive: true });
    expect(await openInstallation(installation).mark(volume, at(volume))).toMatchObject({
      ok: true,
    });
  }
  createJournal(join(at("runner"), "runner.db"), installation, 1);
  const socket = join(at("run"), "runner.sock");
  const docker = Bun.serve({
    unix: at("docker.sock"),
    fetch(request) {
      if (new URL(request.url).pathname === `/v1.48/volumes/${installation}-tool-logins`)
        return Response.json({ Labels: { "runvo.volume": "tool-logins" } });
      return Response.json([]);
    },
  });
  const program = Bun.spawn(["bun", join(import.meta.dir, "index.ts")], {
    env: {
      ...process.env,
      RUNVO_INSTALLATION: installation,
      RUNVO_DOCKER_SOCKET: at("docker.sock"),
      RUNVO_RUNNER_FOLDER: at("runner"),
      RUNVO_FILES_FOLDER: at("files"),
      RUNVO_FILES_VOLUME: "none",
      RUNVO_PROXY_CONTAINER: "none",
      RUNVO_HELPER_IMAGE: "none",
      RUNVO_TOOL_GH_IMAGE: "",
      RUNVO_TOOL_GLAB_IMAGE: "sha256:" + "a".repeat(64),
      RUNVO_TOOL_LOGINS_FOLDER: at("tool-logins"),
      RUNVO_RUNNER_SOCKET: socket,
      RUNVO_SERVER_USER: String(process.getuid?.()),
    },
    stderr: "pipe",
  });
  try {
    const ask = () =>
      fetch("http://runner/usage", { unix: socket, method: "POST", body: "[]" }).then((answer) =>
        answer.text(),
      );
    let answer = "";
    for (const end = Date.now() + 5_000; !answer && Date.now() < end; await Bun.sleep(50))
      answer = await ask().catch(() => "");
    expect(answer).toContain("The tool-logins volume does not belong to this installation.");
  } finally {
    program.kill("SIGTERM");
    await program.exited;
    docker.stop(true);
  }
}, 10_000);
