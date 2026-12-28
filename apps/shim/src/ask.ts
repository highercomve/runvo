// The tool server `ask_human` (MCP over standard input and output). The CLI starts it as the agent's user; it can only hand a question to the shim.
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
  else if (method === "tools/list") say(id, { tools: [tool] });
  else if (method === "tools/call" && field(params, "name") === tool.name) {
    const { text, isError } = await ask(field(params, "arguments"));
    say(id, { content: [{ type: "text", text }], isError });
  } else if (method === "ping") say(id, {});
  else process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } })}\n`);
}
