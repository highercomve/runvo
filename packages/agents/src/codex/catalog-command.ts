import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_HOMES } from "@runvo/protocol";
import { APP_SERVER, connect, fields, initialize, rows, text } from "./messages";
import { rateLimits } from "./usage";

const env = AGENT_HOMES.codex?.env ?? {};
const cwd = process.env.HOME ?? "/home/agent";
/** Steps have private folders for these below the login folder, a question hasn't. */
const temporary = mkdtempSync(join(tmpdir(), "codex-"));

const cli = Bun.spawn(
  [
    ...APP_SERVER,
    "--log-dir",
    temporary,
    "-c",
    `projects.${JSON.stringify(cwd)}.trust_level="untrusted"`,
  ],
  {
    cwd,
    env: { ...process.env, ...env, CODEX_SQLITE_HOME: temporary },
    stderr: "pipe",
    stdin: "pipe",
    stdout: "pipe",
  },
);

const wire = connect(
  {
    write(value) {
      cli.stdin.write(value);
      cli.stdin.flush();
    },
    closeInput: () => void cli.stdin.end(),
    output: cli.stdout,
    errors: cli.stderr,
    exited: cli.exited,
    kill: () => cli.kill(),
  },
  () => {},
);
try {
  await wire.request("initialize", initialize, 20_000);
  wire.write({ method: "initialized" });
  if (process.argv[2] === "account") {
    const { account } = fields(await wire.request("account/read", { refreshToken: false }, 20_000));
    console.log(JSON.stringify({ account }));
  } else if (process.argv[2] === "usage") {
    const result = rateLimits.safeParse(
      await wire.request("account/rateLimits/read", null, 20_000),
    );
    if (result.success) console.log(JSON.stringify(result.data));
    else process.exitCode = 1;
  } else {
    const data: unknown[] = [];
    let cursor: string | undefined;
    do {
      const result = fields(await wire.request("model/list", { cursor }, 20_000));
      data.push(...rows(result.data));
      cursor = text(result.nextCursor);
    } while (cursor);
    console.log(JSON.stringify({ data }));
  }
} catch {
  process.exitCode = 1;
} finally {
  cli.kill();
  await wire.over;
}
