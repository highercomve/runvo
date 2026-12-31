import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { linesOf, parse } from "../claude/messages";
import { fakeMcp, mcpCommand, printSecretFile } from "../fake-mcp";

const home = process.env.RUNVO_FAKE_HOME ?? process.env.CODEX_HOME ?? "";
const session = "0198ab00-0123-7000-8000-0123456789ab";
const rollout = join(home, "sessions", `rollout-${session}.jsonl`);
mkdirSync(join(home, "sessions"), { recursive: true });
const send = (value: object) => console.log(JSON.stringify(value));

const notify = (method: string, params: object) =>
  send({ method, params: { threadId: session, ...params } });

const record = (payload: object) =>
  appendFileSync(rollout, `${JSON.stringify({ type: "event_msg", payload })}\n`);

const request = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z
    .looseObject({
      clientUserMessageId: z.string().optional(),
      input: z.array(z.looseObject({ text: z.string().optional() })).optional(),
    })
    .nullish(),
  result: z.object({ decision: z.string().optional() }).optional(),
});

let turnId = "";
let paginated = true;
let runvo: z.infer<typeof mcpCommand> | undefined;
let turnNumber = 0;
let asked: { itemId: string; command: string; name: string } | undefined;

function end(text: string, status = "completed", codexErrorInfo?: unknown) {
  if (text) {
    const item = { id: `reply-${turnId}`, type: "agentMessage", text };
    notify("item/completed", { turnId, item });
  }
  record({ type: status === "interrupted" ? "turn_aborted" : "task_complete", turn_id: turnId });
  notify("turn/completed", {
    turn: {
      id: turnId,
      status,
      ...(codexErrorInfo !== undefined && { error: { codexErrorInfo } }),
    },
  });
  turnId = "";
}

for await (const line of linesOf(Bun.stdin.stream())) {
  const message = request.safeParse(parse(line)).data;
  if (!message) continue;
  const { id, method, params, result } = message;
  const reply = (result: object) => send({ id, result });
  if (!method && asked) {
    const { itemId, command, name } = asked;
    asked = undefined;
    notify("serverRequest/resolved", { requestId: id });
    await Bun.sleep(25);
    const allow = result?.decision === "accept";
    if (allow) writeFileSync(join(home, name), "");
    const status = allow ? "completed" : "declined";
    const output = allow ? { exitCode: 0, aggregatedOutput: "" } : { aggregatedOutput: "Refused" };
    record({
      type: "item_completed",
      turn_id: turnId,
      item: {
        type: "CommandExecution",
        id: itemId,
        command,
        status,
        aggregated_output: output.aggregatedOutput,
      },
    });
    notify("item/completed", {
      turnId,
      item: { type: "commandExecution", id: itemId, command, status, ...output },
    });
    end("Done");
  }
  if (method === "initialize") reply({});
  if (method === "thread/start" || method === "thread/resume") {
    runvo = z
      .object({ config: z.object({ mcp_servers: z.object({ runvo: mcpCommand }) }) })
      .safeParse(params).data?.config.mcp_servers.runvo;
    if (!existsSync(rollout))
      appendFileSync(
        rollout,
        `${JSON.stringify({ type: "session_meta", payload: { history_mode: params?.historyMode } })}\n`,
      );
    paginated =
      (await Bun.file(rollout).text()).split("\n", 1)[0]?.includes('"history_mode":"paginated"') ??
      false;
    await Bun.write(
      join(home, "settings.json"),
      JSON.stringify({ args: process.argv.slice(2), params }),
    );
    reply({ thread: { id: session }, model: "actual" });
  }
  if (method === "account/rateLimits/read") {
    reply({
      ...(params === null && { accountId: "example-account" }),
      rateLimits: {
        primary: {
          usedPercent: 100,
          ...(params === null && { windowDurationMins: 300 }),
          ...(existsSync(join(home, "no-reset")) ? {} : { resetsAt: 1_900_000_000 }),
        },
      },
    });
  }
  if (method === "turn/start") {
    if (!turnId) {
      turnId = `turn-${process.pid}-${++turnNumber}`;
      record({ type: "task_started", turn_id: turnId });
      notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
    }
    const text = params?.input?.[0]?.text ?? "";
    await Bun.write(join(home, "input.json"), JSON.stringify(params?.input));
    record({
      type: "item_completed",
      turn_id: turnId,
      item: { type: "UserMessage", client_id: params?.clientUserMessageId },
    });
    reply({ turn: { id: turnId } });
    if (text === "die") process.exit(7);
    if (text.startsWith("mcp ")) {
      const item = {
        id: `mcp-${turnId}`,
        type: "mcpToolCall",
        server: "runvo",
        tool: "",
        arguments: {},
      };
      const result = await fakeMcp(runvo, text.slice(4), (input) => {
        Object.assign(item, { tool: input.name, arguments: input.arguments });
        notify("item/started", { turnId, item });
      });
      notify("item/completed", { turnId, item: { ...item, status: "completed", result } });
      const printed = printSecretFile(text.slice(4), result);
      if (printed)
        record({
          type: "item_completed",
          turn_id: turnId,
          item: { type: "AgentMessage", text: printed },
        });
      end(printed ?? "Done");
      continue;
    }
    switch (text) {
      case "plan":
        for (const status of ["inProgress", "completed"])
          notify("turn/plan/updated", { turnId, plan: [{ step: "One", status }] });
        end("Planned");
        break;
      case "stream reply":
        notify("item/agentMessage/delta", { turnId, itemId: `reply-${turnId}`, delta: "Partial" });
        end("Partial reply");
        break;
      case "hold":
        break;
      case "allow":
      case "deny": {
        const itemId = `command-${turnId}`;
        const command = `touch ${text}`;
        asked = { itemId, command, name: text };
        notify("item/started", { turnId, item: { type: "commandExecution", id: itemId, command } });
        send({
          id: `permission-${turnId}`,
          method: "item/commandExecution/requestApproval",
          params: { threadId: session, turnId, itemId, command, cwd: home },
        });
        break;
      }
      case "search": {
        const id = "ws_fixture";
        const action = { type: "search", query: "fixture" };
        const results = [{ title: "fixture" }];
        if (paginated)
          record({
            type: "item_completed",
            turn_id: turnId,
            item: { type: "WebSearch", id, query: "fixture", action, results },
          });
        else record({ type: "web_search_end", call_id: id, query: "fixture", action, results });
        notify("item/completed", {
          turnId,
          item: { type: "webSearch", id, query: "fixture", action, results },
        });
        end("Done");
        break;
      }
      case "patch": {
        const id = "patch_fixture";
        const status = "completed";
        if (paginated)
          record({
            type: "item_completed",
            turn_id: turnId,
            item: { type: "FileChange", id, status, stdout: "Success.", stderr: "", changes: {} },
          });
        else
          record({
            type: "patch_apply_end",
            turn_id: turnId,
            call_id: id,
            status,
            stdout: "Success.",
            stderr: "",
            success: true,
            changes: {},
          });
        notify("item/completed", { turnId, item: { type: "fileChange", id, status, changes: [] } });
        end("Done");
        break;
      }
      case "quota":
        end("", "failed", "usageLimitExceeded");
        break;
      case "sign-in":
        end("", "failed", "unauthorized");
        break;
      case "busy":
        end("", "failed", "serverOverloaded");
        break;
      case "network":
        end("", "failed", { responseStreamConnectionFailed: { httpStatusCode: null } });
        break;
      default:
        end(text);
    }
  }
  if (method === "turn/interrupt") {
    reply({});
    if (turnId && params?.turnId === turnId) end("", "interrupted");
  }
}
