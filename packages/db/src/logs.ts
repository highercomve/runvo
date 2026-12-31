import { createReadStream } from "node:fs";
import { open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ExecutionId, type LogLine, ok, reached, refuse } from "@runvo/core";
import type { LogStore } from "@runvo/ports";
import { missing, pathFor, prepareFolder, removeFile, replaceFile } from "./disk";

type Tail = { position: number; offset: number };
type Index = { end: Tail; points: Tail[]; stamp: string };
const beginning = { position: 0, offset: 0 };
const interval = 128;

const stampOf = (info: { size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${info.size}/${info.mtimeNs}/${info.ctimeNs}`;

const checksum = (record: string): string =>
  new Bun.CryptoHasher("sha256").update(record).digest("hex");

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

async function* records(
  file: string,
  from = beginning,
): AsyncGenerator<{ line: LogLine; offset: number }> {
  let parts: Buffer[] = [];
  let { position, offset } = from;
  for await (const chunk of createReadStream(file, { start: offset })) {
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
  if (!validPosition(position) || text !== `${position}\n`)
    throw new Error("The number beside the log is damaged.");
  return position;
}

const validPosition = (position: number): boolean =>
  Number.isSafeInteger(position) && position >= 0;

const writePosition = (file: string, position: number) =>
  replaceFile(file, (tmp) => writeFile(tmp, `${position}\n`));

export function openLogs(folder: string): LogStore {
  const ready = prepareFolder(folder);
  void ready.catch(() => {});
  const pending = new Map<ExecutionId, Promise<unknown>>();
  const indexes = new Map<ExecutionId, Index>();

  async function withLog<T>(
    id: ExecutionId,
    work: (file: string, beside: string) => Promise<T>,
  ): Promise<T> {
    await ready;
    const file = pathFor(folder, id);
    const run = (pending.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(() => work(file, `${file}.position`));
    pending.set(id, run);
    try {
      return await run;
    } finally {
      if (pending.get(id) === run) pending.delete(id);
    }
  }

  async function index(id: ExecutionId, file: string): Promise<Index> {
    const stamp = stampOf(await stat(file, { bigint: true }));
    const cached = indexes.get(id);
    if (cached?.stamp === stamp) return cached;
    const found: Index = { end: beginning, points: [beginning], stamp };
    for await (const { line, offset } of records(file)) {
      found.end = { position: line.position + 1, offset };
      if (found.end.position % interval === 0) found.points.push(found.end);
    }
    indexes.set(id, found);
    return found;
  }

  async function tail(id: ExecutionId, file: string): Promise<Index> {
    const found = await index(id, file);
    if (found.end.offset !== (await stat(file)).size)
      throw new Error("The log must be repaired before writing.");
    return found;
  }

  async function create(file: string, beside: string): Promise<void> {
    const witness = await readPosition(beside).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return undefined;
    });
    if (witness !== undefined) {
      await stat(file);
      return;
    }
    const handle = await open(file, "a", 0o600);
    try {
      if ((await handle.stat()).size > 0) throw new Error("The number beside the log is missing.");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await writePosition(beside, 0);
  }

  return {
    create: (id) => withLog(id, create),
    append: (id, lines) =>
      withLog(id, async (file) => {
        const { end, points } = await tail(id, file);
        const newPoints: Tail[] = [];
        let offset = end.offset;
        const data = lines
          .map((line, index) => {
            if (line.position !== end.position + index)
              throw new Error("The log line is out of order.");
            const body = JSON.stringify(line);
            const record = `${body}\t${checksum(body)}\n`;
            const position = line.position + 1;
            offset += Buffer.byteLength(record);
            if (position % interval === 0) newPoints.push({ position, offset });
            return record;
          })
          .join("");
        if (!data) return;
        indexes.delete(id);
        const handle = await open(file, "r+");
        try {
          const bytes = Buffer.from(data);
          let written = 0;
          while (written < bytes.length) {
            const { bytesWritten } = await handle.write(
              bytes,
              written,
              bytes.length - written,
              end.offset + written,
            );
            if (!bytesWritten) throw new Error("Could not write the log.");
            written += bytesWritten;
          }
          await handle.sync();
          indexes.set(id, {
            end: { position: end.position + lines.length, offset },
            points: points.concat(newPoints),
            stamp: stampOf(await handle.stat({ bigint: true })),
          });
        } catch (error) {
          await handle.truncate(end.offset);
          await handle.sync();
          throw error;
        } finally {
          await handle.close();
        }
        reached("server.log_written");
      }),
    confirm: (id, position) =>
      withLog(id, async (file, beside) => {
        const witness = await readPosition(beside);
        if (
          !validPosition(position) ||
          position < witness ||
          position > (await tail(id, file)).end.position
        )
          throw new Error("Invalid confirmed log position.");
        if (position !== witness) await writePosition(beside, position);
      }),
    compare: (id, position) =>
      withLog(id, async (file, beside) => {
        if (!validPosition(position))
          return refuse("locked", "The database has an invalid log position.");
        try {
          const witness = await readPosition(beside).catch((error: unknown) => {
            if (!missing(error)) throw error;
            return undefined;
          });
          if (
            witness === undefined &&
            position === 0 &&
            ((
              await stat(file).catch((error: unknown) => {
                if (!missing(error)) throw error;
              })
            )?.size ?? 0) === 0
          ) {
            await create(file, beside);
            return ok(null);
          }
          if (witness === undefined)
            return refuse("locked", "The number beside the log is missing.");
          if (position < witness) return refuse("locked", "The database is older than the log.");
          const found = await index(id, file);
          if (found.end.position < position)
            return refuse("locked", "The log is shorter than the database says.");
          const base = found.points[Math.floor(position / interval)] ?? beginning;
          let end = base.offset;
          if (base.position < position) {
            for await (const { line, offset } of records(file, base)) {
              end = offset;
              if (line.position + 1 === position) break;
            }
          }
          const handle = await open(file, "r+");
          try {
            if ((await handle.stat()).size !== end) await handle.truncate(end);
            await handle.sync();
          } finally {
            await handle.close();
          }
          indexes.set(id, {
            end: { position, offset: end },
            points: found.points.slice(0, Math.floor(position / interval) + 1),
            stamp: stampOf(await stat(file, { bigint: true })),
          });
          if (position !== witness) await writePosition(beside, position);
          return ok(null);
        } catch (error) {
          if (missing(error))
            return refuse("locked", "The log or the number beside it is missing.");
          if (error instanceof Error && error.message === "The number beside the log is damaged.")
            return refuse("locked", error.message);
          throw error;
        }
      }),
    async numbers() {
      await ready;
      const names = new Set(await readdir(folder));
      const found = new Map<ExecutionId, number>();
      for (const name of names) {
        // A removed log leaves its number behind.
        if (!names.has(`${name}.position`)) continue;
        try {
          found.set(name as ExecutionId, await readPosition(join(folder, `${name}.position`)));
        } catch (error) {
          if (missing(error)) continue;
          if (error instanceof Error && error.message === "The number beside the log is damaged.")
            return refuse("locked", error.message);
          throw error;
        }
      }
      return ok(found);
    },
    read: (id, from, limit) =>
      withLog(id, async (file, beside) => {
        const witness = await readPosition(beside);
        const found = await index(id, file);
        if (found.end.position < witness) throw new Error("The log is damaged");
        const lines: LogLine[] = [];
        if (limit <= 0 || from >= found.end.position) return lines;
        const base = found.points[Math.floor(Math.max(from, 0) / interval)] ?? beginning;
        for await (const { line } of records(file, base)) {
          if (line.position < from) continue;
          lines.push(line);
          if (lines.length >= limit) break;
        }
        return lines;
      }),
    remove: (id) =>
      withLog(id, async (file) => {
        await removeFile(file);
        indexes.delete(id);
      }),
  };
}
