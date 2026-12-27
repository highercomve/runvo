// M0: tiny stdio MCP server with ask_human. Returns at once; the answer comes as the next message (CONTRACTS 3).
import { appendFileSync } from "fs";
const say = (o: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const tool = { name: "ask_human", description: "Ask the owner a question. The answer arrives as the next user message, after you end your turn.", inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } };
let buf = "";
for await (const c of Bun.stdin.stream()) { buf += new TextDecoder().decode(c);
  for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) { const l = buf.slice(0, i).trim(); if (!l) continue; const m = JSON.parse(l);
    if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "hn", version: "0" } } });
    else if (m.method === "tools/list") say({ id: m.id, result: { tools: [tool] } });
    else if (m.method === "tools/call") { appendFileSync(process.env.HN_ASK ?? "/tmp/ask.ndjson", JSON.stringify(m.params.arguments) + "\n");
      say({ id: m.id, result: { content: [{ type: "text", text: "Your question was sent. Finish what you can, then end your turn. The answer will come as the next message." }] } }); }
    else if (m.id !== undefined) say({ id: m.id, result: {} }); } }
