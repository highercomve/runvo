import type { TextReviewSummary } from "@runvo/api";
import type { Caller, EventTextName, WebhookEvent } from "@runvo/core";
import type { ReadTx, Row, Tx } from "@runvo/ports";
import type { RepositoryFacts } from "../interfaces";
import { fingerprint } from "./provider";

export const eventLifetime = 14 * 24 * 60 * 60_000;

export function canReadOutside(who: Caller) {
  return !who.key && (who.entry === "app" || who.entry === "public_app");
}

export function reviewSummary(
  row: Row<"start_requests">,
  pipeline: Pick<Row<"pipelines">, "name">,
): TextReviewSummary {
  return {
    id: row.id,
    event: row.githubEvent ?? "Repository event",
    pipeline: pipeline.name,
    ...(row.state === "checking" && { checking: true }),
    checkRound: row.checkRound,
    ...(row.outside && { outside: true }),
    reason:
      row.reason === "Text from an account shared with Runvo needs confirmation."
        ? row.outside?.reason
        : (row.problem ?? row.reason ?? row.outside?.reason),
  };
}

export function outsideHold(
  tx: ReadTx,
  row: Row<"start_requests">,
  now: number,
  reason: string,
): Partial<Row<"start_requests">> {
  if (!row.outsideEvent || !row.httpTrigger) return {};
  const count = tx
    .table("start_requests")
    .find({ httpTrigger: row.httpTrigger })
    .filter((item) => item.id !== row.id && item.outside && openTextReview(tx, item, now)).length;
  const overflow = !row.outside && count >= 20;
  return {
    outside: { reason, ...((row.outside?.overflow || overflow) && { overflow: true }) },
    textReview: overflow || row.outside?.overflow ? undefined : true,
    githubPaused: undefined,
  };
}

export function saveTextConfirmations(tx: Tx, texts: Row<"confirmed_texts">[]) {
  for (const text of texts) {
    const table = tx.table("confirmed_texts");
    const before = table.get(text.id);
    if (before) table.replace(before, text);
    else table.add(text);
  }
}

export function originalOf(event: WebhookEvent) {
  const { repository, subject, objectId } = event;
  if (!subject) return repository.url;
  const path =
    event.provider === "gitlab"
      ? subject.kind === "pr"
        ? "-/merge_requests"
        : "-/issues"
      : subject.kind === "pr"
        ? "pull"
        : "issues";
  const anchor =
    event.kind === "review"
      ? "pullrequestreview-"
      : event.kind !== "comment"
        ? undefined
        : event.provider === "gitlab"
          ? "note_"
          : event.commentOn === "diff"
            ? "discussion_r"
            : "issuecomment-";
  return `${repository.url}/${path}/${subject.number}${anchor && objectId ? `#${anchor}${objectId}` : ""}`;
}

export async function reviewVersions(event: WebhookEvent, facts: RepositoryFacts) {
  const subject = event.subject;
  const versions = new Map<EventTextName, { scope: string; fingerprint: string }>();
  if (!subject) return versions;
  for (const text of facts.texts) {
    const editor = facts.lastEditors[text.name];
    const revision = facts.textRevisions[text.name];
    if (editor === undefined || revision === undefined) continue;
    const object = text.name === "comment" ? event.objectId : null;
    if (object === undefined) continue;
    const scope = await fingerprint(
      JSON.stringify([
        event.provider,
        new URL(event.repository.url).origin,
        event.repository.id,
        subject.kind,
        subject.number,
        text.name,
        object,
      ]),
    );
    versions.set(text.name, {
      scope,
      fingerprint: await fingerprint(JSON.stringify([text.value, text.authorId, editor, revision])),
    });
  }
  return versions;
}

export function isTextReview(row: Row<"start_requests">) {
  return (
    (row.outside !== undefined && !row.outside.overflow) ||
    row.textReview === true ||
    row.reason === "Text from an account shared with Runvo needs confirmation."
  );
}

export function openTextReview(tx: ReadTx, row: Row<"start_requests">, now: number) {
  if (
    !isTextReview(row) ||
    row.checkStopping ||
    (row.state !== "held" && !(row.state === "checking" && (row.textCheck || row.textConfirmed))) ||
    row.at + eventLifetime <= now
  )
    return undefined;
  const pipeline = tx.table("pipelines").get(row.pipeline);
  const project = pipeline && tx.table("projects").get(pipeline.project);
  return pipeline && pipeline.removedAt === undefined && project && project.removedAt === undefined
    ? pipeline
    : undefined;
}

export async function textSnapshot(
  facts: RepositoryFacts,
  versions: Awaited<ReturnType<typeof reviewVersions>>,
) {
  return fingerprint(
    JSON.stringify([
      facts.resolvedCommit,
      facts.branch,
      facts.texts.map(({ name, value, authorId }) => [
        name,
        value,
        authorId,
        facts.lastEditors[name],
        facts.textRevisions[name],
      ]),
      [...versions],
      facts.sourceRepositoryId,
      facts.subjectRevision,
      facts.commentRevision,
      [...facts.names].sort(([a], [b]) => a - b),
      [...facts.authors].sort((a, b) => a.id - b.id),
      facts.identity,
      facts.confidential,
      facts.subjectUrl,
      facts.sender,
    ]),
  );
}
