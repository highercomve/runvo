import { footerProblem, ok, type ProjectId, parseRepoUrl, type RunState, refuse, validFooter } from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import type { Make, Projects } from "../interfaces";
import { allowsProject } from "../people";
import { savedInputsKey } from "../pipelines";
import { trustedReposKey } from "../starts/check";
import { changed } from "../system";
import { removeSchedulesForProject } from "../triggers";

export const unfinished = (state: RunState): boolean => state === "queued" || state === "running" || state === "waiting";
export function projectOf(tx: ReadTx, id: ProjectId): Row<"projects"> | undefined {
  const row = tx.table("projects").get(id);
  return row?.removedAt === undefined ? row : undefined;
}

export const makeProjects: Make<Projects> = ({ store, clock }, all) => {
  const missing = () => refuse("not_found", "There is no such project.");
  const readyToolProjects = (tx: ReadTx) =>
    new Set(
      tx
        .table("tool_logins")
        .find()
        .flatMap((login) => (login.enabled && login.folder ? login.projects : [])),
    );
  const view = (tx: ReadTx, { id, name, footer, footerHint }: Row<"projects">, withTool = false) => {
    const now = clock.now();
    const raw = tx.table("settings").get(`pause:${id}`)?.value as { since?: number; until?: number; note?: string } | undefined;
    const pause = raw && (raw.since === undefined || now >= raw.since) && (raw.until === undefined || now < raw.until) ? raw : undefined;
    return {
      id,
      name,
      ...(footer && { footer }),
      ...((footerHint === "pending" || (footerHint === undefined && withTool)) && { footerHint: true as const }),
      paused: all().system.pausedAt(id, now),
      ...(pause && { pause }),
      running: tx.table("runs").find({ project: id, state: "running" }).length,
      asks: tx.table("asks").find({ project: id, state: "open" }).length,
    };
  };

  return {
    async "project.list"(who) {
      return ok(
        store.read((tx) => {
          const rows = tx
            .table("projects")
            .find()
            .filter((row) => row.removedAt === undefined && allowsProject(who, row.id));
          const withTool = rows.some((row) => row.footerHint === undefined) ? readyToolProjects(tx) : undefined;
          return rows.map((row) => view(tx, row, withTool?.has(row.id)));
        }),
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
        return ok(view(tx, row, !!before && before.footerHint === undefined && readyToolProjects(tx).has(row.id)));
      });
    },
    async "project.footer.save"(who, { project, ...footer }) {
      if (!validFooter(footer.template)) return refuse("invalid", footerProblem, { field: "template" });
      return store.change((tx) => {
        const row = projectOf(tx, project);
        if (!row) return missing();
        const now = clock.now();
        tx.table("projects").replace(row, { ...row, footer, footerHint: "seen" });
        tx.table("audit").add({ id: clock.newId(), at: now, by: who.actor, entry: who.entry, action: "project.footer.save", about: project, allowed: true });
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
        removeSchedulesForProject(tx, id, now);
        changed(tx, now, "projects", who.actor);
        changed(tx, now, "pipelines", who.actor);
        changed(tx, now, "triggers", who.actor);
        return ok(null);
      });
    },
    async "project.trusted_repos.get"(_who, { project }) {
      return store.read((tx) => {
        if (!projectOf(tx, project)) return missing();
        const saved = tx.table("settings").get(trustedReposKey(project))?.value;
        const repos = Array.isArray(saved) ? saved.filter((item): item is string => typeof item === "string") : [];
        return ok({ repos });
      });
    },
    async "project.trusted_repos.set"(who, { project, repos }) {
      return store.change((tx) => {
        if (!projectOf(tx, project)) return missing();
        const normalized: string[] = [];
        for (const raw of repos) {
          const parsed = parseRepoUrl(raw);
          if (!parsed.ok) return parsed;
          const segments = parsed.value.url.slice(`https://${parsed.value.host}`.length).split("/").filter(Boolean);
          if (segments.length < 2) return refuse("invalid", `Repository URL must include owner and name: ${raw}`);
          if (!normalized.includes(parsed.value.url)) normalized.push(parsed.value.url);
        }
        const key = trustedReposKey(project);
        const existing = tx.table("settings").get(key);
        if (existing) tx.table("settings").replace(existing, { id: key, value: normalized });
        else tx.table("settings").add({ id: key, value: normalized });
        changed(tx, clock.now(), "projects", who.actor);
        return ok({ repos: normalized });
      });
    },
  };
};
