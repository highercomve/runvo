// Bun has `ws` built in, but no types for it. This is all that is used here.
declare module "ws" {
  import type { IncomingMessage } from "node:http";
  import type { Duplex } from "node:stream";
  export interface WebSocket {
    readonly OPEN: 1;
    readonly readyState: number;
    readonly bufferedAmount: number;
    send(data: Uint8Array | string): void;
    close(code: number): void;
    terminate(): void;
    on(event: "message", tell: (data: Buffer, binary: boolean) => void): void;
    on(event: "close" | "error", tell: () => void): void;
  }
  export class WebSocketServer {
    constructor(options: { noServer: true; maxPayload?: number });
    handleUpgrade(
      request: IncomingMessage,
      socket: Duplex,
      head: Uint8Array,
      tell: (socket: WebSocket) => void,
    ): void;
  }
}
