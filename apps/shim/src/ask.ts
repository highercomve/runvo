// The CLI starts this MCP server as the agent’s user. It hands questions and suggestions to the shim.
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { parse } from "./lines";

const field = (value: unknown, name: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined);
const say = (id: unknown, result: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
const tool = {
  name: "ask_human",
  description:
    "Ask the owner of this task a question when you can't decide something yourself. It returns at once: the answer comes as the next message, after you have ended your turn. Give choices if there are only a few possible answers.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "The whole question. The owner sees only this text." },
      choices: { type: "array", items: { type: "string" }, description: "Possible answers, if there are only a few." },
    },
    required: ["question"],
  },
};
const memoryTool = {
  name: "remember",
  description: "Suggest a memory for the owner to review. Would this go wrong again without it, and can't it be read from the code? Keep only what a later step needs.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", maxLength: 120, description: "One line." },
      applies_when: { type: "string", maxLength: 300, description: "One sentence: when does this matter?" },
      body: { type: "string", maxLength: 4000, description: "A few lines." },
    },
    required: ["title", "applies_when", "body"],
    additionalProperties: false,
  },
};
const suggest = process.argv[3] === "--remember";
const ask = (question: unknown) =>
  new Promise<{ text: string; isError: boolean }>((resolve) => {
    let answer = "";
    const shim = connect(`\0${process.argv[2]}`, () => shim.write(`${JSON.stringify(question)}\n`));
    shim.on("data", (data) => {
      answer += data;
    });
    shim.on("error", () => shim.destroy());
    shim.on("close", () => {
      const text = field(parse(answer), "text");
      resolve({ text: typeof text === "string" ? text : "Your question wasn't sent. Try again.", isError: field(parse(answer), "sent") !== true });
    });
  });

for await (const line of console) {
  const request = parse(line);
  const id = field(request, "id");
  const method = field(request, "method");
  const params = field(request, "params");
  if (id === undefined) continue;
  if (method === "initialize") say(id, { protocolVersion: field(params, "protocolVersion"), capabilities: { tools: {} }, serverInfo: { name: "runvo", version: "1" } });
  else if (method === "tools/list") say(id, { tools: suggest ? [tool, memoryTool] : [tool] });
  else if (method === "tools/call" && field(params, "name") === tool.name) {
    const { text, isError } = await ask(field(params, "arguments"));
    say(id, { content: [{ type: "text", text }], isError });
  } else if (method === "tools/call" && suggest && field(params, "name") === memoryTool.name) {
    const args = field(params, "arguments");
    const remember = { title: field(args, "title"), appliesWhen: field(args, "applies_when"), body: field(args, "body") };
    // A restarted helper can replay a request. JSON-RPC ids can also be reused.
    const delivery = createHash("sha256")
      .update(JSON.stringify([id, remember]))
      .digest("hex");
    const { text, isError } = await ask({ remember, delivery });
    say(id, { content: [{ type: "text", text }], isError });
  } else if (method === "ping") say(id, {});
  else process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } })}\n`);
}
