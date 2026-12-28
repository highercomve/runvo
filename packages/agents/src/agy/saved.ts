// A small program in the image: whether agy's conversation has a message of ours, and the end of its turn. It runs as the agent's user, who owns the file.
import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";

/** The type of a step that holds a message to the agent. */
const USER_MESSAGE = 14;
const [session = "", message = ""] = process.argv.slice(2);
const file = join(process.env.HOME ?? "", ".gemini/antigravity-cli/conversations", `${session}.db`);
if (!existsSync(file)) process.exit(1);
for (const name of [file, `${file}-wal`]) {
  if (!existsSync(name)) continue;
  const open = openSync(name, "r");
  fsyncSync(open);
  closeSync(open);
}
// SQLite refuses a file that was cut short.
const db = new Database(file, { readonly: true });
const messages = db.query<{ metadata: Uint8Array }, [number, string]>("SELECT metadata FROM steps WHERE step_type = ? AND instr(step_payload, CAST(? AS BLOB)) > 0").all(USER_MESSAGE, message);
const ends = db
  .query<{ data: Uint8Array }, []>("SELECT data FROM executor_metadata")
  .all()
  .map(({ data }) => Buffer.from(data));
// Both are protobuf. A message names its turn in field 12, and agy writes a record with that name in field 9 only when the turn is over, also when it was interrupted.
const hasEnded = (metadata: Uint8Array) => {
  const turn = /b\$([0-9a-f-]{36})/.exec(Buffer.from(metadata).toString("latin1"))?.[1];
  return turn !== undefined && ends.some((end) => end.includes(`J$${turn}`));
};
process.exit(messages.length > 0 && messages.every(({ metadata }) => hasEnded(metadata)) ? 0 : 1);
