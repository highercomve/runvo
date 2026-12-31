import type { EventProvider, RunId, Time, WebhookEvent } from "@runvo/core";
import type { ReadTx, Tx } from "@runvo/ports";

const githubPull = /^(\/[^/]+\/[^/]+)(\/pull\/[1-9]\d*)$/;
const gitlabMerge = /^(\/(?:[^/]+\/)+[^/]+)(\/-\/merge_requests\/[1-9]\d*)$/;

export function changeAddress(tx: ReadTx, raw: string): string | undefined {
  const text = raw.trim();
  if (!/^https?:\/\//i.test(text) || /[\s\p{Cc}\p{Cf}\\]/u.test(text) || text.length > 1000) return;
  const url = URL.parse(text);
  if (!url || url.username || url.password || url.search || url.hash) return;
  const github = githubPull.test(url.pathname);
  const gitlab = gitlabMerge.test(url.pathname);
  if (!github && !gitlab) return;
  const provider = github ? "github" : "gitlab";
  if (
    url.origin !== `https://${provider}.com` &&
    url.origin !== `http://${provider}.com` &&
    !tx
      .table("connections")
      .find({ kind: provider, address: url.origin })
      .some((connection) => connection.removedAt === undefined)
  )
    return;
  return url.href;
}

function mergeKey(address: string): string | undefined {
  const url = URL.parse(address);
  if (!url) return;
  const github = githubPull.exec(url.pathname);
  const [, repo, request] = github ?? gitlabMerge.exec(url.pathname) ?? [];
  if (!repo || !request) return;
  const path = (github ? repo.toLowerCase() : repo).replace(/\.git$/, "");
  return `https://${url.host}${path}${request}`;
}

export function wasMerged(tx: ReadTx, address: string): boolean {
  const key = mergeKey(address);
  return !!(key && tx.table("idea_merges").get(key));
}

export function savePublishedChanges(tx: Tx, run: RunId, candidates: (string | undefined)[]) {
  const table = tx.table("idea_runs");
  const row = table.get(run);
  if (!row) return;
  const refs = [
    ...new Set([
      ...(row.published_refs ?? []),
      ...candidates.flatMap((text) => (text ? (changeAddress(tx, text) ?? []) : [])),
    ]),
  ];
  if (refs.length !== (row.published_refs?.length ?? 0))
    table.replace(row, { ...row, published_refs: refs });
}

export function noteMerge(
  tx: Tx,
  at: Time,
  kind: EventProvider,
  event: WebhookEvent | undefined,
  body: Record<string, unknown> | undefined,
) {
  if (event?.kind !== "pr" || event.action !== "closed" || !event.subject) return;
  const pull = body?.pull_request;
  const attributes = body?.object_attributes;
  const merged =
    kind === "github"
      ? pull && typeof pull === "object" && "merged" in pull && pull.merged === true
      : attributes &&
        typeof attributes === "object" &&
        "action" in attributes &&
        attributes.action === "merge";
  if (!merged) return;
  const repo = URL.parse(event.repository.url);
  if (!repo) return;
  const suffix = kind === "github" ? "pull" : "-/merge_requests";
  const expected = changeAddress(
    tx,
    `${repo.origin}${repo.pathname.replace(/\/$/, "")}/${suffix}/${event.subject.number}`,
  );
  const url = event.subject.url ? changeAddress(tx, event.subject.url) : expected;
  const key = expected && mergeKey(expected);
  if (!key || !url || mergeKey(url) !== key) return;
  const table = tx.table("idea_merges");
  if (table.get(key)) return;
  table.add({ id: key, at });
  tx.events.add({ at, about: {}, is: "changed", data: { what: "knowledge" } });
}
