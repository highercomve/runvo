import { runCli } from "./cli";
import { runMcp } from "./mcp";

async function readHiddenKey(): Promise<string> {
  if (!process.stdin.isTTY) {
    return await Bun.stdin.text();
  }
  process.stderr.write("API key: ");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return await new Promise<string>((resolve) => {
    let value = "";
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.off("data", onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          process.stdin.off("data", onData);
          process.stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    process.stdin.on("data", onData);
  });
}

/** Waits until the reader has taken the text, so that the end of the program cuts nothing off. */
const writeTo = (out: NodeJS.WriteStream) => (text: string) =>
  new Promise<void>((done) => out.write(text, () => done()));
// The reader has left, for example `| head`.
process.stdout.on("error", () => process.exit(1));

if (process.argv.length === 3 && process.argv[2] === "mcp") {
  try {
    await runMcp(writeTo(process.stdout));
    process.exit(0);
  } catch {
    await writeTo(process.stderr)("Runvo could not start the MCP server.\n");
    process.exit(1);
  }
}

const code = await runCli(process.argv.slice(2), {
  stdout: writeTo(process.stdout),
  color: Boolean(process.stdout.isTTY && process.env.NO_COLOR === undefined),
  stderr: writeTo(process.stderr),
  readKey: readHiddenKey,
  onInterrupt(handler) {
    process.on("SIGINT", handler);
    return () => process.off("SIGINT", handler);
  },
});
process.exit(code);
