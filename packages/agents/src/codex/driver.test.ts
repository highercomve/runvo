import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Said, StartOptions } from "../interfaces";
import { codex } from "./driver";

const clean: (() => void)[] = [];
afterEach(() => {
  for (const dispose of clean.splice(0).reverse()) dispose();
});

async function talk(more: Partial<StartOptions> = {}, existing?: string) {
  const home = existing ?? mkdtempSync(join(tmpdir(), "runvo-codex-"));
  if (!existing) clean.push(() => rmSync(home, { recursive: true, force: true }));
  const heard: Said[] = [];
  const session = await codex.start({
    agent: "codex",
    folder: home,
    tools: { name: "runvo", command: ["cat"] },
    permissions: "ask",
    spawn(command, { env, cwd }) {
      const argv = command[0] === "codex" ? [process.execPath, join(import.meta.dir, "fake-codex.ts"), ...command.slice(1)] : command;
      const child = Bun.spawn(argv, { env: { ...env, PATH: process.env.PATH, CODEX_HOME: home }, cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      clean.push(() => child.kill("SIGKILL"));
      return {
        write(text) {
          child.stdin.write(text);
          child.stdin.flush();
        },
        closeInput: () => void child.stdin.end(),
        output: child.stdout,
        errors: child.stderr,
        exited: child.exited,
        kill: () => child.kill("SIGKILL"),
      };
    },
    ...more,
  });
  const iterator = session.events[Symbol.asyncIterator]();
  async function until<K extends Said["is"]>(is: K) {
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error(`Codex ended before ${is}`);
      const event = next.value;
      heard.push(event);
      if (event.is === is) return event as Extract<Said, { is: K }>;
    }
  }
  const ready = await until("ready");
  async function turn(text: string) {
    await session.send(text, text);
    return until("turn_ended");
  }
  return { session, ready, until, turn, home, heard, iterator };
}

test("uses an untrusted workspace and tells which model actually ran", async () => {
  const { ready, turn, home, session } = await talk({ model: "wanted", effort: "high" });
  expect(ready.model).toBe("actual");
  expect(await turn("hello")).toMatchObject({ how: "normal", text: "hello" });
  const settings = await Bun.file(join(home, "settings.json")).json();
  expect(settings.args).toEqual(expect.arrayContaining(["features.plugins=false", "features.apps=false", "features.default_mode_request_user_input=false"]));
  expect(settings.params).toMatchObject({ model: "wanted", approvalPolicy: "untrusted", config: { model_reasoning_effort: "high" } });
  expect(settings.args.join(" ")).toContain('trust_level="untrusted"');
  await session.close();
  const defaults = await talk();
  const params = (await Bun.file(join(defaults.home, "settings.json")).json()).params;
  expect(Object.hasOwn(params, "model")).toBe(false);
  expect(Object.hasOwn(params.config, "model_reasoning_effort")).toBe(false);
  await defaults.session.close();
});

test("settles each permission once and waits for the allowed action to end", async () => {
  const { session, until, home } = await talk();
  for (const allow of [true, false]) {
    await session.send(allow ? "allow" : "deny", String(allow));
    const ask = await until("asks");
    expect(ask.text).toContain("touch");
    expect(await Bun.file(join(home, String(allow))).exists()).toBe(false);
    expect(await session.decide(ask.ask, allow)).toEqual({ taken: true });
    expect(await session.decide(ask.ask, allow)).toEqual({ taken: false });
    expect((await until("settled")).ask).toBe(ask.ask);
    expect(await Bun.file(join(home, allow ? "allow" : "deny")).exists()).toBe(allow);
    expect((await until("turn_ended")).calls).toEqual({ total: 1, open: [], failed: [] });
  }
  await session.close();
});

test("keeps the end of an active turn when a second message joins, and detects a cut rollout", async () => {
  const { session, ready, until, turn, home, heard } = await talk();
  await session.send("hold", "one");
  await session.send("joined", "two");
  expect(await until("turn_ended")).toMatchObject({ text: "joined", how: "normal" });
  expect(await session.saved("one")).toBe(true);
  expect(await session.saved("two")).toBe(true);
  expect(await session.saved("missing")).toBe(false);
  expect(await turn("next")).toMatchObject({ text: "next", how: "normal" });
  expect(heard.filter((e) => e.is === "turn_ended")).toHaveLength(2);
  await session.close();
  const resumed = await talk({ session: ready.session }, home);
  expect(resumed.ready.session).toBe(ready.session);
  await resumed.session.close();
  const file = join(home, "sessions", `rollout-${ready.session}.jsonl`);
  truncateSync(file, readFileSync(file).length - 5);
  expect(await session.saved("next")).toBe(false);
  await expect(talk({ session: ready.session }, home)).rejects.toThrow("missing or cut off");
});

test("reports quota, sign-in, overload and network failures, and an interrupted turn", async () => {
  const { session, until, turn } = await talk();
  expect(await turn("quota")).toMatchObject({ how: "quota", until: 1_900_000_000_000 });
  expect(await turn("sign-in")).toMatchObject({ how: "sign_in" });
  expect(await turn("busy")).toMatchObject({ how: "error", reason: "Codex is busy. Try again later." });
  expect(await turn("network")).toMatchObject({ how: "error", reason: "Codex couldn't reach its provider." });
  await session.send("hold", "cancel");
  await session.interrupt();
  expect(await until("turn_ended")).toMatchObject({ how: "error", reason: "It was interrupted." });
  expect(await turn("again")).toMatchObject({ how: "normal" });
  await session.close();
});

test("a process that dies during work gives no end", async () => {
  const { turn } = await talk();
  await expect(turn("die")).rejects.toThrow("Codex ended before turn_ended");
});
