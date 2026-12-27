import { inputs, type Operations, READS } from "@runvo/api";
import { type Action, accessRules, type Caller, ok, type RequestId, type Result, refuse } from "@runvo/core";
import type { Door, Make, Services, Visitor } from "../interfaces";
import { ownerOf, sessionId } from "../people";

const DAY = 24 * 60 * 60_000;
/** Anybody may ask these; who may really set up or sign in is decided by `People`. */
const OPEN: readonly Action[] = ["person.set_up", "person.sign_in", "system.status"];

/** What still works while the app is locked (CONTRACTS 11.2): looking, signing in and out, and a backup. */
const WHILE_LOCKED: readonly Action[] = [...READS, "person.set_up", "person.sign_in", "person.sign_out", "system.backup"];

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Handlers = { [A in Action]: (who: Caller, input: Operations[A]["in"], request: RequestId) => Promise<Result<Operations[A]["out"]>> };
type Schema<T> = { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[] }[] } } };
const schemas: { [A in Action]: Schema<Operations[A]["in"]> } = inputs;

function moduleOf(services: Services, action: Action): Partial<Handlers> | undefined {
  const modules: Record<string, Partial<Handlers>> = {
    project: services.projects,
    pipeline: services.pipelines,
    start: services.starts,
    run: services.runs,
    person: services.people,
    system: services.system,
  };
  return modules[action.slice(0, action.indexOf("."))];
}

/** What needs the session of the visitor, which a module never sees. */
function ofSession({ people }: Services, session: string | undefined, csrf: string): Partial<Handlers> {
  return {
    async "person.me"(who, input, request) {
      const me = await people["person.me"](who, input, request);
      return me.ok ? ok({ ...me.value, csrf }) : me;
    },
    async "person.sign_out"(who, input, request) {
      const out = await people["person.sign_out"](who, input, request);
      if (out.ok && session) people.close(session);
      return out;
    },
  };
}

/** The id of the thing that was asked about. Never a value, so no secret gets into the log. */
function aboutOf(input: unknown): string {
  const fields = new Map(typeof input === "object" && input ? Object.entries(input) : []);
  const found = ["id", "pipeline", "project", "login", "to"].map((name) => fields.get(name)).find((value) => typeof value === "string");
  return typeof found === "string" && UUID.test(found) ? found : "";
}

export const makeDoor: Make<Door> = ({ store, clock }, all) => {
  /** Writes that are still running, so that a repeat waits for the first answer. */
  const running = new Map<string, { action: Action; answer: Promise<unknown> }>();

  function record(who: Caller, action: Action, input: unknown, allowed: boolean) {
    store.change((tx) => tx.table("audit").add({ id: clock.newId(), at: clock.now(), by: who.actor, entry: who.entry, action, about: aboutOf(input), allowed }));
  }

  function check<A extends Action>(who: Visitor, action: A, input: unknown): Result<Operations[A]["in"]> {
    if (!who.caller && !OPEN.includes(action)) return refuse("signed_out", "Please sign in.");
    if (!Object.hasOwn(schemas, action)) return refuse("not_found", "There is no such action.");
    const parsed = schemas[action].safeParse(input);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path.join(".");
      return refuse("invalid", field ? `"${field}" isn't right.` : "This request isn't right.", field ? { field } : undefined);
    }
    if (!who.caller) return ok(parsed.data);
    const owner = store.read(ownerOf)?.id;
    const button = action === "run.press" ? new Map(Object.entries(parsed.data as object)).get("button") : undefined;
    const verdict = accessRules.can(who.caller, action, { ...(owner && { owner }), ...(typeof button === "string" && { fields: [button] }) });
    if (verdict === "yes") return ok(parsed.data);
    record(who.caller, action, parsed.data, false);
    return refuse("not_allowed", verdict === "no" ? "You aren't allowed to do this." : "This needs your approval first.");
  }

  async function call<A extends Action>(who: Visitor, action: A, input: Operations[A]["in"], request: RequestId): Promise<Result<Operations[A]["out"]>> {
    const services = all();
    const cookie = who.session;
    const csrf = cookie ? store.read((tx) => tx.table("sessions").get(sessionId(cookie))?.csrf) : undefined;
    const own = ofSession(services, cookie, csrf ?? "");
    const module = own[action] ? own : moduleOf(services, action);
    const caller: Caller = who.caller ?? { actor: { service: "app", id: "visitor" }, entry: who.listener === "public_app" ? "public_app" : "app" };
    return (await module?.[action]?.(caller, input, request)) ?? refuse("unavailable", "This isn't available yet.");
  }

  /** Runs a write once for each request id of a caller. */
  function once<A extends Action>(who: Visitor, action: A, input: Operations[A]["in"], request: RequestId): Promise<Result<Operations[A]["out"]>> {
    type Answer = Promise<Result<Operations[A]["out"]>>;
    // A stranger can't make us store anything.
    if (!who.caller) return call(who, action, input, request);
    const { caller } = who;
    const id = `${"user" in caller.actor ? caller.actor.user : `${caller.actor.service}/${caller.actor.id}`}:${request}`;
    const before =
      running.get(id) ??
      store.change((tx) => {
        for (const row of tx.table("requests").find()) if (row.at <= clock.now() - DAY) tx.table("requests").remove(row.id);
        const row = tx.table("requests").get(id);
        return row && { action: row.action, answer: row.answer };
      });
    if (before && before.action !== action) return Promise.resolve(refuse("invalid", "This request id was already used."));
    // Begun, but never answered: the app stopped in between.
    if (before && before.answer === null) return Promise.resolve(refuse("changed_meanwhile", "Runvo stopped while it was doing this. Look whether it happened before you try again."));
    if (before) return Promise.resolve(before.answer) as Answer;
    const begun = { id, action, answer: null, at: clock.now() };
    store.change((tx) => tx.table("requests").add(begun));
    const answer = (async () => {
      let result: Result<Operations[A]["out"]>;
      try {
        result = await call(who, action, input, request);
      } catch (error) {
        // The module's transaction has kept nothing, so the same request may come again.
        store.change((tx) => tx.table("requests").remove(id));
        throw error;
      }
      record(caller, action, input, true);
      store.change((tx) => tx.table("requests").replace(begun, { ...begun, answer: result }));
      return result;
    })().finally(() => running.delete(id));
    running.set(id, { action, answer });
    return answer;
  }

  return {
    async handle(who, action, input, request) {
      const checked = check(who, action, input);
      if (!checked.ok) return checked;
      const locked = WHILE_LOCKED.includes(action) ? undefined : all().system.locked();
      if (locked) return refuse("locked", `The app is locked: ${locked}`);
      if (READS.includes(action)) return call(who, action, checked.value, request ?? (clock.newId() as RequestId));
      if (!request) return refuse("invalid", "This request has no id.");
      if (action !== "person.sign_out" || !who.caller) return once(who, action, checked.value, request);
      // Never answered from memory: each session must really end.
      record(who.caller, action, checked.value, true);
      return call(who, action, checked.value, request);
    },
  };
};
