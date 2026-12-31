import { createHash } from "node:crypto";
import { type Action, type Caller, MAX_SKILLS, ok, readSkill, refuse } from "@runvo/core";
import type { Backend, ReadTx, SkillSnapshot, Tx } from "@runvo/ports";
import type { Handles, Make } from "../interfaces";
import { unfinishedRuns } from "../runs/change";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const SHARED_SKILLS_USED = "shared_skills_used";

export function activeSharedExecutions(tx: ReadTx) {
  return unfinishedRuns(tx).flatMap((run) => {
    const unfinished = new Set<string>(
      run.facts.attempts
        .filter(({ state }) =>
          ["pending", "starting", "running", "waiting_input", "collecting"].includes(state),
        )
        .map(({ id }) => id),
    );
    return tx
      .table("executions")
      .find({ run: run.id })
      .filter(({ attempt }) => unfinished.has(attempt));
  });
}

const activeSkillSnapshots = (tx: ReadTx): SkillSnapshot[] =>
  activeSharedExecutions(tx).flatMap(({ skills }) => (skills?.entries.length ? [skills] : []));

function retire(tx: Tx, id: string) {
  if (tx.table("skills").find({ revision: id }, { limit: 1 }).length) return;
  const revisions = tx.table("skill_revisions");
  if (
    !activeSkillSnapshots(tx).some(({ entries }) => entries.some(({ revision }) => revision === id))
  ) {
    revisions.remove(id);
    return;
  }
  const row = revisions.get(id);
  if (row && !row.retired) revisions.replace(row, { ...row, retired: true });
}

export function pruneSkillRevisions(tx: Tx, active: SkillSnapshot[]) {
  const keep = new Set(active.flatMap(({ entries }) => entries.map(({ revision }) => revision)));
  for (const { revision } of tx.table("skills").find()) keep.add(revision);
  const revisions = tx.table("skill_revisions");
  for (const { id } of revisions.find({ retired: true })) if (!keep.has(id)) revisions.remove(id);
}

export function skillSnapshot(tx: ReadTx): SkillSnapshot {
  const entries = tx
    .table("skills")
    .find({ on: true })
    .map(({ name, revision }) => ({ name, revision }))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  return { hash: hash(entries), entries };
}

export function launchSkills(
  tx: ReadTx,
  snapshot: SkillSnapshot | undefined,
): Parameters<Backend["launch"]>[0]["skills"] {
  if (!snapshot?.entries.length) return undefined;
  return {
    hash: snapshot.hash,
    items: snapshot.entries.map(({ revision, name }) => {
      const row = tx.table("skill_revisions").get(revision);
      if (!row) throw new Error("A saved skill revision is missing.");
      return { name, files: row.files };
    }),
  };
}

export const makeSkills: Make<Handles<"skill">> = ({ store, clock }) => {
  const missing = () => refuse("not_found", "There is no such skill.");
  const changed = (tx: Tx, who: Caller, action: Action, about: string) => {
    tx.table("audit").add({
      id: clock.newId(),
      at: clock.now(),
      by: who.actor,
      entry: who.entry,
      ...(who.key && { key: who.key.name }),
      action,
      about,
      allowed: true,
    });
    tx.events.add({ at: clock.now(), about: {}, is: "changed", data: { what: "skills" } });
  };
  return {
    async "skill.list"() {
      return ok(
        store.read((tx) =>
          tx
            .table("skills")
            .find()
            .sort((a, b) => a.name.localeCompare(b.name, "en")),
        ),
      );
    },
    async "skill.get"(_who, { id }) {
      return store.read((tx) => {
        const skill = tx.table("skills").get(id);
        if (!skill) return missing();
        const content = tx.table("skill_revisions").get(skill.revision);
        if (!content) throw new Error("A saved skill revision is missing.");
        return ok({ ...skill, files: content.files });
      });
    },
    async "skill.save"(who, { id, revision, files }) {
      const result = readSkill(files);
      if (!result.ok) return result;
      const content = result.value;
      const version = hash({ name: content.name, files: content.files });
      return store.change((tx) => {
        const skills = tx.table("skills");
        const before = id ? skills.get(id) : undefined;
        if (id && !before) return missing();
        if (before && before.revision !== revision)
          return refuse(
            "changed_meanwhile",
            who.key?.may === "use_everything"
              ? `This skill is now at revision ${before.revision}. Read it again before saving.`
              : "This skill changed. Open it again before saving.",
          );
        const named = skills.find({ name: content.name })[0];
        if (named && named.id !== id) return refuse("invalid", "A skill already has that name.");
        if (!before && skills.find({}, { limit: MAX_SKILLS }).length >= MAX_SKILLS)
          return refuse("invalid", "You can have at most 50 skills.");
        const revisions = tx.table("skill_revisions");
        const existing = revisions.get(version);
        if (!existing) revisions.add({ id: version, ...content });
        else if (existing.retired) revisions.replace(existing, { id: version, ...content });
        const after = {
          id: before?.id ?? clock.newId(),
          name: content.name,
          description: content.description,
          on: before?.on ?? true,
          revision: version,
        };
        if (before) skills.replace(before, after);
        else skills.add(after);
        if (before && before.revision !== version) retire(tx, before.revision);
        changed(tx, who, "skill.save", after.id);
        return ok({ id: after.id });
      });
    },
    async "skill.switch"(who, { id, on }) {
      return store.change((tx) => {
        const skills = tx.table("skills");
        const before = skills.get(id);
        if (!before) return missing();
        skills.replace(before, { ...before, on });
        changed(tx, who, "skill.switch", id);
        return ok(null);
      });
    },
    async "skill.delete"(who, { id }) {
      return store.change((tx) => {
        const skills = tx.table("skills");
        const before = skills.get(id);
        if (!before) return missing();
        skills.remove(id);
        retire(tx, before.revision);
        changed(tx, who, "skill.delete", id);
        return ok(null);
      });
    },
  };
};
