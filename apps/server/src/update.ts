import { id, refuse } from "@runvo/core";
import type { Ports } from "@runvo/ports";
import type { Services } from "@runvo/services";
import type { At } from "./web";

export const updating = "Runvo is being updated.";

const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="refresh" content="3"><title>${updating}</title>
<body style="color-scheme:light dark;font:16px/1.5 system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem">
<h1>${updating}</h1><p>This page will reload when Runvo is ready.</p></body></html>`;

export function serveMaintenance({ port, hostname }: Pick<At, "port" | "hostname">) {
  return Bun.serve({
    port,
    hostname,
    fetch(request) {
      if (new URL(request.url).pathname.startsWith("/hooks/"))
        return new Response("Not found.", { status: 404 });
      const headers = {
        "retry-after": "3",
        "cache-control": "no-store",
        "x-runvo-maintenance": "1",
      };
      const acceptsPage =
        request.method === "GET" && request.headers.get("accept")?.includes("text/html");
      if (acceptsPage)
        return new Response(page, {
          status: 503,
          headers: {
            ...headers,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          },
        });
      return Response.json(refuse("unavailable", updating), { status: 503, headers });
    },
  });
}

/**
 * Only the local owner-facing socket calls this. The runner remains the authority on what is still
 * busy.
 */
export async function updateStatus(
  { store, clock, backend }: Pick<Ports, "store" | "clock" | "backend">,
  services: Services,
  action: string,
) {
  const on = action !== "finish";
  store.change((tx) => {
    const settings = tx.table("settings");
    const present = settings.get("update");
    if (on === Boolean(present)) return;
    if (on) settings.add({ id: "update", value: true });
    else settings.remove("update");
    tx.events.add({ at: clock.now(), about: {}, is: "changed", data: { what: "system" } });
  });
  if (!on) return [];
  await services.agents.rest();
  await services.chat.rest();
  const pending = await backend.list();
  const work = store.read((tx) =>
    pending.flatMap(({ execution, state }) => {
      const active = state === "running" || state === "possibly_started";
      // The runner keeps a sign-in as long as its login, long after its terminal has ended.
      const login = tx
        .table("logins")
        .find()
        .find((entry) => entry.madeBy === execution || entry.signIn?.execution === execution);
      if (login)
        return active
          ? [{ execution, run: undefined, active, name: `Sign-in to ${login.agent}` }]
          : [];
      const tool = tx
        .table("tool_logins")
        .find()
        .find(
          (entry) =>
            entry.madeBy === execution ||
            entry.signIn?.execution === execution ||
            entry.signIn?.check === execution ||
            entry.test === execution,
        );
      if (tool)
        return active
          ? [{ execution, run: undefined, active, name: `${tool.tool} login ${tool.name}` }]
          : [];
      const row =
        tx.table("executions").get(execution) ??
        tx
          .table("executions")
          .find()
          .find((entry) => entry.tools?.some((tool) => tool.check === execution));
      const run = row && tx.table("runs").get(row.run);
      const start =
        !run &&
        tx
          .table("start_requests")
          .find({ state: "checking" })
          .find((entry) => entry.checkExecution === execution);
      const chat = tx
        .table("conversations")
        .find()
        .some(({ box }) => box?.id === execution);
      if (chat) return [{ execution, run: undefined, active, name: "Chat with the main agent" }];
      const pipeline = start ? tx.table("pipelines").get(start.pipeline) : undefined;
      return [
        {
          execution,
          run,
          active,
          name: run?.facts.compiled.pipeline.name ?? pipeline?.name ?? execution,
        },
      ];
    }),
  );
  if (action === "stop") {
    const who = { actor: { service: "app", id: "update" }, entry: "service" } as const;
    const active = work.filter((entry) => entry.active);
    for (const runId of new Set(active.flatMap(({ run }) => (run ? [run.id] : [])))) {
      const run = store.read((tx) => tx.table("runs").get(runId));
      if (run && !run.facts.wantStop)
        await services.runs["run.press"](
          who,
          { id: runId, button: "stop_run", basis: String(run.facts.basis) },
          id<"request">().parse(clock.newId()),
        );
    }
    for (const { execution, run } of active) if (!run) await backend.stop(execution, "stopped");
  }
  return [...new Set(work.map(({ name }) => name))];
}
