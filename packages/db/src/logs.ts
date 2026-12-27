import { createReadStream } from "node:fs";
import { open, readFile, stat, writeFile } from "node:fs/promises";
import { type ExecutionId, type LogLine, ok, reached, refuse } from "@runvo/core";
import type { LogStore } from "@runvo/ports";
import { makeFolder, missing, pathFor, removeFile, replaceFile, syncFolder } from "./disk";

type Tail = { position: number; offset: number };

const checksum = (record: string): string => new Bun.CryptoHasher("sha256").update(record).digest("hex");

function decode(record: string, position: number): LogLine | undefined {
  const tab = record.lastIndexOf("\t");
  const body = record.slice(0, tab);
  if (tab < 0 || checksum(body) !== record.slice(tab + 1)) return;
  try {
    const line: unknown = JSON.parse(body);
    if (
      line &&
      typeof line === "object" &&
      "position" in line &&
      line.position === position &&
      "at" in line &&
      typeof line.at === "number" &&
      "stream" in line &&
      (line.stream === "out" || line.stream === "err") &&
      "text" in line &&
      typeof line.text === "string"
    )
      return { position, at: line.at, stream: line.stream, text: line.text };
  } catch {
    return;
  }
}

async function* records(file: string): AsyncGenerator<{ line: LogLine; offset: number }> {
  let parts: Buffer[] = [];
  let position = 0;
  let offset = 0;
  for await (const chunk of createReadStream(file)) {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      parts.push(chunk.subarray(start, end));
      const record = Buffer.concat(parts);
      const line = decode(record.toString("utf8"), position++);
      if (!line) return;
      offset += record.length + 1;
      yield { line, offset };
      start = end + 1;
      parts = [];
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  }
}

async function readPosition(file: string): Promise<number> {
  const text = await readFile(file, "utf8");
  const position = Number(text);
  if (!validPosition(position) || text !== `${position}\n`) throw new Error("The number beside the log is damaged.");
  return position;
}

const validPosition = (position: number): boolean => Number.isSafeInteger(position) && position >= 0;
const writePosition = (file: string, position: number) => replaceFile(file, (tmp) => writeFile(tmp, `${position}\n`));

export function openLogs(folder: string): LogStore {
  const pending = new Map<ExecutionId, Promise<unknown>>();
  const tails = new Map<ExecutionId, Tail>();

  async function withLog<T>(id: ExecutionId, work: (file: string, beside: string) => Promise<T>): Promise<T> {
    const file = pathFor(folder, id);
    const run = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(() => work(file, `${file}.position`));
    pending.set(id, run);
    try {
      return await run;
    } finally {
      if (pending.get(id) === run) pending.delete(id);
    }
  }

  async function tail(id: ExecutionId, file: string): Promise<Tail> {
    const cached = tails.get(id);
    const size = (await stat(file)).size;
    if (cached?.offset === size) return cached;
    const found = { position: 0, offset: 0 };
    for await (const { offset } of records(file)) {
      found.offset = offset;
      found.position++;
    }
    if (found.offset !== size) throw new Error("The log must be repaired before writing.");
    return found;
  }

  return {
    create: (id) =>
      withLog(id, async (file, beside) => {
        await makeFolder(folder);
        const witness = await readPosition(beside).catch((error: unknown) => {
          if (!missing(error)) throw error;
          return undefined;
        });
        if (witness !== undefined && witness > 0) {
          await stat(file);
          return;
        }
        const handle = await open(file, "a", 0o600);
        try {
          if (witness === undefined && (await handle.stat()).size > 0) throw new Error("The number beside the log is missing.");
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (witness === undefined) await writePosition(beside, 0);
        await syncFolder(folder);
      }),
    append: (id, lines) =>
      withLog(id, async (file) => {
        const current = await tail(id, file);
        const data = lines
          .map((line, index) => {
            if (line.position !== current.position + index) throw new Error("The log line is out of order.");
            const body = JSON.stringify(line);
            return `${body}\t${checksum(body)}\n`;
          })
          .join("");
        if (!data) return;
        tails.delete(id);
        const handle = await open(file, "r+");
        try {
          // FileHandle.write may finish with only part of the buffer written.
          const bytes = Buffer.from(data);
          let written = 0;
          while (written < bytes.length) {
            const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, current.offset + written);
            if (!bytesWritten) throw new Error("Could not write the log.");
            written += bytesWritten;
          }
          await handle.sync();
          tails.set(id, { position: current.position + lines.length, offset: current.offset + bytes.length });
        } finally {
          await handle.close();
        }
        reached("server.log_written");
      }),
    confirm: (id, position) =>
      withLog(id, async (file, beside) => {
        const witness = await readPosition(beside);
        if (!validPosition(position) || position < witness || position > (await tail(id, file)).position) throw new Error("Invalid confirmed log position.");
        if (position !== witness) await writePosition(beside, position);
      }),
    compare: (id, position) =>
      withLog(id, async (file, beside) => {
        if (!validPosition(position)) return refuse("locked", "The database has an invalid log position.");
        try {
          const witness = await readPosition(beside);
          if (position < witness) return refuse("locked", "The database is older than the log.");
          let count = 0;
          let end = 0;
          if (position > 0) {
            for await (const { offset } of records(file)) {
              end = offset;
              if (++count === position) break;
            }
          }
          if (count < position) return refuse("locked", "The log is shorter than the database says.");
          const handle = await open(file, "r+");
          try {
            if ((await handle.stat()).size !== end) await handle.truncate(end);
            await handle.sync();
          } finally {
            await handle.close();
          }
          tails.set(id, { position, offset: end });
          if (position !== witness) await writePosition(beside, position);
          return ok(null);
        } catch (error) {
          if (missing(error)) return refuse("locked", "The log or the number beside it is missing.");
          if (error instanceof Error && error.message === "The number beside the log is damaged.") return refuse("locked", error.message);
          throw error;
        }
      }),
    read: (id, from, limit) =>
      withLog(id, async (file) => {
        const lines: LogLine[] = [];
        if (limit <= 0) return lines;
        for await (const { line } of records(file)) {
          if (line.position < from) continue;
          lines.push(line);
          if (lines.length >= limit) break;
        }
        return lines;
      }),
    remove: (id) =>
      withLog(id, async (file) => {
        await removeFile(file);
        tails.delete(id);
      }),
  };
}
