import type { Terminal } from "@runvo/ports";
import type { WebSocket } from "ws";

/** Longer than anything a person types or pastes into a sign-in. */
const KEYS = 64 * 1024;
const isSize = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 1000;

function sizeIn(text: string): { columns: number; rows: number } | undefined {
  try {
    const { columns, rows }: { columns?: unknown; rows?: unknown } = JSON.parse(text) ?? {};
    return isSize(columns) && isSize(rows) ? { columns, rows } : undefined;
  } catch {
    return undefined;
  }
}

/** Passes keys and output on until one side leaves. The sign-in goes on without a page. Nothing of it is logged: a code may be typed here. */
export function relay(socket: WebSocket, terminal: Terminal): void {
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    terminal.close();
    socket.close();
  };
  socket.on("message", (data, binary) => {
    if (over || data.length > KEYS) return;
    const size = binary ? undefined : sizeIn(Buffer.from(data).toString());
    if (binary) terminal.write(new Uint8Array(data));
    else if (size) terminal.resize(size.columns, size.rows);
  });
  socket.on("close", end);
  socket.on("error", end);
  void (async () => {
    for await (const piece of terminal.output) {
      if (over) return;
      socket.send(piece);
    }
  })()
    .catch(() => {})
    .finally(end);
}
