// For the tests of this folder: a small server that pages, breaks, forgets and ends like the real
// one (packages/api/src/web.ts).
import type { LiveEvent, RunView } from "@runvo/api";
import { API } from "@runvo/api";
import type { ExecutionId, RunId, RunState } from "@runvo/core";

export const RUN = "01900000-0000-7000-8000-000000000101" as RunId;
export const ALPHA = "01900000-0000-7000-8000-000000000001";
export const BETA = "01900000-0000-7000-8000-000000000002";

export const execution = (n: number) =>
  `01900000-0000-7000-8000-${String(n).padStart(12, "0")}` as ExecutionId;

export const KEY = "runvo_test_key";

const YAML =
  "version: 1\nname: Deploy\ninputs:\n  count: { type: number, default: 1 }\n  dry: { type: boolean, default: false }\n  note: { type: string, default: x }\nsteps:\n  - { id: s, type: script, image: a, run: x }\n";

type Log = {
  texts: Map<number, string>;
  end: number;
  over: boolean;
  missing?: string;
  broken?: boolean;
};

type News = LiveEvent extends infer E ? (E extends LiveEvent ? Omit<E, "number"> : never) : never;

export function testServer(page = 3) {
  const logs = new Map<string, Log>();
  const events: LiveEvent[] = [];
  const lines = new Set<{ topics: string; out: ReadableStreamDefaultController<string> }>();
  const seen = {
    keys: [] as (string | null)[],
    writes: [] as [string, unknown][],
    topics: [] as string[],
  };
  const steps: { name: string; state: string; executions: string[] }[] = [];
  const answers: Record<string, (input: Record<string, unknown>) => unknown> = {};
  let state: RunState = "running";
  let valid = true;
  let maintaining = false;
  /**
   * Called when a live line is asked for, before it is open: what happens here is told to nobody.
   */
  let connecting = (_time: number) => {};

  const view = () =>
    ({
      id: RUN,
      name: "Deploy",
      state,
      steps: steps.map((step) => ({
        ...step,
        executions: [...step.executions],
        continuedAnyway: false,
      })),
      basis: "1",
      buttons: [],
    }) as unknown as RunView;

  const tell = (news: News) => {
    const event = { ...news, number: events.length + 1 } as LiveEvent;
    events.push(event);
    for (const { topics, out } of lines)
      if (event.is !== "log" || topics.includes(event.execution))
        out.enqueue(`id: ${event.number}\ndata: ${JSON.stringify(event)}\n\n`);
  };

  const logOf = (id: string) => {
    const log: Log = logs.get(id) ?? { texts: new Map(), end: 0, over: false };
    logs.set(id, log);
    return log;
  };

  const cut = () => {
    for (const { out } of lines) out.close();
    lines.clear();
  };

  const linesOf = (log: Log, from: number, to: number) =>
    [...log.texts]
      .filter(([position]) => position >= from && position < to)
      .map(([position, text]) => ({ position, at: 1, stream: "out" as const, text }));

  const world = {
    seen,
    answers,
    maintenance(on: boolean) {
      maintaining = on;
    },
    cut,
    open: () => lines.size,
    revoke() {
      valid = false;
      cut();
    },
    onConnect: (work: typeof connecting) => (connecting = work),
    step(name: string, now: string, ...executions: number[]) {
      const step = steps.find((one) => one.name === name) ?? { name, state: now, executions: [] };
      if (!steps.includes(step)) steps.push(step);
      step.state = now;
      for (const n of executions) step.executions.push(execution(n));
      tell({ is: "run", run: view() });
    },
    say(n: number, ...texts: string[]) {
      const log = logOf(execution(n));
      const from = log.end;
      for (const text of texts) log.texts.set(log.end++, text);
      tell({ is: "log", execution: execution(n), lines: linesOf(log, from, log.end) });
    },
    log: (n: number) => logOf(execution(n)),
    end(now: RunState) {
      state = now;
      if (now !== "running" && now !== "waiting") for (const log of logs.values()) log.over = true;
      tell({ is: "run", run: view() });
    },
  };

  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refused = (code: string, text: string) =>
    Response.json({ ok: false, problems: [{ code, text }] });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (maintaining)
        return Response.json(
          { ok: false, problems: [{ code: "unavailable", text: "Runvo is being updated." }] },
          { status: 503, headers: { "x-runvo-maintenance": "1" } },
        );
      const url = new URL(request.url);
      const action = url.pathname.slice(5);
      const key = request.headers.get("authorization");
      seen.keys.push(key);
      const good = valid && key === `Bearer ${KEY}`;
      if (action === "system.status")
        return ok({ version: "1", api: API, needsSetUp: false, signedIn: good, problems: [] });
      if (!good) return refused("signed_out", "This key doesn't work.");
      if (action === "live") {
        const topics = url.searchParams.get("topics") ?? "";
        const after = url.searchParams.get("after");
        seen.topics.push(topics);
        connecting(seen.topics.length);
        const missed =
          after === null
            ? []
            : events
                .slice(Number(after))
                .filter((event) => event.is !== "log" || topics.includes(event.execution));
        let line: Parameters<typeof lines.add>[0];
        const body = new ReadableStream<string>({
          start(out) {
            line = { topics, out };
            lines.add(line);
            out.enqueue(": open\n\n");
            for (const event of missed)
              out.enqueue(`id: ${event.number}\ndata: ${JSON.stringify(event)}\n\n`);
          },
          cancel: () => void lines.delete(line),
        });
        return new Response(body.pipeThrough(new TextEncoderStream()), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      const input =
        request.method === "POST"
          ? (await request.json()).input
          : JSON.parse(url.searchParams.get("input") ?? "{}");
      if (request.method === "POST") seen.writes.push([action, input]);
      const own = answers[action]?.(input);
      if (own !== undefined) return ok(own);
      if (action === "run.get") return ok(view());
      if (action === "run.log") {
        const log = logOf(input.execution);
        if (log.broken) return refused("unavailable", "Something went wrong. Try again.");
        const next = Math.min(log.end, input.from + page);
        const over = log.over && next >= log.end;
        // The real server doesn't read at the very moment of the answer either.
        const answer = {
          lines: linesOf(log, input.from, next),
          next,
          over,
          ...(log.missing && { missing: log.missing }),
        };
        await Bun.sleep(2);
        return ok(answer);
      }
      if (action === "person.me") return ok({ id: "u", name: "Owner", entry: "cli", csrf: "" });
      if (action === "project.list")
        return ok(
          [ALPHA, BETA].map((id, i) => ({
            id,
            name: ["Alpha", "Beta"][i],
            paused: false,
            running: 0,
            asks: 0,
          })),
        );
      if (action === "pipeline.list") {
        const all = [
          { id: "p1", project: ALPHA, name: "Build" },
          { id: "p2", project: BETA, name: "Build" },
          { id: "p3", project: ALPHA, name: "Deploy" },
        ].filter((pipeline) => !input.project || pipeline.project === input.project);
        const from = Number(input.next ?? 0);
        return ok({
          items: all.slice(from, from + 2),
          ...(all.length > from + 2 && { next: String(from + 2) }),
        });
      }
      if (action === "pipeline.get") return ok({ id: input.id, yaml: YAML });
      if (action === "run.press") return ok(view());
      return refused("not_found", `There is no ${action} here.`);
    },
  });
  return { ...world, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
