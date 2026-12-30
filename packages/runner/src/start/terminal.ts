import { connect } from "node:net";
import type { Terminal } from "@runvo/protocol";
import type { Docker } from "./docker";

const SCREEN = 256 * 1024;
export type SignInTerminal = { open(): Promise<Terminal>; close(): void };

/** Docker hijacks this connection. Keep reading even if the browser disconnects. */
export async function attachTerminal(
  path: string,
  docker: Docker,
  id: string,
  inputPrompt?: string,
): Promise<SignInTerminal> {
  const socket = connect(path);
  const ready = Promise.withResolvers<void>();
  let headers: Buffer | undefined = Buffer.alloc(0);
  let screen = Buffer.alloc(0);
  let position = 0;
  let ended = false;
  let accepting = !inputPrompt;
  const listeners = new Set<() => void>();
  const wake = () => {
    for (const tell of listeners) tell();
    listeners.clear();
  };
  const timeout = setTimeout(() => socket.destroy(), 10_000).unref();
  socket.on("error", () => socket.destroy());
  socket.once("close", () => {
    ended = true;
    clearTimeout(timeout);
    ready.reject(new Error("The sign-in terminal is unavailable."));
    wake();
  });
  socket.on("data", (piece: Buffer) => {
    if (headers) {
      headers = Buffer.concat([headers, piece]);
      const end = headers.indexOf("\r\n\r\n");
      if (end < 0) {
        if (headers.length > 16_384) socket.destroy();
        return;
      }
      if (!/^HTTP\/1\.[01] 101 /.test(headers.toString("utf8", 0, end))) {
        socket.destroy();
        return;
      }
      piece = headers.subarray(end + 4);
      headers = undefined;
      clearTimeout(timeout);
      ready.resolve();
    }
    screen =
      piece.length >= SCREEN
        ? Buffer.from(piece.subarray(-SCREEN))
        : Buffer.concat([
            screen.subarray(Math.max(0, screen.length + piece.length - SCREEN)),
            piece,
          ]);
    position += piece.length;
    if (inputPrompt && !accepting && screen.includes(inputPrompt)) accepting = true;
    wake();
  });
  socket.once("connect", () => {
    socket.write(
      `POST /v1.48/containers/${id}/attach?stream=1&stdin=1&stdout=1&stderr=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n`,
    );
  });
  await ready.promise;
  return {
    close: () => socket.destroy(),
    async open() {
      while (!accepting && !ended) await new Promise<void>((done) => listeners.add(done));
      let closed = false;
      let from = position - screen.length;
      return {
        write(keys) {
          if (!closed && !ended && accepting && socket.writableLength + keys.length <= SCREEN)
            socket.write(keys);
        },
        resize(columns, rows) {
          if (
            !closed &&
            !ended &&
            [columns, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 1000)
          ) {
            void docker
              .ask("POST", `/containers/${id}/resize?h=${rows}&w=${columns}`)
              .catch(() => {});
          }
        },
        output: {
          async *[Symbol.asyncIterator]() {
            while (!closed) {
              if (from < position) {
                const chunk = screen.subarray(Math.max(0, screen.length - (position - from)));
                from = position;
                yield chunk;
              } else if (ended) return;
              else await new Promise<void>((done) => listeners.add(done));
            }
          },
        },
        close() {
          closed = true;
          wake();
        },
      };
    },
  };
}
