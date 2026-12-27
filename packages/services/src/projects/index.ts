import { ok, type ProjectId, type RunState, refuse } from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import type { Make, Projects } from "../interfaces";
import { changed } from "../system";

export const unfinished = (state: RunState): boolean => state === "queued" || state === "running" || state === "waiting";
export function projectOf(tx: ReadTx, id: ProjectId): Row<"projects"> | undefined {
  const row = tx.table("projects").get(id);
  return row?.removedAt === undefined ? row : undefined;
}

export const makeProjects: Make<Projects> = ({ store, clock }, all) => {
  const missing = () => refuse("not_found", "There is no such project.");
  // `asks` stays 0 until the Inbox is built.
  const view = (tx: ReadTx, { id, name }: Row<"projects">) => ({
    id,
    name,
    paused: all().system.pausedAt(id, clock.now()),
    running: tx.table("runs").find({ project: id, state: "running" }).length,
    asks: 0,
  });

  return {
    async "project.list"() {
      return ok(
        store.read((tx) =>
          tx
            .table("projects")
            .find()
            .filter((row) => row.removedAt === undefined)
            .map((row) => view(tx, row)),
        ),
      );
    },
    async "project.save"(who, { id, name }) {
      return store.change((tx) => {
        const before = id && projectOf(tx, id);
        if (id && !before) return missing();
        const row = before ? { ...before, name } : { id: clock.newId() as ProjectId, name, createdBy: who.actor, createdAt: clock.now() };
        if (before) tx.table("projects").replace(before, row);
        else tx.table("projects").add(row);
        changed(tx, clock.now(), "projects", who.actor);
        return ok(view(tx, row));
      });
    },
    async "project.delete"(who, { id }) {
      return store.change((tx) => {
        const row = projectOf(tx, id);
        if (!row) return missing();
        if (
          tx
            .table("runs")
            .find({ project: id })
            .some((run) => unfinished(run.state))
        )
          return refuse("changed_meanwhile", "A run of this project isn't over. Stop it first.");
        const now = clock.now();
        tx.table("projects").replace(row, { ...row, removedAt: now });
        for (const pipeline of tx.table("pipelines").find({ project: id })) if (pipeline.removedAt === undefined) tx.table("pipelines").replace(pipeline, { ...pipeline, removedAt: now });
        changed(tx, now, "projects", who.actor);
        changed(tx, now, "pipelines", who.actor);
        return ok(null);
      });
    },
  };
};
