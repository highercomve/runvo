// A small program in the image: asks agy which models this login may use, with their levels. It tells that only at the start of a conversation.
import { linesOf, parse } from "../claude/messages";
import { message, opened } from "./messages";

// "/" belongs to root, so nobody can have left settings there that agy would load.
const cli = Bun.spawn(["agy", "acp"], { cwd: "/", stdin: "pipe", stdout: "pipe", stderr: "ignore" });
const ask = (id: number, method: string, params: object) => cli.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
ask(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
ask(2, "session/new", { cwd: "/", mcpServers: [] });
cli.stdin.flush();
const tooLong = setTimeout(() => cli.kill(), 40_000);
let found = false;
for await (const line of linesOf(cli.stdout)) {
  const answer = message.safeParse(parse(line)).data;
  if (answer?.id !== 2) continue;
  const { models, configOptions } = opened.safeParse(answer.result).data ?? {};
  if (models?.availableModels.length) {
    console.log(JSON.stringify({ models, configOptions }));
    found = true;
  }
  break;
}
clearTimeout(tooLong);
cli.kill();
process.exit(found ? 0 : 1);
