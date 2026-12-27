import { API, type Operations } from "@runvo/api";
import { type Actor, ok, type ProjectId, refuse, type Time } from "@runvo/core";
import type { Ports, ReadTx, Tx } from "@runvo/ports";
import type { Make, System } from "../interfaces";
import { ownerOf } from "../people";
import { stopCheckingStarts } from "../starts/check";

const VERSION = "0.1.0";
const PAGE = 50;
type Pause = { until?: Time; note?: string };
const pauseId = (project?: ProjectId): string => (project ? `pause:${project}` : "pause");

/** Tells open pages that a list has changed. */
export function changed(tx: Tx, at: Time, what: "projects" | "pipelines" | "system", by?: Actor) {
  tx.events.add({ at, about: {}, is: "changed", data: { what }, ...(by && { by }) });
}

function put(tx: Tx, id: string, value: unknown) {
  tx.table("settings").remove(id);
  tx.table("settings").add({ id, value });
}

const nameOf = (tx: ReadTx, by?: Actor): string => {
  if (!by) return "unknown";
  return "user" in by ? (tx.table("users").get(by.user)?.name ?? by.user) : by.service;
};

/** Works on the job `lock_runner`. Throws if the runner can't be reached, so that the job is tried again. */
export async function lockRunner({ store, backend }: Pick<Ports, "store" | "backend">): Promise<void> {
  const reason = store.read((tx) => tx.table("settings").get("locked")?.value) as string | undefined;
  if (reason !== undefined) await backend.lock(reason);
}

export const makeSystem: Make<System> = ({ store, clock, backend }, all) => {
  // Only this module writes these settings. Kept in memory, because others ask in the middle of their own transaction.
  const read = () => new Map(store.read((tx) => tx.table("settings").find()).map((row) => [row.id, row.value]));
  let saved = read();
  const problems = new Map<string, string>();
  const change = (work: (tx: Tx) => void) => {
    store.change(work);
    saved = read();
  };

  const pause = (id: string, at: Time): Pause | undefined => {
    const found = saved.get(id) as Pause | undefined;
    return found && (found.until === undefined || at < found.until) ? found : undefined;
  };
  const locked = () => saved.get("locked") as string | undefined;
  const notYet = async () => refuse("unavailable", "This isn't available yet.");

  return {
    pausedAt: (project, at) => Boolean(pause(pauseId(), at) ?? pause(pauseId(project), at)),
    locked,
    problem(key, text) {
      if (problems.get(key) === text) return;
      if (text === undefined) problems.delete(key);
      else problems.set(key, text);
      store.change((tx) => changed(tx, clock.now(), "system"));
    },
    async lock(reason) {
      change((tx) => {
        tx.jobs.add({ key: "lock_runner", job: { do: "lock_runner" } });
        // The first reason stays: it is what went wrong.
        if (tx.table("settings").get("locked")) return;
        put(tx, "locked", reason);
        changed(tx, clock.now(), "system");
      });
      // At once if possible; if the runner can't be reached, the job tells it later.
      await lockRunner({ store, backend }).catch(() => {});
    },

    async "system.status"(who) {
      const needsSetUp = store.read((tx) => !ownerOf(tx) && !tx.table("settings").get("owner_set_up"));
      const signedIn = "user" in who.actor;
      const status: Operations["system.status"]["out"] = { version: VERSION, api: API, needsSetUp, signedIn, problems: [] };
      // A stranger learns nothing about the state of the app.
      if (!signedIn) return ok(status);
      const paused = pause(pauseId(), clock.now());
      const why = locked();
      const currentProblems = [...problems.values()].map((text) => ({ code: "unavailable" as const, text }));
      return ok({ ...status, problems: currentProblems, ...(paused && { paused }), ...(why !== undefined && { locked: why }) });
    },
    async "system.pause"(who, { project, on, until, note }) {
      if (project) {
        const found = store.read((tx) => tx.table("projects").get(project));
        if (!found || found.removedAt !== undefined) return refuse("not_found", "There is no such project.");
      }
      change((tx) => {
        if (on) put(tx, pauseId(project), { ...(until !== undefined && { until }), ...(note && { note }) } satisfies Pause);
        else tx.table("settings").remove(pauseId(project));
        changed(tx, clock.now(), "system", who.actor);
        changed(tx, clock.now(), "projects", who.actor);
      });
      return ok(null);
    },
    async "system.stop_everything"(who) {
      change((tx) => {
        put(tx, pauseId(), {} satisfies Pause);
        all().runs.stopAll(tx);
        stopCheckingStarts(tx, clock);
        changed(tx, clock.now(), "system", who.actor);
        changed(tx, clock.now(), "projects", who.actor);
      });
      return ok(null);
    },
    async "system.settings"() {
      return ok((saved.get("app") ?? {}) as Record<string, unknown>);
    },
    async "system.save_settings"(who, input) {
      change((tx) => {
        put(tx, "app", { ...(tx.table("settings").get("app")?.value as object | undefined), ...input });
        changed(tx, clock.now(), "system", who.actor);
      });
      return ok(null);
    },
    async "system.audit"(_who, { next }) {
      return ok(
        store.read((tx) => {
          const rows = tx.table("audit").find({}, { limit: PAGE + 1, ...(next && { next }) });
          const items = rows.slice(0, PAGE).map((row) => ({ at: row.at, who: nameOf(tx, row.by), action: row.action, about: row.about }));
          const last = rows.length > PAGE ? rows[PAGE - 1]?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },
    "system.backup": notYet,
  };
};
