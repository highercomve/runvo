import type { ExecutionId, FileId, LogLine } from "@runvo/core";
import { ok, refuse } from "@runvo/core";
import type { Files, LogStore } from "@runvo/ports";

/** Logs in memory. `powerCut` forgets nothing, since `append` promises to be safe. */
export function fakeLogs(): LogStore & { lines(execution: ExecutionId): LogLine[] } {
  const logs = new Map<string, { lines?: LogLine[]; beside: number }>();
  const validPosition = (position: number) => Number.isSafeInteger(position) && position >= 0;
  const log = (execution: ExecutionId) => {
    const found = logs.get(execution);
    if (!found?.lines) throw new Error(`no log for ${execution}`);
    return { found, lines: found.lines };
  };
  return {
    async create(execution) {
      const found = logs.get(execution);
      if (!found) logs.set(execution, { lines: [], beside: 0 });
      else if (!found.lines) throw new Error("The log was removed.");
    },
    async append(execution, lines) {
      const { lines: stored } = log(execution);
      for (const [index, line] of lines.entries()) {
        if (line.position !== stored.length + index)
          throw new Error("The log line is out of order.");
      }
      for (const line of lines) stored.push(structuredClone(line));
    },
    async confirm(execution, position) {
      const { found, lines } = log(execution);
      if (!validPosition(position) || position < found.beside || position > lines.length)
        throw new Error("Invalid confirmed log position.");
      found.beside = position;
    },
    async compare(execution, position) {
      if (!validPosition(position))
        return refuse("locked", "The database has an invalid log position.");
      const found = logs.get(execution);
      if (!found && position === 0) {
        logs.set(execution, { lines: [], beside: 0 });
        return ok(null);
      }
      if (!found?.lines) return refuse("locked", "The log or the number beside it is missing.");
      if (position < found.beside) return refuse("locked", "The database is older than the log.");
      if (position > found.lines.length)
        return refuse("locked", "The log is shorter than the database says.");
      found.lines.length = position;
      found.beside = position;
      return ok(null);
    },
    numbers: async () =>
      ok(
        new Map(
          [...logs].flatMap(([execution, { lines, beside }]) =>
            lines ? [[execution as ExecutionId, beside]] : [],
          ),
        ),
      ),
    read: async (execution, from, limit) =>
      structuredClone(
        log(execution).lines.slice(Math.max(from, 0), Math.max(from, 0) + Math.max(limit, 0)),
      ),
    async remove(execution) {
      const found = logs.get(execution);
      if (found) delete found.lines;
    },
    lines: (execution) => structuredClone(log(execution).lines),
  };
}

export function fakeFiles(): Files {
  const files = new Map<FileId, Uint8Array>();
  return {
    async save(id, data) {
      const parts: Uint8Array[] = [];
      for await (const part of data) parts.push(part);
      const all = new Uint8Array(Buffer.concat(parts));
      files.set(id, all);
      return { hash: new Bun.CryptoHasher("sha256").update(all).digest("hex"), size: all.length };
    },
    async *read(id) {
      const found = files.get(id);
      if (!found) throw new Error(`no file ${id}`);
      yield found;
    },
    async remove(id) {
      files.delete(id);
    },
  };
}
