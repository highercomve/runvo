import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { linesOf, parse } from "../claude/messages";

const home = process.env.CODEX_HOME ?? "";
const session = "0198ab00-0123-7000-8000-0123456789ab";
const rollout = join(home, "sessions", `rollout-${session}.jsonl`);
mkdirSync(join(home, "sessions"), { recursive: true });
const send = (value: object) => console.log(JSON.stringify(value));
const notify = (method: string, params: object) => send({ method, params: { threadId: session, ...params } });
const record = (payload: object) => appendFileSync(rollout, `${JSON.stringify({ type: "event_msg", payload })}\n`);
const request = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z
    .looseObject({
      clientUserMessageId: z.string().optional(),
      input: z.array(z.object({ text: z.string() })).optional(),
    })
    .optional(),
  result: z.object({ decision: z.string().optional() }).optional(),
});
let turnId = "";
let turnNumber = 0;
let asked: { itemId: string; command: string; name: string } | undefined;

function end(text: string, status = "completed", codexErrorInfo?: unknown) {
  if (text) {
    const item = { id: `reply-${turnId}`, type: "agentMessage", text };
    notify("item/completed", { turnId, item });
  }
  record({ type: status === "interrupted" ? "turn_aborted" : "task_complete", turn_id: turnId });
  notify("turn/completed", { turn: { id: turnId, status, ...(codexErrorInfo !== undefined && { error: { codexErrorInfo } }) } });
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
    notify("item/completed", { turnId, item: { type: "commandExecution", id: itemId, command, status: allow ? "completed" : "declined" } });
    end("Done");
  }
  if (method === "initialize") reply({});
  if (method === "thread/start" || method === "thread/resume") {
    await Bun.write(join(home, "settings.json"), JSON.stringify({ args: process.argv.slice(2), params }));
    reply({ thread: { id: session }, model: "actual" });
  }
  if (method === "account/rateLimits/read") reply({ rateLimits: { primary: { usedPercent: 100, resetsAt: 1_900_000_000 } } });
  if (method === "turn/start") {
    if (!turnId) {
      turnId = `turn-${++turnNumber}`;
      record({ type: "task_started", turn_id: turnId });
      notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
    }
    const text = params?.input?.[0]?.text ?? "";
    record({ type: "item_completed", turn_id: turnId, item: { type: "UserMessage", client_id: params?.clientUserMessageId } });
    reply({ turn: { id: turnId } });
    if (text === "die") process.exit(7);
    switch (text) {
      case "hold":
        break;
      case "allow":
      case "deny": {
        const itemId = `command-${turnId}`;
        const command = `touch ${text}`;
        asked = { itemId, command, name: text };
        notify("item/started", { turnId, item: { type: "commandExecution", id: itemId, command } });
        send({ id: `permission-${turnId}`, method: "item/commandExecution/requestApproval", params: { threadId: session, turnId, itemId, command, cwd: home } });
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
