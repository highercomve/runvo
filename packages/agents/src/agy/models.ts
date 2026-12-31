// Questions to agy share a temporary home. Models are reported at the start of an ACP conversation.
import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { linesOf, parse } from "../claude/messages";
import { message, opened } from "./messages";

// agy writes conversations and settings into its home, but the login is read-only here and must
// stay as the sign-in left it. So agy gets a home of its own with a copy of the login, which goes
// away with the container.
const home = await mkdtemp(join(tmpdir(), "agy-"));
const folder = ".gemini/antigravity-cli";
await mkdir(join(home, folder), { recursive: true });

for (const file of ["antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"])
  await cp(join(homedir(), folder, file), join(home, folder, file));

// "/" belongs to root, so nobody can have left settings there that agy would load.
const options = { cwd: "/", env: { ...process.env, HOME: home }, stderr: "ignore" } as const;

if (process.argv[2] === "usage") {
  const cli = Bun.spawn(["agy", "-p", "/usage"], {
    ...options,
    stdin: "ignore",
    stdout: "inherit",
  });
  process.exit(await cli.exited);
}

const cli = Bun.spawn(["agy", "acp"], { ...options, stdin: "pipe", stdout: "pipe" });

const ask = (id: number, method: string, params: object) =>
  cli.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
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
