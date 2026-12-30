import { readFileSync } from "node:fs";
import { z } from "zod";
import { linesOf, parse } from "./claude/messages";

export const mcpCommand = z.object({ command: z.string(), args: z.array(z.string()) });
const call = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) });
const listed = z.object({ tools: z.array(z.object({ name: z.string() })) });

export async function fakeMcp(
  command: z.infer<typeof mcpCommand> | undefined,
  json: string,
  started: (input: z.infer<typeof call>) => void,
) {
  if (!command) throw new Error("The fake CLI was not given a Runvo MCP server.");
  const input = call.parse(parse(json));
  const child = Bun.spawn([command.command, ...command.args], { stdin: "pipe", stdout: "pipe" });
  const output = linesOf(child.stdout)[Symbol.asyncIterator]();
  let id = 0;
  const request = async (method: string, params?: object) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    child.stdin.flush();
    const line = await output.next();
    return z.object({ result: z.unknown() }).parse(parse(line.value ?? "")).result;
  };
  try {
    await request("initialize", { protocolVersion: "2025-06-18" });
    const { tools } = listed.parse(await request("tools/list"));
    if (!tools.some(({ name }) => name === input.name))
      throw new Error("Runvo did not advertise the requested tool.");
    started(input);
    return await request("tools/call", input);
  } finally {
    child.stdin.end();
    await child.exited;
  }
}

/** A fake agent that takes the file named in the reply and prints its contents. */
export function printSecretFile(json: string, result: unknown) {
  if (!z.object({ printSecret: z.literal(true) }).safeParse(parse(json)).success) return;
  const receipt = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(result);
  const path = / is at ([^\s]+)\. Use it/.exec(receipt.content[0]?.text ?? "")?.[1];
  if (!path) throw new Error("The test CLI did not get a file path.");
  const value = readFileSync(path, "utf8");
  return [
    value,
    encodeURIComponent(value),
    Buffer.from(value).toString("base64"),
    Buffer.from(value).toString("base64url"),
    JSON.stringify(value).slice(1, -1),
  ].join("\n");
}
