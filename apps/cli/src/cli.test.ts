import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../../../package.json";
import { runCli } from "./cli";
import { connectionFile } from "./config";
import { safeJson, safeTerminalText } from "./safe";
import { ALPHA, execution, KEY, RUN, testServer } from "./server.test";

const temp = mkdtempSync(join(tmpdir(), "runvo-cli-test-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
let server = testServer();
let dir = mkdtempSync(join(temp, "c-"));

const connected = () =>
  writeFileSync(connectionFile(dir), JSON.stringify({ address: server.url, key: KEY }));
connected();
afterEach(() => {
  server.stop();
  server = testServer();
  dir = mkdtempSync(join(temp, "c-"));
  connected();
});

/** Runs the program. `during` gets a function that presses Ctrl+C. */
async function runvo(
  argv: string[],
  { key = KEY, color = false, during = (_quit: () => void): unknown => undefined } = {},
) {
  let out = "";
  let err = "";
  let quit = () => {};
  const work = runCli(argv, {
    configDir: dir,
    color,
    stdout: async (text) => {
      out += text;
    },
    stderr: async (text) => {
      err += text;
    },
    readKey: async () => key,
    onInterrupt(handler) {
      quit = handler;
      return () => {};
    },
  });
  void during(() => quit());
  return { code: await work, out, err };
}

test("nothing in a text can control the terminal, fake a line or turn it around", () => {
  expect(safeTerminalText("\x1b[31mred\x1b]0;title\x07\r\u009b2J")).toBe(
    "^[[31mred^[]0;title\\x07^M\\x9b2J",
  );
  expect(safeTerminalText("name\nfake\u202eline\u2028 tab\tä 👩‍💻")).toBe(
    "name\\x0afake\\u202eline\\u2028 tab\tä 👩‍💻",
  );
  const value = { text: "\u009b2J\x7f\u202e\n" };
  expect(safeJson(value)).toMatch(/^[ -~]+\n$/);
  expect(JSON.parse(safeJson(value))).toEqual(value);
});

test("help and check work without a server", async () => {
  expect((await runvo(["--help"])).out).toContain("runvo connect");
  const good = join(temp, "ok.yaml");
  writeFileSync(
    good,
    "version: 1\nname: Demo\nsteps:\n  - { id: s1, type: script, image: alpine, run: echo hi }\n",
  );
  const checked = await runvo(["check", good, "--json"]);
  expect([checked.code, JSON.parse(checked.out)]).toEqual([0, { ok: true, name: "Demo" }]);
  const bad = join(temp, "bad.yaml");
  writeFileSync(bad, "version: 1\nname: Demo\nsteps:\n  - id: a\n    type: scrpt\n");
  expect(await runvo(["check", bad])).toEqual({
    code: 1,
    out: "",
    err: 'line 5, step a: "type" must be script, agent or approval\n',
  });
  expect((await runvo(["check", join(temp, "none.yaml")])).code).toBe(1);
});

test("connecting keeps address and key for this user only, and sends the old key nowhere", async () => {
  writeFileSync(
    connectionFile(dir),
    JSON.stringify({ address: "https://old.example", key: "runvo_old" }),
    { mode: 0o644 },
  );
  expect(await runvo(["connect", `${server.url}/some/page`])).toMatchObject({
    code: 0,
    out: `Connected to ${server.url}\n`,
  });
  expect(server.seen.keys).toEqual([null, `Bearer ${KEY}`]);
  expect(await Bun.file(connectionFile(dir)).json()).toEqual({ address: server.url, key: KEY });
  expect(statSync(connectionFile(dir)).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect((await runvo(["projects"])).code).toBe(0);
});

test("a wrong key changes nothing that is kept", async () => {
  expect((await runvo(["connect", server.url], { key: "runvo_wrong" })).code).toBe(1);
  expect(await Bun.file(connectionFile(dir)).json()).toEqual({ address: server.url, key: KEY });
});

test("the key goes nowhere without https, except on this computer", async () => {
  rmSync(connectionFile(dir));
  for (const address of [
    "http://runvo.example",
    "http://localhost.example",
    "http://192.168.1.2:8080",
    "localhost:8080",
    "nonsense",
  ]) {
    const { code, err } = await runvo(["connect", address]);
    expect([code, err.includes("https://")]).toEqual([1, true]);
  }
  expect(existsSync(connectionFile(dir))).toBe(false);
});

test("a damaged or missing file asks to connect again", async () => {
  for (const text of ["", "{", "null", '{"key":"x"}']) {
    writeFileSync(connectionFile(dir), text);
    expect(await runvo(["projects"])).toMatchObject({
      code: 1,
      err: "Not connected. Run: runvo connect <address>\n",
    });
  }
});

test("names and ids find pipelines on every page; a name that fits two is refused", async () => {
  expect((await runvo(["pipelines"])).out).toBe("p1  Build\np2  Build\np3  Deploy\n");
  expect((await runvo(["pipelines", "Alpha"])).out).toBe("p1  Build\np3  Deploy\n");
  expect((await runvo(["pipelines", ALPHA, "--json"])).out).toContain('"id":"p3"');
  expect(await runvo(["start", "Build"])).toMatchObject({
    code: 1,
    err: 'More than one pipeline is named "Build". Use an id: p1, p2\n',
  });
  expect((await runvo(["pipelines", "Gamma"])).code).toBe(1);
});

test("the CLI waits for maintenance and resumes the command", async () => {
  server.maintenance(true);
  const result = await runvo(["projects", "--json"], {
    during: async () => {
      await Bun.sleep(150);
      server.maintenance(false);
    },
  });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toBeArray();
  expect(result.err).toBe("Runvo is being updated. Waiting for it to come back.\n");
});

test("inputs are sent as the types the pipeline asks for", async () => {
  server.answers["start.now"] = () => ({ run: RUN });
  const started = await runvo([
    "start",
    "Deploy",
    "--input",
    "count=3",
    "--input=dry=true",
    "--input",
    "note=5=6",
  ]);
  expect(started).toEqual({ code: 0, out: `${RUN}\n`, err: "" });
  expect(server.seen.writes).toEqual([
    ["start.now", { pipeline: "p3", inputs: { count: 3, dry: true, note: "5=6" } }],
  ]);
  await runvo(["start", "Deploy", "--input", "count=many"]);
  expect(server.seen.writes[1]?.[1]).toMatchObject({ inputs: { count: "many" } });
});

test("what isn't understood is refused before anything happens", async () => {
  for (const argv of [
    ["start", "Deploy", "--wacth"],
    ["stop", RUN, "another"],
    ["stop", RUN, "--watch"],
    ["start", "Deploy", "--input", "count"],
    ["projects", "Alpha"],
    ["strat", "Deploy"],
    ["start"],
  ])
    expect((await runvo(argv)).code).toBe(1);
  expect(server.seen.writes).toEqual([]);
});

test("the list of runs says when there are more, apart from the JSON", async () => {
  server.answers["run.list"] = () => ({
    items: [{ id: RUN, state: "running", name: "x\nfake" }],
    next: "more",
  });
  expect(await runvo(["runs"])).toEqual({
    code: 0,
    out: `${RUN}  running  x\\x0afake\n`,
    err: "Only the newest 1 runs are shown.\n",
  });
  expect(JSON.parse((await runvo(["runs", "--json"])).out)).toHaveLength(1);
});

test("the list of runs names a real failure before a check that couldn't run", async () => {
  const gap = { name: "types", state: "failed", couldntCheck: true, reason: "volume is in use" };
  const progress = [gap, { name: "rules", state: "failed", reason: "exit code 1" }];
  server.answers["run.list"] = () => ({
    items: [{ id: RUN, state: "failed", name: "Checks", progress }],
  });
  const { out } = await runvo(["runs"]);
  expect(out).toContain("(rules: exit code 1)");
  expect(out).not.toContain("types");
});

test("the list of runs says what each is about and why one failed", async () => {
  const step = {
    name: "verdict",
    state: "failed",
    reason: "exit code 1",
    words: "main moved.\x1b[2J",
  };
  const run = {
    id: RUN,
    state: "failed",
    name: "Validate",
    title: "#56 Desktop app",
    progress: [{ name: "fetch", state: "succeeded" }, step],
  };
  server.answers["run.list"] = () => ({
    items: [run, { ...run, title: undefined, progress: [{ ...step, words: undefined }] }],
  });
  expect((await runvo(["runs"])).out).toBe(
    `${RUN}  failed  #56 Desktop app  (verdict: “main moved.^[[2J”)\n${RUN}  failed  Validate  (verdict: exit code 1)\n`,
  );
});

test("a restart whose code is checked first answers with the new run, or why there is none", async () => {
  const checks = [
    { state: "checking" },
    { state: "started", run: RUN },
    { state: "refused", problem: "The checkout failed." },
  ];
  server.answers["start.get"] = () => checks.shift();
  server.answers["run.press"] = () => ({ id: "old", state: "failed", checking: "again:1" });
  expect(await runvo(["restart", RUN])).toMatchObject({ code: 0, out: `${RUN}  running\n` });
  expect(await runvo(["restart", RUN])).toMatchObject({
    code: 1,
    out: "",
    err: "The checkout failed.\n",
  });
});

test("the exit code of a watched run says whether it succeeded", async () => {
  server.answers["start.now"] = () => ({ run: RUN });
  server.step("one", "succeeded", 1);
  server.say(1, "hello\x1b[2J");
  server.end("succeeded");
  expect(await runvo(["start", "Deploy", "--watch"])).toEqual({
    code: 0,
    out: "hello^[[2J\n[step] one: succeeded\n[run] succeeded\n",
    err: "",
  });
  const json = (await runvo(["watch", RUN, "--json"])).out.trim().split("\n");
  expect(json.map((line) => JSON.parse(line).is)).toEqual(["log", "step", "over"]);
  expect(JSON.parse(json[0] ?? "")).toMatchObject({
    execution: execution(1),
    position: 0,
    text: "hello\x1b[2J",
  });
  server.step("one", "lost");
  server.end("failed");
  expect(await runvo(["watch", RUN])).toMatchObject({
    code: 1,
    out: expect.stringContaining("[step] one: unclear\n[run] failed\n"),
  });
});

test("a watched script that fails says its exit code and its last words", async () => {
  const step = {
    name: "verdict",
    state: "failed",
    reason: "exit code 1",
    words: "main moved.",
    executions: [],
    continuedAnyway: false,
  };
  server.answers["run.get"] = () => ({
    id: RUN,
    name: "Validate",
    state: "failed",
    steps: [step],
    basis: "1",
    buttons: [],
  });
  expect(await runvo(["watch", RUN])).toMatchObject({
    code: 1,
    out: "[step] verdict: failed (exit code 1: main moved.)\n[run] failed\n",
  });
});

test("with more than one step, each line says whose it is", async () => {
  server.step("build", "succeeded", 1);
  server.step("check", "succeeded", 2);
  server.say(1, "one");
  server.say(2, "two");
  server.end("succeeded");
  expect((await runvo(["watch", RUN])).out).toStartWith("build | one\ncheck | two\n");
});

test("Ctrl+C stops only the watching, at once, and is no success", async () => {
  server.step("one", "running", 1);
  const during = async (quit: () => void) => {
    while (!server.open()) await Bun.sleep(5);
    quit();
  };
  expect(await runvo(["watch", RUN], { during })).toMatchObject({
    code: 130,
    err: expect.stringContaining("The run goes on."),
  });
  expect(server.seen.writes).toEqual([]);
});

test("a slow reader of a pipe gets everything", async () => {
  server.stop();
  server = testServer(1000);
  connected();
  server.step("one", "succeeded", 1);
  server.say(1, ...Array.from({ length: 5000 }, () => "x".repeat(100)));
  server.end("succeeded");
  const program = Bun.spawn(
    [
      "bash",
      "-c",
      `"${process.execPath}" "${join(import.meta.dir, "main.ts")}" watch ${RUN} | (sleep 0.5; wc -l); echo \${PIPESTATUS[0]}`,
    ],
    {
      env: { ...process.env, RUNVO_CONFIG_DIR: dir },
    },
  );
  expect((await new Response(program.stdout).text()).trim().split(/\s+/)).toEqual(["5002", "0"]);
});

test("version shows this program's version and everything on the server", async () => {
  const known = { version: "0.0.1", commit: "a".repeat(40), after: 0 };
  server.answers["system.about"] = () => ({
    parts: { server: known, runner: known, proxy: { unknown: "the proxy didn't answer" } },
    schema: 38,
    agents: [{ name: "Codex", version: { version: "0.180.0" } }],
    tools: [],
    added: [
      {
        name: "jq",
        image: "registry.example/jq:1",
        version: { unknown: "this image has no verified version" },
      },
    ],
    underneath: [{ name: "Bun", version: { version: "1.5.0" } }],
  });
  const shown = await runvo(["version"]);
  expect(shown.code).toBe(0);
  for (const line of [
    `Command line: ${version}`,
    "server: 0.0.1, commit aaaaaaa, commit date unknown: the build didn't record a commit date, updated unknown: it wasn't noted yet",
    "proxy: unknown: the proxy didn't answer",
    "Codex: 0.180.0",
    "jq: unknown: this image has no verified version (image registry.example/jq:1)",
    "Bun: 1.5.0",
  ])
    expect(shown.out.split("\n")).toContain(line);
  expect(JSON.parse((await runvo(["version", "--json"])).out)).toMatchObject({
    commandLine: version,
    schema: 38,
  });
  rmSync(connectionFile(dir));
  const alone = await runvo(["version"]);
  expect([alone.code, alone.out]).toEqual([1, `Command line: ${version}\n`]);
  expect(alone.err).toContain("Not connected");
  expect((await runvo(["version", "extra"])).code).toBe(1);
});

test("watch reports an unavailable check with its reason and returns 75", async () => {
  server.answers["run.get"] = () => ({
    id: RUN,
    name: "Validate",
    state: "failed",
    ending: "couldnt_check",
    steps: [
      {
        name: "check",
        state: "failed",
        couldntCheck: true,
        reason: "Chromium is missing.",
        executions: [],
      },
    ],
    basis: "1",
    buttons: [],
  });
  expect(await runvo(["watch", RUN])).toMatchObject({
    code: 75,
    out: "[step] check: couldn’t check (Chromium is missing.)\n[run] couldn’t check\n",
  });
  expect((await runvo(["watch", RUN], { color: true })).out).toContain(
    "[run] \x1b[33mcouldn’t check\x1b[0m",
  );
});

test("stop sends a reason and watch shows the recorded stop", async () => {
  const stop = "Stopped by Owner · Key Laptop · 2026-12-31T12:00:00.000Z · Maintenance";
  server.answers["run.get"] = () => ({
    id: RUN,
    name: "Validate",
    state: "stopped",
    ending: "stopped",
    stop,
    steps: [],
    basis: "1",
    buttons: [],
  });
  server.answers["run.press"] = (input) => {
    expect(input).toMatchObject({ id: RUN, button: "stop_run", stopReason: "Maintenance" });
    return { id: RUN, state: "stopped", stop };
  };
  expect((await runvo(["stop", RUN, "--reason", "Maintenance"])).code).toBe(0);
  expect(await runvo(["watch", RUN])).toMatchObject({
    code: 1,
    out: `[run] stopped · ${stop}\n`,
  });
});

test("runvo lists waiting starts with their reason", async () => {
  const item = { id: "start-1", pipeline: RUN, name: "Build", reason: "Runvo is being updated." };
  server.answers["start.waiting"] = () => ({ items: [item] });
  const result = await runvo(["waiting-starts", "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual([item]);
});
