import { dirname } from "node:path";
import { GITLAB_RUNNER_UPDATE, refuse } from "@runvo/core";
import type { Backend } from "@runvo/ports";
import {
  RUNNER_PROTOCOL_HEADER,
  RUNNER_PROTOCOL_VERSION,
  type RunnerRequests,
  runnerInputs,
  SKILL_LAUNCH_TYPE,
  STREAMS,
  type Terminal,
} from "@runvo/protocol";

import { connectShim } from "./shim";

const LOOK = 3000;

/**
 * The runner behind its unix socket (protocol: `RUNNER_SOCKET`). A broken connection throws; every
 * request may be repeated.
 */
export function connectRunner(socket: string): Backend {
  const listeners = new Set<(now: boolean) => void>();
  let here = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function seen(now: boolean) {
    if (here === now) return;
    here = now;
    for (const tell of [...listeners]) tell(now);
  }

  async function ask(
    name: string,
    body: string | ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<Response> {
    let response: Response;
    try {
      // Some answers take long: an image is fetched, a script is silent for hours. The runner has
      // its own limits.
      response = await fetch(`http://runner/${name}`, {
        unix: socket,
        method: "POST",
        headers: {
          "content-type": typeof body === "string" ? "application/json" : SKILL_LAUNCH_TYPE,
          [RUNNER_PROTOCOL_HEADER]: String(RUNNER_PROTOCOL_VERSION),
        },
        body,
        timeout: false,
        signal,
      } as RequestInit);
    } catch {
      if (!signal?.aborted) seen(false);
      throw new Error("The runner can't be reached.");
    }
    if (response.ok) return response;
    const { error } = (await response.json().catch(() => ({}))) as { error?: unknown };
    throw new Error(
      `The runner answered "${name}" with ${response.status}${typeof error === "string" ? `: ${error}` : ""}`,
    );
  }

  async function request(name: string, what: unknown[]): Promise<unknown> {
    return answer(await ask(name, JSON.stringify(what)));
  }

  async function answer(response: Response) {
    try {
      return await response.json();
    } catch {
      seen(false);
      throw new Error("The runner broke off its answer.");
    }
  }

  async function* stream(name: string, what: unknown[]): AsyncGenerator<unknown> {
    const { body } = await ask(name, JSON.stringify(what));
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

  const calls = Object.keys(runnerInputs).map((key) => {
    const name = key as keyof RunnerRequests;
    return [
      name,
      STREAMS.includes(name)
        ? (...what: unknown[]) => stream(name, what)
        : (...what: unknown[]) => request(name, what),
    ];
  });

  const open_terminal: RunnerRequests["open_terminal"] = async (execution) => {
    const controller = new AbortController();
    const response = await ask("open_terminal", JSON.stringify([execution]), controller.signal);
    const reader = response.body?.getReader();
    let actions = Promise.resolve<unknown>(undefined);
    const input = (action: object) => {
      if (controller.signal.aborted) return;
      actions = actions
        .then(() => request("terminal_input", [execution, action]))
        .catch(() => controller.abort());
    };
    const terminal: Terminal = {
      output: (async function* () {
        if (!reader) return;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return;
            yield chunk.value;
          }
        } finally {
          controller.abort();
          await reader.cancel().catch(() => {});
        }
      })(),
      write: (keys) => input({ keys: Buffer.from(keys).toString("base64") }),
      resize: (columns, rows) => input({ columns, rows }),
      close: () => controller.abort(),
    };
    return terminal;
  };
  const usage: RunnerRequests["usage"] = async () => answer(await ask("usage", "[]"));
  const prepare_image: RunnerRequests["prepare_image"] = async (name, kind, execution) => {
    if (kind === "tool" && name === "glab" && !(await usage()).gitlabTools)
      return refuse("unavailable", GITLAB_RUNNER_UPDATE);
    return answer(
      await ask(
        "prepare_image",
        JSON.stringify(execution ? [name, kind, execution] : kind ? [name, kind] : [name]),
      ),
    );
  };

  const launch: RunnerRequests["launch"] = async ({ skills, ...spec }) => {
    const gitlab = spec.tools.some(({ tool }) => tool === "glab");
    const capabilities = spec.footer || gitlab ? await usage() : undefined;
    if (spec.footer && !capabilities?.toolFooters)
      return { admitted: false, why: "footer_unavailable", again: true };
    if (gitlab && !capabilities?.gitlabTools)
      return { admitted: false, why: "tool_unavailable", again: true };
    if (!skills) return answer(await ask("launch", JSON.stringify([spec])));
    const lines = [[spec, skills.hash], ...skills.items].values();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const line = lines.next();
        if (line.done) controller.close();
        else controller.enqueue(encoder.encode(`${JSON.stringify(line.value)}\n`));
      },
    });
    return answer(await ask("launch", body));
  };
  return {
    ...(Object.fromEntries(calls) as RunnerRequests),
    connected,
    connect_shim: (execution) => connectShim(dirname(socket), execution),
    launch,
    open_terminal,
    prepare_image,
  };
}
