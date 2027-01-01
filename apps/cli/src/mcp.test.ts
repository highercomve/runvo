import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import root from "../../../package.json";
import { saveConnection } from "./config";
import { execution, KEY, RUN, testServer } from "./server.test";

test("MCP negotiates over stdio and a waiting call loses access when its key is revoked", async () => {
  const server = testServer();
  const dir = await mkdtemp(join(tmpdir(), "runvo-mcp-"));
  await saveConnection(dir, { address: server.url, key: KEY });
  const cli = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "mcp"], {
    env: { ...process.env, RUNVO_CONFIG_DIR: dir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = cli.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  const send = (id: number, method: string, params: object = {}) => {
    cli.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    cli.stdin.flush();
  };

  const receive = async () => {
    while (!pending.includes("\n")) {
      const part = await reader.read();
      if (part.done) throw new Error("MCP closed before answering.");
      pending += part.value;
    }
    const line = pending.slice(0, pending.indexOf("\n"));
    pending = pending.slice(line.length + 1);
    return JSON.parse(line);
  };

  const call = (id: number, name: string, args: object) =>
    send(id, "tools/call", { name, arguments: args });
  try {
    send(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(await receive()).toMatchObject({
      id: 1,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "runvo", version: root.version },
      },
    });
    send(2, "tools/list");
    const listed = (await receive()).result.tools;
    expect(listed.map(({ name }: { name: string }) => name)).toContain("propose_pipeline");
    expect(listed.map(({ name }: { name: string }) => name)).toContain("request_secret");
    for (const { inputSchema } of listed) {
      expect(inputSchema.type).toBe("object");
      for (const keyword of ["anyOf", "oneOf", "allOf"])
        expect(Object.hasOwn(inputSchema, keyword)).toBe(false);
    }
    const version = "io.modelcontextprotocol/protocolVersion";
    send(6, "tools/list", { _meta: { [version]: "1900-01-01" } });
    const mismatch = await receive();
    expect(mismatch).toMatchObject({
      id: 6,
      error: { code: -32022, data: { requested: "1900-01-01" } },
    });
    const supported = mismatch.error.data.supported;
    expect(supported).toContain("2026-07-28");
    send(7, "tools/list", { _meta: { [version]: supported[0] } });
    expect(await receive()).toMatchObject({ id: 7, result: { resultType: "complete" } });
    send(8, "server/discover");
    expect(await receive()).toMatchObject({ id: 8, result: { resultType: "complete" } });
    server.answers["start.get"] = () => ({
      state: "refused",
      problem: "The repository is outside the trusted list.",
      target: { project: RUN, pipeline: RUN },
    });
    call(9, "get_start", { id: "checking" });
    expect(JSON.parse((await receive()).result.content[0].text)).toMatchObject({
      problem: "The repository is outside the trusted list.",
      url: `${server.url}/projects/${RUN}/pipelines/${RUN}`,
    });
    const waiting = {
      id: "checking",
      pipeline: RUN,
      name: "Validate",
      reason: "Runvo is being updated.",
    };
    server.answers["start.waiting"] = () => ({ items: [waiting] });
    call(43, "list_waiting_starts", { pipeline: RUN });
    expect(JSON.parse((await receive()).result.content[0].text)).toEqual({ items: [waiting] });
    const progress = [
      { name: "verdict", state: "failed", reason: "exit code 1", words: "main moved." },
      { name: "lint", state: "failed", reason: "exit code 2", continuedAnyway: true },
    ];
    const failed = {
      id: RUN,
      name: "Validate",
      title: "#56 Desktop app",
      state: "failed",
      trust: "trusted",
      progress,
    };
    server.answers["run.list"] = () => ({
      items: [
        failed,
        {
          ...failed,
          trust: "untrusted",
          title: "outside",
          progress: [{ ...progress[0], words: "outside" }],
        },
      ],
    });
    call(11, "list_runs", {});
    const runs = (await receive()).result.content[0].text;
    expect(JSON.parse(runs).items[0]).toMatchObject({ name: "Validate", title: "#56 Desktop app" });
    expect(JSON.parse(runs).items[0].failed).toEqual([
      { name: "verdict", reason: "exit code 1", words: "main moved." },
    ]);
    expect(runs).not.toContain("outside");
    server.answers["run.list"] = () => ({
      items: [
        {
          ...failed,
          ending: "couldnt_check",
          progress: [
            { name: "types", state: "failed", couldntCheck: true, reason: "The disk is full." },
          ],
        },
      ],
    });
    call(41, "list_runs", {});
    expect(JSON.parse((await receive()).result.content[0].text).items[0]).toMatchObject({
      ending: "couldnt_check",
      failed: [],
      couldntCheck: [{ name: "types", reason: "The disk is full." }],
    });
    const stop = "Stopped by Owner · Key Laptop · Maintenance";
    server.answers["run.press"] = (input) => {
      expect(input).toMatchObject({ id: RUN, button: "stop_run", stopReason: "Maintenance" });
      return { id: RUN, state: "stopped", stop };
    };
    call(42, "stop_run", { id: RUN, stopReason: "Maintenance" });
    expect(JSON.parse((await receive()).result.content[0].text)).toMatchObject({
      state: "stopped",
      stop,
    });
    server.answers["run.inspect"] = () => ({
      run: { id: RUN, state: "running" },
      questions: [],
      needsOwner: false,
    });
    server.answers["run.page"] = ({ before }) => ({
      text: before ? "older" : `newer ${KEY}`,
      ...(before ? {} : { next: "older" }),
    });
    call(3, "read_step", { id: RUN, execution: execution(1) });
    const page = (await receive()).result.content[0].text;
    expect(page).toContain("newer");
    expect(page.includes(KEY)).toBe(false);
    const yaml = `version: 1\nname: Large pipeline\n# ${"λ".repeat(25_000)}\n`;
    server.answers["pipeline.get"] = () => ({
      id: RUN,
      project: RUN,
      version: 1,
      name: "Large pipeline",
      yaml,
    });
    let offset: number | undefined = 0;
    let combined = "";
    do {
      call(12, "get_pipeline", { id: RUN, version: 1, offset });
      const { result } = await receive();
      expect(result.isError).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(50_000);
      const page = JSON.parse(result.content[0].text);
      combined += page.yaml;
      offset = page.nextOffset;
    } while (offset !== undefined);
    expect(combined).toBe(yaml);

    const steps = Array.from({ length: 60 }, (_, i) => ({
      name: `Step ${i}`,
      detail: "λ".repeat(600),
    }));
    const agents = Array.from({ length: 55 }, (_, i) => ({
      agent: `Agent ${i}`,
      models: [{ name: "😀".repeat(400) }],
    }));
    server.answers["run.inspect"] = () => ({
      run: { id: RUN, state: "running", steps },
      questions: [],
      needsOwner: false,
    });
    server.answers["pipeline.catalog"] = () => ({ agents });
    server.answers["pipeline.proposal"] = () => ({ problems: steps });
    server.answers["pipeline.propose"] = () => ({ id: RUN, state: "open", problems: steps });
    const logText = "漢".repeat(17_000);
    server.answers["run.page"] = () => ({ text: logText });
    call(14, "propose_pipeline", {
      project: RUN,
      id: RUN,
      yaml,
      why: "Check the proposed pipeline.",
    });
    const proposed = (await receive()).result;
    expect(proposed.isError).toBe(false);
    expect(JSON.parse(proposed.content[0].text)).toMatchObject({
      id: RUN,
      next: expect.stringContaining("get_proposal"),
    });
    for (const [name, input, field, expected] of [
      ["get_run", { id: RUN }, "steps", steps],
      ["pipeline_catalog", { project: RUN }, "agents", agents],
      ["get_proposal", { id: RUN }, "problems", steps],
      ["read_step", { id: RUN, execution: execution(1) }, null, logText],
    ] as const) {
      let offset: number | undefined;
      let json = "";
      do {
        call(13, name, { ...input, offset });
        const { result } = await receive();
        expect(result.isError).toBe(false);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(50_000);
        const page = JSON.parse(result.content[0].text);
        expect(page.encoding).toBe("json-text");
        json += page.text;
        offset = page.nextOffset;
      } while (offset !== undefined);
      const value = JSON.parse(json);
      if (field === null) expect(value).toEndWith(expected);
      else expect(value[field]).toEqual(expected);
    }
    call(4, "wait_run", { id: RUN, seconds: 30 });
    await Bun.sleep(350);
    server.revoke();
    const answer = await receive();
    expect(answer).toMatchObject({ id: 4, result: { isError: true } });
    expect(JSON.stringify(answer).includes(KEY)).toBe(false);
    call(10, "get_run", { id: RUN });
    cli.stdin.end();
    expect(await receive()).toMatchObject({ id: 10, result: { isError: true } });
    expect(await cli.exited).toBe(0);
  } finally {
    cli.kill();
    await cli.exited;
    server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("artifact download reports a key revoked after the artifact was listed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runvo-mcp-download-"));
  let revoked = false;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      expect(request.headers.get("authorization") === `Bearer ${KEY}`).toBe(true);
      const out = (value: unknown) => Response.json({ ok: true, value });
      if (path === "/api/system.status") return out({ api: 1, signedIn: !revoked });
      if (path === "/api/run.inspect") return out({ run: { id: RUN, state: "succeeded" } });
      if (path === "/api/run.files")
        return out([{ id: RUN, name: "file.txt", size: 1, preview: "text" }]);
      if (path === `/api/files/${RUN}`) revoked = true;
      return Response.json(
        { ok: false, problems: [{ code: "signed_out", text: "Key revoked." }] },
        { status: revoked ? 401 : 500 },
      );
    },
  });
  const address = `http://127.0.0.1:${server.port}`;
  try {
    await saveConnection(dir, { address, key: KEY });
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_artifact", arguments: { id: RUN, name: "file.txt" } },
    });
    const cli = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "mcp"], {
      env: { ...process.env, RUNVO_CONFIG_DIR: dir },
      stdin: new Blob([request + "\n"]),
      stdout: "pipe",
    });
    expect(JSON.parse(await new Response(cli.stdout).text())).toMatchObject({
      id: 1,
      result: { isError: true, content: [{ text: expect.stringContaining(`${address}/keys`) }] },
    });
    expect(await cli.exited).toBe(0);
    expect(revoked).toBe(true);
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a refusal names the page where the owner can change it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runvo-mcp-pages-"));
  let text = "";
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({ ok: false, problems: [{ code: "not_allowed", text }] }, { status: 403 }),
  });
  const address = `http://127.0.0.1:${server.port}`;
  try {
    await saveConnection(dir, { address, key: KEY });
    for (const [refusal, page] of [
      ["You aren't allowed to do this.", "/keys"],
      ["The owner can allow proposals on the Keys page.", "/keys"],
      ["This key has 20 open proposals. The owner can review them in the Inbox.", "/inbox"],
      ["The owner must review this untrusted run before starting it again.", `/runs/${RUN}`],
    ] as const) {
      text = refusal;
      const request = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_run", arguments: { id: RUN } },
      });
      const cli = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "mcp"], {
        env: { ...process.env, RUNVO_CONFIG_DIR: dir },
        stdin: new Blob([`${request}\n`]),
        stdout: "pipe",
      });
      expect(JSON.parse(await new Response(cli.stdout).text()).result.content[0].text).toBe(
        `${refusal} The owner can review this in Runvo at ${address}${page}.`,
      );
      await cli.exited;
    }
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
