import type { Socket } from "node:net";

export function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** One JSON value per line. Whoever sends a longer line is cut off. */
export function readLines(socket: Socket, largest: number, got: (value: unknown) => void): void {
  let pieces: Buffer[] = [];
  let size = 0;
  socket.on("error", () => socket.destroy());
  socket.on("data", (data: Buffer) => {
    let from = 0;
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, from)) {
      if (size + end - from > largest) return void socket.destroy();
      const line = Buffer.concat([...pieces, data.subarray(from, end)]).toString("utf8");
      pieces = [];
      size = 0;
      from = end + 1;
      if (line.trim() && !socket.destroyed) got(parse(line));
    }
    const rest = data.subarray(from);
    size += rest.length;
    if (size > largest) return void socket.destroy();
    if (rest.length) pieces.push(rest);
  });
}
