import {
  type LiveEvent,
  type OpenConversation,
  type Operations,
  type Topic,
  topics,
} from "@runvo/api";
import type { Action, Problem } from "@runvo/core";
import { QueryClient, QueryObserver, type QueryObserverResult } from "@tanstack/query-core";
import type { Calls, Loaded, Views } from "./interfaces";
import type { makeLiveLine } from "./live";
import { box } from "./watched";

class Refused {
  constructor(readonly problems: Problem[]) {}
}

function topicOf(action: Action, input: object): Topic {
  const id = "id" in input ? input.id : undefined;
  let topic: object | undefined;
  if (action === "run.get" || action === "run.given") topic = { run: id };
  if (action === "run.log" && "execution" in input) topic = { log: input.execution };
  if (action === "run.activity" && "attempt" in input) topic = { activity: input.attempt };
  if (action === "chat.get") topic = { conversation: id };
  const known = topics.element.safeParse(topic);
  return known.success ? known.data : "overview";
}

/** Which answers an event makes old, by the start of the action's name. */
const AREAS: Record<Extract<LiveEvent, { is: "changed" }>["what"], string[]> = {
  projects: [
    "project.",
    "notification.webhook_list",
    "knowledge.search",
    "knowledge.ideas",
    "agent.saved",
  ],
  pipelines: ["pipeline.", "start.waiting", "notification.webhook_list", "agent.saved"],
  agents: ["agent.", "run.get", "chat.settings", "chat.get"],
  chat: ["chat.list", "chat.get", "chat.secret_inbox", "inbox.list", "system.status"],
  tools: ["tool.", "system.about"],
  skills: ["skill."],
  triggers: ["trigger.", "start.", "inbox.list"],
  connections: ["connection."],
  knowledge: ["knowledge."],
  system: ["system.", "chat.get", "notification.webhook_list", "notification.telegram_status"],
};
function madeOld(event: LiveEvent, action: string, input: unknown): boolean {
  const starts = (...names: string[]) => names.some((name) => action.startsWith(name));
  const about = (field: string, id: string) =>
    typeof input === "object" &&
    input !== null &&
    field in input &&
    Object.values(input).includes(id);
  switch (event.is) {
    case "run":
      return (
        (action === "run.get" || action === "run.files" || action === "run.given"
          ? about("id", event.run.id)
          : action === "run.list") ||
        starts("project.", "pipeline.list", "pipeline.get", "inbox.list", "chat.get") ||
        (action === "knowledge.ideas" && !!event.run.idea) ||
        (action === "knowledge.idea_compare" && about("pipeline", event.run.pipeline))
      );
    case "log":
      return action === "run.log" && about("execution", event.execution);
    case "activity":
      return action === "run.activity" && about("attempt", event.attempt);
    case "asks":
      return starts(
        "inbox.",
        "project.",
        "start.",
        "knowledge.idea_compare",
        "chat.get",
        "chat.list",
        "system.status",
      );
    case "message":
      return starts("chat.");
    // Put into the open conversation itself.
    case "reply":
      return false;
    case "changed":
      return (
        starts(...AREAS[event.what]) ||
        (action === "project.setup" &&
          ["pipelines", "agents", "tools", "triggers", "connections", "system"].includes(
            event.what,
          ))
      );
    case "start_over":
      return true;
  }
}

export function makeViews(call: Calls["call"], live: ReturnType<typeof makeLiveLine>) {
  const queries = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        gcTime: 0,
        networkMode: "always",
      },
    },
  });
  /** Made old while being asked: asked once more afterwards, so that a busy log can't starve its own view. */
  const again = new Set<string>();
  const renew = (hash: string) =>
    void queries.invalidateQueries({ predicate: (query) => query.queryHash === hash });
  queries.getQueryCache().subscribe(({ query }) => {
    if (query.state.fetchStatus === "idle" && again.delete(query.queryHash)) renew(query.queryHash);
  });
  const renewWhere = (old: (action: string, input: unknown, failed: boolean) => boolean) => {
    for (const query of queries.getQueryCache().getAll()) {
      if (!old(String(query.queryKey[0]), query.queryKey[1], query.state.status === "error"))
        continue;
      renewNowOrAfter(query);
    }
  };

  const renewNowOrAfter = (query: { queryHash: string; state: { fetchStatus: string } }) => {
    if (query.state.fetchStatus === "idle") renew(query.queryHash);
    else again.add(query.queryHash);
  };

  /** Puts one part of a reply into the open conversation, so that a long one isn't loaded again for every word. */
  function putReply({ conversation, message, index, part }: Extract<LiveEvent, { is: "reply" }>) {
    for (const query of queries
      .getQueryCache()
      .findAll({ queryKey: ["chat.get", { id: conversation }], exact: true })) {
      const old = queries.getQueryData<OpenConversation>(query.queryKey);
      const reply = old?.messages.find(({ id }) => id === message)?.reply ?? [];
      // What is on its way may be older than this part, and a gap means that something was missed.
      if (
        !old?.messages.some(({ id }) => id === message) ||
        query.state.fetchStatus !== "idle" ||
        index > reply.length
      )
        renewNowOrAfter(query);
      else
        queries.setQueryData<OpenConversation>(query.queryKey, {
          ...old,
          messages: old.messages.map((one) =>
            one.id === message
              ? { ...one, reply: [...reply.slice(0, index), part, ...reply.slice(index + 1)] }
              : one,
          ),
        });
    }
  }

  const watch: Views["watch"] = <A extends Action>(action: A, input: Operations[A]["in"]) => {
    type Out = Operations[A]["out"];
    const observer = new QueryObserver<Out, Refused>(queries, {
      queryKey: [action, input],
      ...(action === "trigger.list" &&
        "kind" in input &&
        (input.kind === "github" || input.kind === "gitlab") && { refetchInterval: 30_000 }),
      queryFn: async () => {
        const result = await call(action, input);
        if (!result.ok) throw new Refused(result.problems);
        return result.value;
      },
    });
    const view = box<Loaded<Out>>({ is: "loading" });
    const topic = topicOf(action, input);
    const read = (result: QueryObserverResult<Out, Refused>) => {
      const { data, error } = result;
      // A lost connection keeps what was there; any other refusal means it must not be shown.
      const lost = error?.problems[0]?.code === "unavailable";
      let next: Loaded<Out> = { is: "loading" };
      if (error && !(lost && data !== undefined)) next = { is: "failed", problems: error.problems };
      else if (data !== undefined)
        next = { is: "ready", value: data, old: lost || live.behind(topic) };
      const now = view.now();
      const same =
        now.is === next.is &&
        (now.is !== "ready" ||
          next.is !== "ready" ||
          (now.value === next.value && now.old === next.old));
      if (!same) view.set(next);
    };
    const reread = () => read(observer.getCurrentResult());
    const stop = [
      live.line.state.changed(reread),
      live.places.changed(reread),
      observer.subscribe(read),
      live.follow(
        [topic],
        () => {},
        () => renewNowOrAfter(observer.getCurrentQuery()),
      ),
    ];
    // An answer that another view already has is there at once, without telling.
    read(observer.getCurrentResult());
    return {
      now: view.now,
      changed: view.changed,
      close: () => {
        for (const end of stop) end();
      },
    };
  };

  return {
    watch,
    renew: (event: LiveEvent) =>
      event.is === "reply"
        ? putReply(event)
        : renewWhere((action, input) => madeOld(event, action, input)),
    inboxChanged: () =>
      renewWhere((action) => action === "inbox.list" || action === "project.list"),
    retryFailed: () => renewWhere((_action, _input, failed) => failed),
    /** Another person, or nobody: nothing that was loaded may be shown. */
    forget: () => void queries.resetQueries(),
  };
}
