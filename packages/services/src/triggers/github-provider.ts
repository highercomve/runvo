import { type AuthorAnswer, type EventText, isCommitSha, isValidGitRef, type LastEditors, type WebhookEvent } from "@runvo/core";

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

export async function fingerprint(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type GitHubDelivery = {
  event: WebhookEvent;
  headKey?: string;
  objectKey?: string;
  subjectNode?: string;
  commentNode?: string;
  subjectVersion?: number;
  commentVersion?: number;
};

function nodeOf(value: unknown) {
  const node = record(value).node_id;
  return typeof node === "string" && /^[\w+=/-]{1,256}$/.test(node) ? node : undefined;
}

function date(value: unknown) {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

export async function minimize(event: WebhookEvent, body: Record<string, unknown>): Promise<GitHubDelivery> {
  return {
    event: { ...event, deliveryId: await fingerprint(event.deliveryId), texts: await Promise.all(event.texts.map(async (item) => ({ ...item, value: await fingerprint(item.value) }))) },
    subjectNode: nodeOf(body.pull_request ?? body.issue),
    commentNode: nodeOf(body.comment ?? body.review),
    subjectVersion: date(record(body.pull_request ?? body.issue).updated_at),
    commentVersion: date(event.updatedAt ?? event.submittedAt),
  };
}

function numericId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function githubApi(address: string) {
  return address === "https://github.com" ? "https://api.github.com" : `${address}/api/v3`;
}

export async function githubRepositoryId(address: string, path: string, token?: string) {
  try {
    const response = await fetch(`${githubApi(address)}/repos${path}`, {
      headers: { Accept: "application/vnd.github+json", ...(token && { Authorization: `Bearer ${token}` }) },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const repo = await responseObject(response);
    return numericId(repo.id) ? repo.id : undefined;
  } catch {
    return undefined;
  }
}

async function responseObject(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return {};
  }
  const reader = response.body.getReader();
  let bytes = 0;
  let body = "";
  const decode = new TextDecoder("utf-8", { fatal: true });
  for (;;) {
    const piece = await reader.read();
    if (piece.done) return record(JSON.parse(body + decode.decode()));
    bytes += piece.value.length;
    if (bytes > 2 * 1024 * 1024) {
      await reader.cancel();
      return {};
    }
    body += decode.decode(piece.value, { stream: true });
  }
}

const loginFields = "login __typename ... on User { databaseId }";
const edits = `body lastEditedAt editor { ${loginFields} } author { ${loginFields} }`;
const parent = `${edits} title timelineItems(last: 1, itemTypes: [RENAMED_TITLE_EVENT]) {
  nodes { ... on RenamedTitleEvent { currentTitle createdAt actor { ${loginFields} } } }
}`;
const contentQuery = `query($subject: ID!, $comment: ID!) {
  subject: node(id: $subject) { ... on Issue { ${parent} } ... on PullRequest { ${parent} } }
  comment: node(id: $comment) {
    ... on IssueComment { ${edits} }
    ... on PullRequestReviewComment { ${edits} }
    ... on PullRequestReview { ${edits} }
  }
}`;

function editorOf(node: Record<string, unknown>, item: EventText, version: number | undefined): { valid: boolean; actor?: unknown } {
  const inVersion = (at: unknown) => {
    const editedAt = date(at);
    return editedAt !== undefined && version !== undefined && editedAt <= version;
  };
  if (item.name === "title") {
    const nodes = record(node.timelineItems).nodes;
    if (!Array.isArray(nodes)) return { valid: false };
    if (!nodes.length) return { valid: true };
    const rename = record(nodes[0]);
    return { valid: rename.currentTitle === item.value && inVersion(rename.createdAt) && !!rename.actor, actor: rename.actor };
  }
  if (node.lastEditedAt === null && node.editor === null) return { valid: true };
  return { valid: inVersion(node.lastEditedAt) && !!node.editor, actor: node.editor };
}

export async function githubFacts(address: string, token: string, repository: string, delivery: GitHubDelivery, unavailable: () => void) {
  const prefix = githubApi(address);
  const graphql = address === "https://github.com" ? `${prefix}/graphql` : `${address}/api/graphql`;
  const repoPath = `${prefix}/repos/${repository}`;
  const signal = AbortSignal.timeout(10_000);
  async function ask(url: string, body?: object) {
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", ...(body && { "Content-Type": "application/json" }) },
        redirect: "error",
        signal,
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
      if (response.status >= 500 || response.status === 429) unavailable();
      return await responseObject(response);
    } catch {
      unavailable();
      return {};
    }
  }
  const { event, subjectNode, commentNode } = delivery;
  const pr = event.subject?.kind === "pr" ? event.subject.number : undefined;
  const [repo, pull, graph, login] = await Promise.all([
    ask(repoPath),
    pr ? ask(`${repoPath}/pulls/${pr}`) : {},
    subjectNode && event.texts.length ? ask(graphql, { query: contentQuery, variables: { subject: subjectNode, comment: commentNode ?? subjectNode } }) : {},
    ask(`${prefix}/user`),
  ]);
  if (repo.id !== event.repository.id) return undefined;
  const head = record(record(pull).head);
  const source = record(head.repo).id;
  const sourceRepositoryId = typeof source === "number" ? source : undefined;
  const branch = typeof head.ref === "string" && isValidGitRef(head.ref) ? head.ref : undefined;
  const resolvedCommit = typeof head.sha === "string" && isCommitSha(head.sha) ? head.sha : undefined;
  const graphAnswer = record(graph);
  const nodes = graphAnswer.errors ? {} : record(graphAnswer.data);
  const lastEditors: LastEditors = {};
  const accounts = new Map<number, string>([[event.sender.id, event.sender.login]]);
  const texts: EventText[] = [];
  for (const saved of event.texts) {
    const node = record(saved.name === "comment" ? nodes.comment : nodes.subject);
    const value = saved.name === "title" ? node.title : node.body;
    const author = record(node.author);
    if (typeof value !== "string" || author.databaseId !== saved.authorId || typeof author.login !== "string" || (await fingerprint(value)) !== saved.value) continue;
    const item = { ...saved, value };
    texts.push(item);
    accounts.set(saved.authorId, author.login);
    const editor = editorOf(node, item, saved.name === "comment" ? delivery.commentVersion : delivery.subjectVersion);
    if (!editor.valid) continue;
    const actor = record(editor.actor);
    if (!editor.actor) lastEditors[item.name] = null;
    else if (typeof actor.databaseId === "number" && typeof actor.login === "string") {
      lastEditors[item.name] = actor.databaseId;
      accounts.set(actor.databaseId, actor.login);
    }
  }
  const authors = await Promise.all(
    [...accounts].map(async ([id, name]): Promise<AuthorAnswer> => {
      if (!/^[\w-]{1,100}$/.test(name)) return { id, permission: "unknown" };
      const answer = await ask(`${repoPath}/collaborators/${encodeURIComponent(name)}/permission`);
      const user = record(answer.user);
      if (user.id !== id) return { id, permission: "unknown" };
      if (user.type !== "User") return { id, permission: "bot" };
      const permission = answer.permission;
      return { id, permission: typeof permission === "string" && ["admin", "maintain", "write"].includes(permission) ? "write" : "read" };
    }),
  );
  return {
    sourceRepositoryId,
    branch,
    resolvedCommit,
    authors,
    lastEditors,
    texts,
    identity: numericId(login.id) ? login.id : undefined,
  };
}
