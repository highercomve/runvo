import { footerProblem, ok, type ProjectId, type RunState, refuse, validFooter } from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import { openInInbox } from "../inbox/ignored";
import type { Make, Projects } from "../interfaces";
import { stopLearning } from "../knowledge/learner";
import { allowsPipeline, allowsProject } from "../people";
import { savedInputsKey } from "../pipelines";
import { changed } from "../system";
import { removeSchedulesForProject } from "../triggers";
import { projectSetup } from "./setup";
import { trustedRepositories } from "./trusted-repos";

export const unfinished = (state: RunState): boolean =>
  state === "queued" || state === "running" || state === "waiting";

export function projectOf(tx: ReadTx, id: ProjectId): Row<"projects"> | undefined {
  const row = tx.table("projects").get(id);
  return row?.removedAt === undefined ? row : undefined;
}

export const makeProjects: Make<Projects> = (ports, all) => {
  const { store, clock } = ports;
  const missing = () => refuse("not_found", "There is no such project.");
  const readyToolProjects = (tx: ReadTx) =>
    new Set(
      tx
        .table("tool_logins")
        .find()
        .flatMap((login) => (login.enabled && login.folder ? login.projects : [])),
    );

  const view = (
    tx: ReadTx,
    { id, name, footer, footerHint }: Row<"projects">,
    withTool = false,
    pipelines?: readonly string[],
  ) => {
    const now = clock.now();
    const raw = tx.table("settings").get(`pause:${id}`)?.value as
      | { since?: number; until?: number; note?: string }
      | undefined;
    const pause =
      raw &&
      (raw.since === undefined || now >= raw.since) &&
      (raw.until === undefined || now < raw.until)
        ? raw
        : undefined;
    return {
      id,
      name,
      ...(footer && { footer }),
      ...((footerHint === "pending" || (footerHint === undefined && withTool)) && {
        footerHint: true as const,
      }),
      paused: all().system.pausedAt(id, now),
      ...(pause && { pause }),
      running: tx
        .table("runs")
        .find({ project: id, state: "running" })
        .filter(({ pipeline }) => !pipelines || pipelines.includes(pipeline)).length,
      asks: tx
        .table("asks")
        .find({ project: id, state: "open" })
        .filter((ask) => {
          if (!openInInbox(tx, ask)) return false;
          const found = ask.run && tx.table("runs").get(ask.run);
          return !pipelines || (found && pipelines.includes(found.pipeline));
        }).length,
    };
  };

  return {
    async "project.list"(who) {
      return ok(
        store.read((tx) => {
          const chosen =
            who.key?.pipelines &&
            new Set(
              tx
                .table("pipelines")
                .find()
                .filter((row) => row.removedAt === undefined && allowsPipeline(who, row.id))
                .map(({ project }) => project),
            );
          const rows = tx
            .table("projects")
            .find()
            .filter(
              (row) =>
                row.removedAt === undefined &&
                allowsProject(who, row.id) &&
                (!chosen || chosen.has(row.id)),
            );
          const withTool = rows.some((row) => row.footerHint === undefined)
            ? readyToolProjects(tx)
            : undefined;
          return rows.map((row) => view(tx, row, withTool?.has(row.id), who.key?.pipelines));
        }),
      );
    },
    async "project.save"(who, { id, name }) {
      return store.change((tx) => {
        const before = id && projectOf(tx, id);
        if (id && !before) return missing();
        const row = before
          ? { ...before, name }
          : { id: clock.newId() as ProjectId, name, createdBy: who.actor, createdAt: clock.now() };
        if (before) tx.table("projects").replace(before, row);
        else tx.table("projects").add(row);
        changed(tx, clock.now(), "projects", who.actor);
        return ok(
          view(
            tx,
            row,
            !!before && before.footerHint === undefined && readyToolProjects(tx).has(row.id),
          ),
        );
      });
    },
    async "project.footer.save"(who, { project, ...footer }) {
      if (!validFooter(footer.template))
        return refuse("invalid", footerProblem, { field: "template" });
      return store.change((tx) => {
        const row = projectOf(tx, project);
        if (!row) return missing();
        const now = clock.now();
        tx.table("projects").replace(row, { ...row, footer, footerHint: "seen" });
        tx.table("audit").add({
          id: clock.newId(),
          at: now,
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "project.footer.save",
          about: project,
          allowed: true,
        });
        changed(tx, now, "projects", who.actor);
        return ok(footer);
      });
    },
    async "project.footer.dismiss"(who, { project }) {
      return store.change((tx) => {
        const row = projectOf(tx, project);
        if (!row) return missing();
        if (row.footerHint !== "seen") {
          tx.table("projects").replace(row, { ...row, footerHint: "seen" });
          changed(tx, clock.now(), "projects", who.actor);
        }
        return ok(null);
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
        for (const pipeline of tx.table("pipelines").find({ project: id })) {
          if (pipeline.removedAt === undefined) {
            tx.table("pipelines").replace(pipeline, { ...pipeline, removedAt: now });
            tx.table("settings").remove(savedInputsKey(pipeline.id));
          }
        }
        for (const text of tx.table("confirmed_texts").find({ project: id }))
          tx.table("confirmed_texts").remove(text.id);
        removeSchedulesForProject(tx, id, now);
        stopLearning(tx, clock, "The project was deleted.", { project: id });
        tx.table("learners").remove(id);
        changed(tx, now, "projects", who.actor);
        changed(tx, now, "pipelines", who.actor);
        changed(tx, now, "triggers", who.actor);
        return ok(null);
      });
    },
    ...trustedRepositories(ports, all),
    ...projectSetup(ports, all),
  };
};
