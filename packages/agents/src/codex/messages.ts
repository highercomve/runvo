import { z } from "zod";
import { linesOf, parse } from "../claude/messages";
import type { AgentProcess } from "../interfaces";

const id = z.union([z.string(), z.number()]);

const rpc = z.object({
  id: id.optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

export type Message = z.infer<typeof rpc>;

export const fields = (value: unknown): Record<string, unknown> =>
  z.record(z.string(), z.unknown()).safeParse(value).data ?? {};

export const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const APP_SERVER = [
  "codex",
  "app-server",
  "-c",
  "features.plugins=false",
  "-c",
  "features.apps=false",
  "-c",
  "features.hooks=false",
  "-c",
  "features.default_mode_request_user_input=false",
  "-c",
  "features.goals=false",
  "-c",
  "features.memories=false",
];

export const initialize = {
  clientInfo: { name: "runvo", version: "1" },
  capabilities: { experimentalApi: true },
};

export function connect(cli: AgentProcess, receive: (message: Message) => void) {
  let next = 0;
  const waiting = new Map<number, (message?: Message) => void>();
  const write = (value: object) => cli.write(`${JSON.stringify(value)}\n`);
  let closed = false;
  const read = async () => {
    for await (const line of linesOf(cli.output)) {
      const message = rpc.safeParse(parse(line)).data;
      if (!message || closed) continue;
      if (message.method) receive(message);
      else if (typeof message.id === "number") waiting.get(message.id)?.(message);
    }
  };

  // stderr can contain details from providers or tools. Keep it drained without forwarding it.
  const drain = async () => {
    for await (const _ of cli.errors) {
    }
  };
  const streams = Promise.all([read(), drain()]).catch(() => {
    if (!closed) cli.kill();
  });
  const over = cli.exited.then(async () => {
    await Promise.race([streams, Bun.sleep(2_000)]);
    closed = true;
    for (const resolve of waiting.values()) resolve();
  });
  function request(method: string, params: object | null = {}, ms = 60_000): Promise<unknown> {
    if (closed) return Promise.reject(new Error("Codex has closed."));
    const id = ++next;
    return new Promise((resolve, reject) => {
      const complete = (message?: Message) => {
        clearTimeout(timer);
        waiting.delete(id);
        if (!message || message.error) reject(new Error(`Codex couldn't complete ${method}.`));
        else resolve(message.result);
      };
      const timer = setTimeout(complete, ms);
      waiting.set(id, complete);
      write({ id, method, params });
    });
  }
  return { request, write, over };
}

export function events<T>() {
  const values: T[] = [];
  let wake = () => {};
  let done = false;
  async function* stream() {
    for (;;) {
      for (let value = values.shift(); value !== undefined; value = values.shift()) yield value;
      if (done) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  return {
    stream: stream(),
    push(value: T) {
      values.push(value);
      wake();
    },
    close() {
      done = true;
      wake();
    },
  };
}
