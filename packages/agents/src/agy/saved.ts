// Runs as the agent's user, who owns the conversation and its WAL.
import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import type { SessionCheck } from "@runvo/core";

/** The type of a step that holds a message to the agent. */
const USER_MESSAGE = 14;
const [session = ""] = process.argv.slice(2);
const { turns, call }: SessionCheck = await Bun.stdin.json();
const file = join(process.env.HOME ?? "", ".gemini/antigravity-cli/conversations", `${session}.db`);
if (!existsSync(file)) process.exit(1);

for (const name of [file, `${file}-wal`]) {
  if (!existsSync(name)) continue;
  const open = openSync(name, "r");
  fsyncSync(open);
  closeSync(open);
}

const db = new Database(file, { readonly: true });
if (db.query("PRAGMA quick_check(1)").values()[0]?.[0] !== "ok") process.exit(1);

const required = new Map(
  turns.flatMap((turn) => (turn.message === undefined ? [] : [[turn.message, turn] as const])),
);

const found = new Map<string, number>();
const waiting = new Set<string>();

// agy encodes the prompt in protobuf. Find its first marker without loading the payload in Bun.
const messages = db.query<{ metadata: Uint8Array; prefix: Uint8Array }, [number]>(
  "SELECT metadata, substr(step_payload, instr(step_payload, x'5b6d65737361676520'), 1024) AS prefix FROM steps WHERE step_type = ? AND instr(step_payload, x'5b6d65737361676520') > 0 ORDER BY idx",
);

for (const { metadata, prefix } of messages.iterate(USER_MESSAGE)) {
  const message = /^\[message ([^\]\n]+)\]\n\n/.exec(Buffer.from(prefix).toString("latin1"))?.[1];
  const evidence = message === undefined ? undefined : required.get(message);
  if (message === undefined || !evidence) continue;
  const count = (found.get(message) ?? 0) + 1;
  found.set(message, count);
  if (!evidence.ended || count > Number(evidence.nativeTurn ?? 1)) continue;
  // The step names its turn in protobuf field 12. The executor writes field 9 with that name at the
  // end.
  const turn = protoText(metadata, 12);
  if (!turn) process.exit(1);
  waiting.add(turn);
}

for (const [message, { ended, nativeTurn }] of required) {
  const count = ended ? Number(nativeTurn ?? 1) : 1;
  if (!Number.isSafeInteger(count) || count < 1 || (found.get(message) ?? 0) < count)
    process.exit(1);
}

const ends = db.query<{ data: Uint8Array }, []>("SELECT data FROM executor_metadata");

for (const { data } of ends.iterate()) {
  if (!waiting.size) break;
  const turn = protoText(data, 9);
  if (turn) waiting.delete(turn);
}
process.exit(!waiting.size && (call === undefined || savedCall(call)) ? 0 : 1);

function savedCall(call: string): boolean {
  // agy 1.6.4 stores the ACP toolCallId in the tool step's metadata, field 4.1.
  // Terminal tool steps carry output in field 140.2 or an error in field 31.
  const rows = db.query<{ idx: number; size: number; metadata: Uint8Array }, [Uint8Array]>(
    "SELECT idx, length(step_payload) AS size, metadata FROM steps WHERE step_type = 132 AND status IN (3, 4, 6, 7) AND instr(metadata, ?) > 0 ORDER BY idx DESC",
  );
  const read = db.query<{ bytes: Uint8Array }, [number, number]>(
    "SELECT substr(step_payload, ?, 1024) AS bytes FROM steps WHERE idx = ?",
  );
  for (const { idx, size, metadata } of rows.iterate(Buffer.from(call))) {
    const range = protoField((offset) => metadata[offset], 0, metadata.length, 4);
    if (!range || protoText(metadata.subarray(range.start, range.end), 1) !== call) continue;
    let chunk: Uint8Array | undefined;
    let from = -1;
    const byte = (offset: number) => {
      if (!chunk || offset < from || offset >= from + chunk.length) {
        from = offset;
        chunk = read.get(offset + 1, idx)?.bytes;
      }
      return chunk?.[offset - from];
    };
    const result = protoField(byte, 0, size, 140);
    return Boolean(
      (result && protoField(byte, result.start, result.end, 2)) || protoField(byte, 0, size, 31),
    );
  }
  return false;
}

function protoText(bytes: Uint8Array, field: number): string | undefined {
  const range = protoField((offset) => bytes[offset], 0, bytes.length, field);
  return range && Buffer.from(bytes.subarray(range.start, range.end)).toString("utf8");
}

/** Finds a protobuf bytes field without reading payloads that precede it. */
function protoField(
  byte: (offset: number) => number | undefined,
  start: number,
  end: number,
  field: number,
): { start: number; end: number } | undefined {
  let offset = start;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < end; shift += 7) {
      const part = byte(offset++);
      if (part === undefined) break;
      value += (part & 127) * 2 ** shift;
      if (part < 128) return value;
    }
    throw new Error("Invalid conversation field.");
  };
  while (offset < end) {
    const tag = varint();
    switch (tag % 8) {
      case 0:
        varint();
        break;
      case 1:
        offset += 8;
        break;
      case 2: {
        const size = varint();
        if (size > end - offset) throw new Error("Invalid conversation field.");
        if (tag === field * 8 + 2) return { start: offset, end: offset + size };
        offset += size;
        break;
      }
      case 5:
        offset += 4;
        break;
      default:
        throw new Error("Invalid conversation field.");
    }
  }
}
