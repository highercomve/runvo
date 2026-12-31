import {
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { parse } from "./lines";

/**
 * A file with one JSON value per line, that survives a power cut: what comes after the last good
 * line is taken off, and every new line is on disk before `add` returns.
 */
export function openLines<T>(path: string, isGood: (value: unknown, before: number) => value is T) {
  const file = openSync(path, "a+", 0o640);
  const old: T[] = [];
  let size = 0;
  const content = readFileSync(path);
  for (let end = content.indexOf(10); end >= 0; end = content.indexOf(10, size)) {
    const value = parse(content.subarray(size, end).toString("utf8"));
    if (!isGood(value, old.length)) break;
    old.push(value);
    size = end + 1;
  }
  if (size < fstatSync(file).size) ftruncateSync(file, size);
  fsyncSync(file);
  const folder = openSync(dirname(path), "r");
  fsyncSync(folder);
  closeSync(folder);
  return {
    old,
    /** False: the file would become larger than `most`, so nothing was written. */
    add(value: T, most = Number.POSITIVE_INFINITY): boolean {
      const line = Buffer.from(`${JSON.stringify(value)}\n`);
      if (size + line.length > most) return false;
      for (let done = 0; done < line.length; ) done += writeSync(file, line, done);
      fsyncSync(file);
      size += line.length;
      return true;
    },
    /** Whole lines from this place on, about a megabyte at once, and where the next ones begin. */
    read(from: number): { lines: string[]; next: number } {
      for (let length = 1024 * 1024; from < size; length *= 2) {
        const piece = Buffer.alloc(Math.min(length, size - from));
        const got = piece.subarray(0, readSync(file, piece, 0, piece.length, from));
        const end = got.lastIndexOf(10);
        if (end >= 0)
          return { lines: got.subarray(0, end).toString("utf8").split("\n"), next: from + end + 1 };
      }
      return { lines: [], next: from };
    },
  };
}
