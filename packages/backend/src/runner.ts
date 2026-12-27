import { notBuilt } from "@runvo/core";
import type { Backend } from "@runvo/ports";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION, type RunnerRequests, runnerInputs, STREAMS } from "@runvo/protocol";

const LOOK = 3000;

/** The runner behind its unix socket (protocol: `RUNNER_SOCKET`). A broken connection throws; every request may be repeated. */
export function connectRunner(socket: string): Backend {
  const listeners = new Set<(now: boolean) => void>();
  let here = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function seen(now: boolean) {
    if (here === now) return;
    here = now;
    for (const tell of [...listeners]) tell(now);
  }

  async function ask(name: string, what: unknown[]): Promise<Response> {
    let response: Response;
    try {
      // Some answers take long: an image is fetched, a script is silent for hours. The runner has its own limits.
      response = await fetch(`http://runner/${name}`, {
        unix: socket,
        method: "POST",
        headers: { "content-type": "application/json", [RUNNER_PROTOCOL_HEADER]: String(RUNNER_PROTOCOL_VERSION) },
        body: JSON.stringify(what),
        timeout: false,
      } as RequestInit);
    } catch {
      seen(false);
      throw new Error("The runner can't be reached.");
    }
    if (response.ok) return response;
    const { error } = (await response.json().catch(() => ({}))) as { error?: unknown };
    throw new Error(`The runner answered "${name}" with ${response.status}${typeof error === "string" ? `: ${error}` : ""}`);
  }

  async function request(name: string, what: unknown[]): Promise<unknown> {
    const response = await ask(name, what);
    try {
      return await response.json();
    } catch {
      seen(false);
      throw new Error("The runner broke off its answer.");
    }
  }

  async function* stream(name: string, what: unknown[]): AsyncGenerator<unknown> {
    const { body } = await ask(name, what);
    if (!body) return;
    const text = new TextDecoder();
    let rest = "";
    const reader = body.getReader();
    try {
      for (;;) {
        const piece = await reader.read().catch(() => {
          seen(false);
          throw new Error("The runner broke off its answer.");
        });
        const lines = (rest + text.decode(piece.value, { stream: !piece.done })).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) if (line) yield JSON.parse(line);
        if (piece.done) break;
      }
      // A piece of a line can't be read as JSON, so a broken stream is never taken for a whole one.
      if (rest) yield JSON.parse(rest);
    } finally {
      // Also when the reader loses interest: the runner must not go on writing.
      await reader.cancel().catch(() => {});
    }
  }

  async function look() {
    await request("usage", []).then(
      () => seen(true),
      () => {},
    );
    if (listeners.size) timer = setTimeout(look, LOOK);
  }

  function connected(tell: (now: boolean) => void) {
    listeners.add(tell);
    timer ??= setTimeout(look, LOOK);
    return () => {
      listeners.delete(tell);
      if (listeners.size) return;
      clearTimeout(timer);
      timer = undefined;
    };
  }

  const later = notBuilt<Pick<RunnerRequests, "connect_shim" | "open_terminal">>("Runner");
  const calls = Object.keys(runnerInputs).map((key) => {
    const name = key as keyof RunnerRequests;
    if (name === "connect_shim" || name === "open_terminal") return [name, later[name]];
    return [name, STREAMS.includes(name) ? (...what: unknown[]) => stream(name, what) : (...what: unknown[]) => request(name, what)];
  });
  return { ...(Object.fromEntries(calls) as RunnerRequests), connected };
}
