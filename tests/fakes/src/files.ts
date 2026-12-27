import type { ExecutionId, FileId, LogLine } from "@runvo/core";
import { ok, refuse } from "@runvo/core";
import type { Files, LogStore } from "@runvo/ports";

/** Logs in memory. `powerCut` forgets nothing, since `append` promises to be safe. */
export function fakeLogs(): LogStore & { lines(execution: ExecutionId): LogLine[] } {
  const logs = new Map<string, { lines: LogLine[]; beside: number }>();
  const log = (execution: ExecutionId) => {
    const found = logs.get(execution);
    if (!found) throw new Error(`no log for ${execution}`);
    return found;
  };
  return {
    async create(execution) {
      if (!logs.has(execution)) logs.set(execution, { lines: [], beside: 0 });
    },
    async append(execution, lines) {
      const { lines: stored } = log(execution);
      for (const line of lines) {
        if (line.position !== stored.length) throw new Error(`expected position ${stored.length}, got ${line.position}`);
        stored.push(line);
      }
    },
    async confirm(execution, position) {
      log(execution).beside = position;
    },
    async compare(execution, position) {
      const found = log(execution);
      if (position < found.beside) return refuse("locked", "The database is older than the log.");
      if (position > found.lines.length) return refuse("locked", "The log is shorter than the database says.");
      found.lines.length = position;
      found.beside = position;
      return ok(null);
    },
    read: async (execution, from, limit) => log(execution).lines.slice(from, from + limit),
    async remove(execution) {
      logs.delete(execution);
    },
    lines: (execution) => [...log(execution).lines],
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
