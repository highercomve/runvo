// The CLI starts this MCP server as the agent’s user. It hands questions and suggestions to the
// shim.
import { createHash } from "node:crypto";
import { connect } from "node:net";
import {
  CHAT_SECRET_WAIT,
  knowledgeChangeInput,
  knowledgeFeedbackInput,
  knowledgeHistoryInput,
  knowledgeLinkInput,
  knowledgeOpenInput,
  knowledgeRememberInput,
  knowledgeSearchInput,
  knowledgeTool,
  mainTools,
  suggestsKnowledge,
} from "@runvo/core";
import { KNOWLEDGE_UNAVAILABLE } from "@runvo/protocol";
import { parse } from "./lines";

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;

const say = (id: unknown, result: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

const tool = {
  name: "ask_human",
  description:
    "Ask the owner of this task a question when you can't decide something yourself. It returns at once: the answer comes as the next message, after you have ended your turn. Give choices if there are only a few possible answers.",
  inputSchema: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "The whole question. The owner sees only this text.",
      },
      choices: {
        type: "array",
        items: { type: "string" },
        description: "Possible answers, if there are only a few.",
      },
    },
    required: ["question"],
  },
};

const memoryTool = {
  name: "remember",
  description:
    "Suggest a memory for the owner to review. Would this go wrong again without it, and can't it be read from the code? Keep only what a later step needs.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", maxLength: 120, description: "One line." },
      applies_when: {
        type: "string",
        maxLength: 300,
        description: "One sentence: when does this matter?",
      },
      body: { type: "string", maxLength: 4000, description: "A few lines." },
    },
    required: ["title", "applies_when", "body"],
    additionalProperties: false,
  },
};

const legacy = process.argv[3] === "--remember";
const read = process.argv[3] === "--knowledge=read";
const suggest = process.argv[3] === "--knowledge=suggest";

const schema = (name: string, description: string, input: { toJSONSchema(): object }) => ({
  name,
  description,
  inputSchema: input.toJSONSchema(),
});

const reading = [
  schema(
    "search_knowledge",
    "Find approved notes by words, or look up rejected notes and their reasons.",
    knowledgeSearchInput,
  ),
  schema(
    "read_knowledge",
    "Open an approved note and follow its next offsets to see more text, sources, links or history.",
    knowledgeOpenInput,
  ),
  schema(
    "ask_history",
    "Count this project's runs and failures, and see timings and agent models.",
    knowledgeHistoryInput,
  ),
  schema(
    "knowledge_feedback",
    "After using a note, say whether it helped, was unnecessary or was wrong.",
    knowledgeFeedbackInput,
  ),
];

const suggesting = [
  schema("remember", memoryTool.description, knowledgeRememberInput),
  schema(
    "suggest_change",
    "Ask the owner to edit or retire the entry. For replaces, name the approved entry to keep in other.",
    knowledgeChangeInput,
  ),
  schema("link_knowledge", "Ask the owner to connect two approved notes.", knowledgeLinkInput),
];

const main = process.argv[3] === "--main";

const tools = main
  ? Object.entries(mainTools).map(([name, { description, input }]) =>
      schema(name, description, input),
    )
  : [
      tool,
      ...(read || suggest ? reading : []),
      ...(suggest ? suggesting : legacy ? [memoryTool] : []),
    ];

const ask = (question: unknown, knowledge = false, timeout = 10_000) =>
  new Promise<{ text: string; isError: boolean }>((resolve) => {
    let answer = "";
    const shim = connect(`\0${process.argv[2]}`, () => shim.write(`${JSON.stringify(question)}\n`));
    const timer = knowledge ? setTimeout(() => shim.destroy(), timeout) : undefined;
    shim.on("data", (data) => {
      answer += data;
    });
    shim.on("error", () => shim.destroy());
    shim.on("close", () => {
      clearTimeout(timer);
      const text = field(parse(answer), "text");
      resolve({
        text:
          typeof text === "string"
            ? text
            : knowledge
              ? KNOWLEDGE_UNAVAILABLE
              : "Your question wasn't sent. Try again.",
        isError: field(parse(answer), "sent") !== true,
      });
    });
  });

function ordered(_key: string, value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, field(value, key)]),
      )
    : value;
}

async function handle(line: string) {
  const request = parse(line);
  const id = field(request, "id");
  const method = field(request, "method");
  const params = field(request, "params");
  if (id === undefined) return;
  if (method === "initialize")
    say(id, {
      protocolVersion: field(params, "protocolVersion"),
      capabilities: { tools: {} },
      serverInfo: { name: "runvo", version: "1" },
    });
  else if (method === "tools/list") say(id, { tools });
  else if (method === "tools/call" && main) {
    const tool = field(params, "name");
    const args = field(params, "arguments") ?? {};
    const delivery = createHash("sha256")
      .update(JSON.stringify([id, tool, args], ordered))
      .digest("hex");
    const { text, isError } = await ask(
      { main: { id: delivery, tool, args } },
      true,
      tool === "request_secret" ? CHAT_SECRET_WAIT : 55_000,
    );
    say(id, { content: [{ type: "text", text }], isError });
  } else if (method === "tools/call" && field(params, "name") === tool.name) {
    const { text, isError } = await ask(field(params, "arguments"));
    say(id, { content: [{ type: "text", text }], isError });
  } else if (method === "tools/call" && field(params, "name") === memoryTool.name && legacy) {
    const args = field(params, "arguments");
    const remember = {
      title: field(args, "title"),
      appliesWhen: field(args, "applies_when"),
      body: field(args, "body"),
    };
    // A restarted helper can replay a request. JSON-RPC ids can also be reused.
    const delivery = createHash("sha256")
      .update(JSON.stringify([id, remember]))
      .digest("hex");
    const { text, isError } = await ask({ remember, delivery }, true);
    say(id, { content: [{ type: "text", text }], isError });
  } else if (
    method === "tools/call" &&
    (read || suggest) &&
    tools.some(({ name }) => name === field(params, "name"))
  ) {
    const name = knowledgeTool.parse(field(params, "name"));
    const args = field(params, "arguments") ?? {};
    const delivery = createHash("sha256")
      .update(JSON.stringify([name, args, ...(suggestsKnowledge(name) ? [] : [id])], ordered))
      .digest("hex");
    const { text, isError } = await ask({ knowledge: { id: delivery, tool: name, args } }, true);
    say(id, { content: [{ type: "text", text }], isError });
  } else if (method === "ping") say(id, {});
  else
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } })}\n`,
    );
}

for await (const line of console) void handle(line);
