import {
  type AuthorAnswer,
  type EventText,
  exactJson,
  isCommitSha,
  isValidGitRef,
  type LastEditors,
  providerId,
  type WebhookEvent,
} from "@runvo/core";

import { responseObject } from "@runvo/ports";
import type { RepositoryDelivery, RepositoryEvent, RepositoryFacts } from "../interfaces";
import { fingerprint, numericId, record } from "./provider";

function nodeOf(value: unknown) {
  const node = record(value).node_id;
  return typeof node === "string" && /^[\w+=/-]{1,256}$/.test(node) ? node : undefined;
}

function date(value: unknown) {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

export function githubEvent(
  headers: Record<string, unknown>,
  body: Record<string, unknown> | undefined,
  event: WebhookEvent | undefined,
  repository: unknown,
): RepositoryEvent {
  const name = record(body?.repository).full_name;
  return {
    deliveryId: headers["x-github-delivery"],
    repository: typeof name === "string" ? name.toLowerCase() : undefined,
    test:
      headers["x-github-event"] === "ping" &&
      typeof name === "string" &&
      name.toLowerCase() === repository,
    edit: event?.kind === "pr" && body?.action === "edited",
    details: {
      subjectNode: nodeOf(body?.pull_request ?? body?.issue),
      commentNode: nodeOf(body?.comment ?? body?.review),
      subjectVersion: date(record(body?.pull_request ?? body?.issue).updated_at),
      commentVersion: date(event?.updatedAt ?? event?.submittedAt),
    },
  };
}

export function githubApi(address: string) {
  return address === "https://github.com" ? "https://api.github.com" : `${address}/api/v3`;
}

/** What GitHub says about a repository. `failed` is its status when it gave no answer, and 0 when it could not be reached. */
export async function askGithubRepository(
  address: string,
  path: string,
  token?: string,
): Promise<{ repo: Record<string, unknown> } | { failed: number; response?: Response }> {
  try {
    const response = await fetch(`${githubApi(address)}/repos${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok
      ? { repo: await responseObject(response, exactJson) }
      : { failed: response.status, response };
  } catch {
    return { failed: 0 };
  }
}

export async function githubRepository(address: string, path: string, token?: string) {
  const answer = await askGithubRepository(address, path, token);
  if ("repo" in answer) return answer.repo;
  await answer.response?.body?.cancel();
  return answer.failed ? {} : undefined;
}

export async function githubRepositoryId(address: string, path: string, token?: string) {
  const repo = await githubRepository(address, path, token);
  return providerId(repo?.id) ? repo.id : undefined;
}

const loginFields = "login __typename ... on User { databaseId } ... on Bot { databaseId }";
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

function editorOf(
  node: Record<string, unknown>,
  item: EventText,
  version: number | undefined,
): { valid: boolean; actor?: unknown; edit?: number | null } {
  const inVersion = (at: unknown) => {
    const editedAt = date(at);
    return editedAt !== undefined && (version === undefined || editedAt <= version);
  };
  if (item.name === "title") {
    const nodes = record(node.timelineItems).nodes;
    if (!Array.isArray(nodes)) return { valid: false };
    if (!nodes.length) return { valid: true, edit: null };
    const rename = record(nodes[0]);
    return {
      valid: rename.currentTitle === item.value && inVersion(rename.createdAt) && !!rename.actor,
      actor: rename.actor,
      edit: date(rename.createdAt),
    };
  }
  if (node.lastEditedAt === null && node.editor === null) return { valid: true, edit: null };
  return {
    valid: inVersion(node.lastEditedAt) && !!node.editor,
    actor: node.editor,
    edit: date(node.lastEditedAt),
  };
}

export async function githubFacts(
  address: string,
  token: string,
  repository: string,
  delivery: RepositoryDelivery,
  unavailable: (response?: Response, words?: string) => Promise<void>,
  fresh = false,
): Promise<RepositoryFacts | undefined> {
  const prefix = githubApi(address);
  const graphql = address === "https://github.com" ? `${prefix}/graphql` : `${address}/api/graphql`;
  const repoPath = `${prefix}/repos/${repository}`;
  const signal = AbortSignal.timeout(10_000);
  async function ask(url: string, body?: object) {
    try {
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          ...(body && { "Content-Type": "application/json" }),
        },
        redirect: "error",
        signal,
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
      if (response.status >= 500) await unavailable();
      if (response.status === 403 || response.status === 429) await unavailable(response.clone());
      const { status, headers } = response;
      const answer = await responseObject(response, exactJson);
      // GraphQL tells about a limit in an answer that is otherwise fine.
      if (Array.isArray(answer.errors)) {
        const words = answer.errors
          .map((error) => `${record(error).type} ${record(error).message}`)
          .join(" ");
        await unavailable(new Response(null, { status, headers }), words);
      }
      return answer;
    } catch {
      await unavailable();
      return {};
    }
  }
  const { event, subjectNode, commentNode } = delivery;
  const pr = event.subject?.kind === "pr" ? event.subject.number : undefined;
  const [repo, pull, graph, login] = await Promise.all([
    ask(repoPath),
    pr ? ask(`${repoPath}/pulls/${pr}`) : {},
    subjectNode && event.texts.length
      ? ask(graphql, {
          query: contentQuery,
          variables: { subject: subjectNode, comment: commentNode ?? subjectNode },
        })
      : {},
    ask(`${prefix}/user`),
  ]);
  if (repo.id !== event.repository.id) return undefined;
  const head = record(record(pull).head);
  const base = record(record(pull).base);
  const source = record(head.repo).id;
  const sourceRepositoryId = providerId(source) ? source : undefined;
  const branch = typeof head.ref === "string" && isValidGitRef(head.ref) ? head.ref : undefined;
  const resolvedCommit =
    typeof head.sha === "string" && isCommitSha(head.sha) ? head.sha : undefined;
  const graphAnswer = record(graph);
  const nodes = graphAnswer.errors ? {} : record(graphAnswer.data);
  if (
    fresh &&
    event.texts.length > 0 &&
    (!nodes.subject || (event.kind === "review" && (!commentNode || !nodes.comment)))
  )
    return undefined;
  const lastEditors: LastEditors = {};
  const textRevisions: RepositoryFacts["textRevisions"] = {};
  const accounts = new Map<number, string>([[event.sender.id, event.sender.login]]);
  const texts: EventText[] = [];
  const bots = new Set(event.sender.bot ? [event.sender.id] : []);
  const expected: (Pick<EventText, "name"> & Partial<EventText>)[] = [...event.texts];
  if (event.subject && !expected.some((text) => text.name === "body"))
    expected.push({
      name: "body",
      authorId: event.texts.find((text) => text.name === "title")?.authorId,
    });
  if (event.kind === "review" && commentNode && !expected.some((text) => text.name === "comment"))
    expected.push({ name: "comment" });
  for (const saved of expected) {
    const node = record(saved.name === "comment" ? nodes.comment : nodes.subject);
    const value = saved.name === "title" ? node.title : node.body;
    const author = record(node.author);
    // Hooks send no text for an empty description or review; GraphQL answers "".
    if (!value && saved.value === undefined && !(value === "" && node.lastEditedAt)) continue;
    if (
      typeof value !== "string" ||
      !numericId(author.databaseId) ||
      (saved.authorId !== undefined && author.databaseId !== saved.authorId) ||
      typeof author.login !== "string" ||
      (!fresh && saved.value !== undefined && (await fingerprint(value)) !== saved.value)
    ) {
      if (fresh) return undefined;
      continue;
    }
    const item: EventText = {
      ...(fresh ? {} : saved),
      name: saved.name,
      authorId: author.databaseId,
      value,
    };
    texts.push(item);
    accounts.set(item.authorId, author.login);
    if (author.__typename === "Bot") bots.add(item.authorId);
    const editor = editorOf(
      node,
      item,
      fresh
        ? undefined
        : ((saved.name === "comment" ? delivery.commentVersion : delivery.subjectVersion) ??
            -Infinity),
    );
    if (!editor.valid || (saved.edited && editor.edit === null)) continue;
    textRevisions[item.name] = editor.edit;
    const actor = record(editor.actor);
    if (!editor.actor) lastEditors[item.name] = null;
    else if (typeof actor.databaseId === "number" && typeof actor.login === "string") {
      lastEditors[item.name] = actor.databaseId;
      accounts.set(actor.databaseId, actor.login);
      if (actor.__typename === "Bot") bots.add(actor.databaseId);
    }
  }
  const authors = await Promise.all(
    [...accounts].map(async ([id, name]): Promise<AuthorAnswer> => {
      if (bots.has(id)) return { id, permission: "bot" };
      if (!/^[\w-]{1,100}$/.test(name)) return { id, permission: "unknown" };
      const answer = await ask(`${repoPath}/collaborators/${encodeURIComponent(name)}/permission`);
      const user = record(answer.user);
      if (user.id !== id) return { id, permission: "unknown" };
      if (user.type !== "User") return { id, permission: "bot" };
      const permission = answer.permission;
      return {
        id,
        permission:
          typeof permission === "string" && ["admin", "maintain", "write"].includes(permission)
            ? "write"
            : "read",
      };
    }),
  );
  return {
    sourceRepositoryId,
    baseBranch: typeof base.ref === "string" ? base.ref : undefined,
    branch,
    resolvedCommit,
    authors,
    lastEditors,
    textRevisions,
    names: accounts,
    texts,
    identity: numericId(login.id) ? login.id : undefined,
  };
}
