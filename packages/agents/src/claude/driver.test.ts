import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, Said, StartOptions } from "../interfaces";
import { claude } from "./driver";

const fake = join(import.meta.dir, "fake-claude.ts");
const clean: (() => void)[] = [];
afterEach(() => {
  for (const one of clean.splice(0).reverse()) one();
});
async function talk(more: Partial<StartOptions> = {}, home = mkdtempSync(join(tmpdir(), "runvo-claude-"))) {
  const heard: Said[] = [];
  const session: AgentSession = await claude.start({
    agent: "claude",
    permissions: "allow",
    folder: home,
    tools: { name: "runvo", command: ["cat"] },
    spawn(command, { env }) {
      const real = command[0] === "claude" ? [process.execPath, fake, ...command.slice(1).map((one) => (one.startsWith('{"mcpServers"') ? "{}" : one))] : command;
      const started = Bun.spawn(real, { cwd: home, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: home } });
      clean.push(() => started.kill("SIGKILL"));
      return {
        write: (text) => {
          started.stdin.write(text);
          started.stdin.flush();
        },
        closeInput: () => void started.stdin.end(),
        output: started.stdout,
        errors: started.stderr,
        exited: started.exited,
        kill: () => started.kill("SIGKILL"),
      };
    },
    ...more,
  });
  clean.push(() => rmSync(home, { recursive: true, force: true }));
  const events = session.events[Symbol.asyncIterator]();
  async function until<K extends Said["is"]>(is: K): Promise<Extract<Said, { is: K }>> {
    for (;;) {
      const { value, done } = await events.next();
      if (done) throw new Error(`It ended without "${is}": ${JSON.stringify(heard.at(-1))}`);
      heard.push(value);
      if (value.is === is) return value as Extract<Said, { is: K }>;
    }
  }
  const ready = await until("ready");
  let number = 0;
  const turn = async (script: string, id = `message-${++number}`) => {
    await session.send(script, id);
    return until("turn_ended");
  };
  const shown = () => heard.flatMap((one) => (one.is === "activity" ? [one.activity] : []));
  return { session, home, heard, until, turn, shown, ready };
}

test("starts with only our settings, tells its session and model, and answers", async () => {
  const { turn, ready, home, shown } = await talk({ model: "opus", effort: "high" });
  expect(ready).toEqual({ is: "ready", session: expect.any(String), model: "opus" });
  expect(await turn("think Let me see\nsay Hello")).toEqual({ is: "turn_ended", how: "normal", text: "Hello", calls: { total: 0, open: [], failed: [] } });
  expect(shown().map((one) => [one.kind, one.title])).toEqual([
    ["thinking", "Let me see"],
    ["message", "Hello"],
    ["usage", "10 tokens read, 5 written"],
  ]);
  const args: string[] = JSON.parse(readFileSync(join(home, "projects", "starts"), "utf8"));
  const after = (name: string) => args[args.indexOf(name) + 1];
  expect([after("--setting-sources"), after("--model"), after("--effort"), args.includes("--strict-mcp-config")]).toEqual(["", "opus", "high", true]);
  expect(after("--disallowedTools")?.split(",")).toContain("AskUserQuestion");
});

test("a call is shown while it runs and when it ends, and a failed one is named at the end", async () => {
  const { turn, shown } = await talk();
  const end = await turn("run echo one\nrun echo two; exit 1\nsay Done");
  expect(end.calls).toEqual({ total: 2, open: [], failed: ["echo two; exit 1"] });
  expect(
    shown()
      .filter((one) => one.kind === "command")
      .map(({ status, title, result }) => [status, title, result]),
  ).toEqual([
    ["running", "echo one", undefined],
    ["done", "echo one", "one"],
    ["running", "echo two; exit 1", undefined],
    ["failed", "echo two; exit 1", "two"],
  ]);
});

test("each problem of the provider is told apart, although all say success", async () => {
  const { turn } = await talk();
  expect(await turn("quota")).toMatchObject({ how: "quota", until: 1900000000_000, reason: "You've hit your 5-hour limit" });
  expect(await turn("busy")).toMatchObject({ how: "error", reason: "Server is temporarily limiting requests" });
  expect(await turn("sign-in")).toMatchObject({ how: "sign_in" });
  expect(await turn("no-login")).toMatchObject({ how: "sign_in" });
  expect(await turn("say Fine")).toMatchObject({ how: "normal" });
});

test("a permission waits for its own decision; an allowed command is settled only when it has ended", async () => {
  const { session, until, turn, heard, home } = await talk({ permissions: "ask" });
  await session.send("run sleep 0.3; touch yes\nrun touch no\nsay Done", "first");
  const one = await until("asks");
  expect(one).toMatchObject({ kind: "permission", text: "sleep 0.3; touch yes" });
  expect(await session.decide(one.ask, true)).toEqual({ taken: true });
  expect(await session.decide(one.ask, true)).toEqual({ taken: false });
  expect(await Bun.file(join(home, "yes")).exists()).toBe(false);
  expect((await until("settled")).ask).toBe(one.ask);
  expect(await Bun.file(join(home, "yes")).exists()).toBe(true);
  const two = await until("asks");
  expect(await session.decide(one.ask, true)).toEqual({ taken: false });
  expect(await session.decide(two.ask, false)).toEqual({ taken: true });
  // What you refused never ran, so it isn't among the calls that may have taken effect.
  expect((await until("turn_ended")).calls).toEqual({ total: 2, open: [], failed: [] });
  expect(await Bun.file(join(home, "no")).exists()).toBe(false);
  expect(heard.filter((said) => said.is === "settled")).toHaveLength(2);
  expect(await turn("say More")).toMatchObject({ how: "normal" });
});

test("an interrupted turn names the call without a result, closes its permission, and the next turn works", async () => {
  const { session, until, turn } = await talk({ permissions: "ask" });
  await session.send("start sleep 20\nstart sleep 21\nwait", "first");
  const one = await until("asks");
  const two = await until("asks");
  await session.decide(one.ask, true);
  await session.interrupt();
  expect((await until("settled")).ask).toBe(two.ask);
  expect(await until("turn_ended")).toMatchObject({ how: "error", reason: "It was interrupted.", calls: { total: 2, open: ["sleep 20", "sleep 21"] } });
  expect(await session.decide(two.ask, true)).toEqual({ taken: false });
  expect(await turn("say Again")).toMatchObject({ how: "normal", text: "Again" });
});

test("what it doesn't know is shown as unknown and stops nothing", async () => {
  const { turn, shown } = await talk();
  const end = await turn(
    'raw {"type":"brand_new","a":1}\nraw no json at all\nraw {"type":7}\nraw {"type":"assistant","message":{"content":[{"type":"hologram"}]}}\nraw {"type":"assistant","message":5}\nsay Still here',
  );
  expect(end).toMatchObject({ how: "normal", text: "Still here" });
  expect(
    shown()
      .filter((one) => one.kind === "unknown")
      .map((one) => one.title),
  ).toEqual(["Claude Code: brand_new", "Claude Code said something that can't be read", "Claude Code said something that can't be read", "Claude Code: hologram"]);
});

test("a long result is cut at 32 KB, with a mark", async () => {
  const { turn, shown } = await talk();
  await turn("run head -c 100000 /dev/zero | tr '\\0' ä");
  const result = shown().find((one) => one.kind === "command" && one.status === "done")?.result;
  expect(String(result).length).toBeLessThan(33_000);
  expect(String(result)).toEndWith("bytes in all]");
});

test("a turn that nobody asked for is told, and a message that comes during it gets its own end", async () => {
  const { turn, until, session } = await talk();
  await turn("later 1 sleep 200;say By myself\nsay First");
  await until("began_by_itself");
  await session.send("say Yours", "mine");
  expect(await until("turn_ended")).toMatchObject({ text: "Yours" });
});

test("when the CLI ends in a turn, the turn ends with an error; a conversation that is missing says why", async () => {
  const { turn, session } = await talk();
  expect(await turn("die")).toMatchObject({ how: "error", reason: "Claude Code ended in the middle of its work (code 7)." });
  expect(await session.decide((await import("@runvo/core")).id<"ask">().parse(Bun.randomUUIDv7()), true)).toEqual({ taken: false });
  await expect(talk({ session: crypto.randomUUID() })).rejects.toThrow("No conversation found");
});

test("a conversation goes on after a new start, and `saved` finds a message only with the end of its turn", async () => {
  const first = await talk();
  await first.turn("say One", "one");
  expect(await first.session.saved("one")).toBe(true);
  expect(await first.session.saved("two")).toBe(false);
  await first.session.close();
  const session = first.ready.session ?? "";
  const second = await talk({ session }, first.home);
  expect(second.ready.session).toBe(session);
  await second.turn("say Two", "two");
  expect(await second.session.saved("two")).toBe(true);
  const file = join(first.home, "projects", "-w", `${session}.jsonl`);
  truncateSync(file, readFileSync(file).length - 5);
  expect(await second.session.saved("two")).toBe(false);
  appendFileSync(file, '\n{"type":"assistant","message":{"stop_reason":"tool_use"}}\n');
  expect(await second.session.saved("two")).toBe(false);
  expect(await second.session.saved("one")).toBe(true);
});
