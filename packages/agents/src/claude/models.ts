// A small program in the image: asks Claude Code which models this login may use. It tells that
// only in a conversation, before the first message.
import { linesOf, parse } from "./messages";

const cli = Bun.spawn(
  [
    "claude",
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--setting-sources",
    "",
    "--strict-mcp-config",
  ],
  {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  },
);
cli.stdin.write(
  `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`,
);
cli.stdin.flush();

const tooLong = setTimeout(() => cli.kill(), 40_000);
let found = false;

for await (const line of linesOf(cli.stdout)) {
  const models: unknown = field(field(field(parse(line), "response"), "response"), "models");
  if (!models) continue;
  console.log(JSON.stringify({ models }));
  found = true;
  break;
}
clearTimeout(tooLong);
cli.kill();
process.exit(found ? 0 : 1);

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}
