import type { LiveFrame, LiveRequest } from "@runvo/api";

declare const self: {
  location: Location;
  onconnect: (event: MessageEvent) => void;
};

type Follow = Extract<LiveRequest, { topics: unknown }>;
export type WorkerFollow = Omit<Follow, "id"> & { path: string };
const lines = new Map<number, { port: MessagePort; request: Follow }>();
let nextId = 0;
let socket: WebSocket | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;

// A connection keeps the cookie it was opened with. After a sign-in or sign-out in any tab
// (live-platform.ts tells it), the tabs connect again with the one that counts now.
new BroadcastChannel("runvo-session").onmessage = () => socket?.close();

function connect(path: string) {
  const url = new URL(self.location.origin);
  url.protocol = "ws:";
  url.pathname = path;
  const line = new WebSocket(url);
  let silent: ReturnType<typeof setTimeout>;
  const alive = () => {
    clearTimeout(silent);
    silent = setTimeout(() => line.close(), 45_000);
  };
  alive();
  line.onopen = () => {
    alive();
    for (const { request } of lines.values()) line.send(JSON.stringify(request));
  };
  line.onmessage = ({ data }) => {
    alive();
    const frame: LiveFrame = JSON.parse(data);
    if (frame !== null) lines.get(frame.id)?.port.postMessage(frame);
  };
  line.onclose = () => {
    clearTimeout(silent);
    clearTimeout(idle);
    socket = undefined;
    for (const { port } of lines.values()) {
      port.postMessage("closed");
      port.close();
    }
    lines.clear();
  };
  return line;
}

self.onconnect = ({ ports: [port] }) => {
  if (!port) return;
  const id = ++nextId;
  const close = () => {
    port.close();
    if (!lines.delete(id)) return;
    const line = socket;
    if (line?.readyState === WebSocket.OPEN) line.send(JSON.stringify({ id, close: true }));
    if (!lines.size) idle = setTimeout(() => line?.close(), 500);
  };
  port.addEventListener("close", close);
  port.onmessage = ({ data }: MessageEvent<WorkerFollow | "ping" | undefined>) => {
    if (!data) return close();
    if (data === "ping") return port.postMessage(null);
    clearTimeout(idle);
    const { path, ...follow } = data;
    const request = { ...follow, id };
    lines.set(id, { port, request });
    socket ??= connect(path);
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(request));
  };
};
