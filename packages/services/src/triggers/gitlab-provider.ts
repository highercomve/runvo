import {
  type AuthorAnswer,
  type EventText,
  isCommitSha,
  isValidGitRef,
  type LastEditors,
  type ProviderId,
  providerId,
  type WebhookEvent,
} from "@runvo/core";
import type { GitLabApi, GitLabCodeHost } from "@runvo/ports";
import type { RepositoryDelivery, RepositoryEvent, RepositoryFacts } from "../interfaces";
import { fingerprint, numericId, record } from "./provider";

function date(value: unknown) {
  if (typeof value !== "string") return undefined;
  const time = /^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/.exec(value.replace(/ UTC$/, "Z"));
  if (!time) return undefined;
  const seconds = Date.parse(`${time[1]?.trim()}${time[3]}`);
  return Number.isFinite(seconds) ? seconds + Number(`0.${time[2] ?? "0"}`) * 1000 : undefined;
}

/** REST gives milliseconds, GraphQL and webhooks whole seconds. */
const second = (at: number | undefined) => (at === undefined ? undefined : Math.floor(at / 1000));

export function gitlabEvent(
  headers: Record<string, unknown>,
  body: Record<string, unknown> | undefined,
  event: WebhookEvent | undefined,
): RepositoryEvent {
  const hook = headers["x-gitlab-event"];
  const primary = headers["webhook-id"];
  const fallback = headers["idempotency-key"];
  const attributes = record(body?.object_attributes);
  const project = record(body?.project);
  return {
    deliveryId:
      typeof hook === "string" &&
      (primary === undefined || fallback === undefined || primary === fallback)
        ? (primary ?? fallback)
        : undefined,
    repository:
      project.path_with_namespace ??
      URL.parse(typeof project.web_url === "string" ? project.web_url : "")?.pathname.slice(1),
    edit:
      event?.kind === "pr" &&
      event.action === "updated" &&
      (!attributes.oldrev || attributes.oldrev === event.commit),
    details: {
      subjectVersion: date(
        event?.kind === "comment"
          ? record(body?.merge_request ?? body?.issue).updated_at
          : attributes.updated_at,
      ),
      commentVersion: date(attributes.updated_at),
      confidential:
        (typeof hook === "string" && hook.startsWith("Confidential ")) ||
        attributes.confidential === true ||
        attributes.internal === true,
    },
  };
}

export async function gitlabRepositoryId(
  host: GitLabCodeHost | undefined,
  address: string,
  path: string,
  token?: string,
) {
  const answer = await host
    ?.connect(address, token)
    .get(`/api/v4/projects/${encodeURIComponent(path.replace(/^\//, ""))}`);
  const id = answer?.data.id;
  return providerId(id) ? id : undefined;
}

function gitlabUserId(value: unknown) {
  const id = record(value).id;
  const match = typeof id === "string" && /^gid:\/\/gitlab\/User\/([1-9]\d*)$/.exec(id);
  const number = Number(match && match[1]);
  return numericId(number) ? number : undefined;
}

async function editorsOf(
  api: GitLabApi,
  repository: string,
  delivery: RepositoryDelivery,
  parent: Record<string, unknown>,
  revisions: RepositoryFacts["textRevisions"],
  fresh: boolean,
): Promise<LastEditors> {
  const { event, subjectVersion } = delivery;
  const subject = event.subject;
  const version = date(parent.updated_at);
  if (
    !subject ||
    !event.texts.length ||
    !numericId(parent.id) ||
    version === undefined ||
    parent.imported === true
  )
    return {};
  const field = subject.kind === "pr" ? "mergeRequest" : "issue";
  const subjectId = `gid://gitlab/${subject.kind === "pr" ? "MergeRequest" : "Issue"}/${parent.id}`;
  // Compare every page of activity to the same API text and revision.
  const query = `query($path: ID!, $iid: String!, $after: String) {
    project(fullPath: $path) {
      subject: ${field}(iid: $iid) {
        id title description updatedAt
        notes(first: 50, after: $after, filter: ONLY_ACTIVITY) {
          pageInfo { hasNextPage endCursor }
          nodes { system createdAt systemNoteMetadata { action } author { id } }
        }
      }
    }
  }`;
  const editors: LastEditors = {};
  const latest = new Map<"title" | "body", { at: number; id?: number }>();
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const answer = await api.graphql(query, {
      path: repository,
      iid: String(subject.number),
      after,
    });
    if (answer.errors) return {};
    const snapshot = record(record(record(answer.data).project).subject);
    if (
      snapshot.id !== subjectId ||
      snapshot.title !== parent.title ||
      snapshot.description !== parent.description ||
      second(date(snapshot.updatedAt)) !== second(version)
    )
      return {};
    const notes = record(snapshot.notes);
    if (!Array.isArray(notes.nodes)) return {};
    for (const item of notes.nodes) {
      const note = record(item);
      const action = record(note.systemNoteMetadata).action;
      if (note.system !== true || (action !== "title" && action !== "description")) continue;
      const name = action === "title" ? "title" : "body";
      const at = date(note.createdAt);
      if (at === undefined) return {};
      const id = gitlabUserId(note.author);
      const prior = latest.get(name);
      if (!prior || prior.at < at) latest.set(name, { at, id });
      else if (prior.at === at && prior.id !== id) latest.set(name, { at });
    }
    const info = record(notes.pageInfo);
    if (info.hasNextPage === false) {
      for (const name of ["title", "body"] as const) {
        const edit = latest.get(name);
        if (!edit) {
          editors[name] = null;
          revisions[name] = null;
        } else if (
          edit.id !== undefined &&
          edit.at <= (fresh ? version : Math.min(version, subjectVersion ?? -Infinity))
        ) {
          editors[name] = edit.id;
          revisions[name] = edit.at;
        }
      }
      return editors;
    }
    if (info.hasNextPage !== true || typeof info.endCursor !== "string" || info.endCursor === after)
      return {};
    after = info.endCursor;
  }
  return {};
}

async function noteOf(
  api: GitLabApi,
  delivery: RepositoryDelivery,
  project: ProviderId,
  parent: Record<string, unknown>,
) {
  const { event } = delivery;
  if (event.kind !== "comment" || !event.objectId || !numericId(parent.id)) return {};
  const query = `query($note: NoteID!) {
    note(id: $note) {
      id noteableId noteableType project { id } body author { id }
      system internal imported updatedAt lastEditedAt lastEditedBy { id }
    }
  }`;
  const answer = await api.graphql(query, { note: `gid://gitlab/Note/${event.objectId}` });
  const note = record(record(answer.data).note);
  const id =
    typeof note.id === "string" &&
    /^gid:\/\/gitlab\/(?:Note|DiffNote|DiscussionNote)\/([1-9]\d*)$/.exec(note.id);
  const type = event.subject?.kind === "pr" ? "MergeRequest" : "Issue";
  if (
    answer.errors ||
    !id ||
    id[1] !== String(event.objectId) ||
    note.noteableId !== parent.id ||
    note.noteableType !== type ||
    record(note.project).id !== `gid://gitlab/Project/${project}` ||
    note.system !== false ||
    note.imported === true
  )
    return {};
  return note;
}

function noteEditor(note: Record<string, unknown>, delivery: RepositoryDelivery, fresh: boolean) {
  const updated = date(note.updatedAt);
  const edited = date(note.lastEditedAt);
  const version = delivery.commentVersion;
  if (updated === undefined || (!fresh && second(updated) !== second(version))) return undefined;
  // GitLab falls back to updatedAt when there is no editor.
  if (note.lastEditedBy === null)
    return note.lastEditedAt === null || edited === updated ? null : undefined;
  if (edited !== undefined && edited <= updated) return gitlabUserId(note.lastEditedBy);
  return undefined;
}

async function sameText(
  text: string,
  expected: string,
  address: string,
  project: ProviderId,
  repository: string,
) {
  if ((await fingerprint(text)) === expected) return true;
  const image = /(!\[[^[\]\n]*\]\()(\/uploads\/[\da-f]{32}\/[^\s)]+)(?=\))/gi;
  for (const base of [`${address}/-/project/${project}`, `${address}/${repository}`]) {
    const rewritten = text.replace(image, (_, start: string, path: string) => start + base + path);
    if (rewritten !== text && (await fingerprint(rewritten)) === expected) return true;
  }
  return false;
}

function sameSite(value: unknown, address: string) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.origin === address && !url.username && !url.password && !url.search && !url.hash
    ? url.href
    : undefined;
}

export async function gitlabFacts(
  host: GitLabCodeHost,
  address: string,
  token: string,
  repository: string,
  delivery: RepositoryDelivery,
  unavailable: () => void,
  fresh = false,
): Promise<RepositoryFacts | undefined> {
  const { event } = delivery;
  const api = host.connect(address, token, unavailable);
  const ask = async (path: string) => (await api.get(path)).data;
  const [project, login] = await Promise.all([
    ask(`/api/v4/projects/${encodeURIComponent(repository)}`),
    ask("/api/v4/user"),
  ]);
  if (!providerId(project.id) || project.id !== event.repository.id) return undefined;
  const projectPath = `/api/v4/projects/${project.id}`;
  const pr = event.subject?.kind === "pr";
  const subjectPath =
    event.subject && `${projectPath}/${pr ? "merge_requests" : "issues"}/${event.subject.number}`;
  const parent = subjectPath ? await ask(subjectPath) : {};
  const parentVerified =
    event.subject &&
    parent.iid === event.subject.number &&
    (pr ? parent.target_project_id : parent.project_id) === project.id;
  const sourceRepositoryId =
    parentVerified && providerId(parent.source_project_id) ? parent.source_project_id : undefined;
  const facts: RepositoryFacts = {
    sourceRepositoryId,
    branch:
      parentVerified &&
      typeof parent.source_branch === "string" &&
      isValidGitRef(parent.source_branch)
        ? parent.source_branch
        : undefined,
    resolvedCommit:
      parentVerified &&
      typeof parent.sha === "string" &&
      isCommitSha(parent.sha) &&
      !/^0+$/.test(parent.sha)
        ? parent.sha
        : undefined,
    identity: numericId(login.id) ? login.id : undefined,
    subjectUrl: parentVerified ? sameSite(parent.web_url, address) : undefined,
    confidential:
      delivery.confidential || (event.subject?.kind === "issue" && parent.confidential !== false),
    authors: [],
    lastEditors: {},
    texts: [],
    textRevisions: {},
    names: new Map(),
  };
  if (
    event.subject &&
    (!parentVerified ||
      (!fresh && parent.description !== null && !event.texts.some((text) => text.name === "body")))
  )
    return facts;
  const [lastEditors, note] = parentVerified
    ? await Promise.all([
        editorsOf(api, repository, delivery, parent, facts.textRevisions, fresh),
        noteOf(api, delivery, project.id, parent),
      ])
    : [{}, {}];
  if (event.kind === "comment" && note.internal !== false) facts.confidential = true;
  if (fresh) facts.subjectRevision = date(parent.updated_at);
  if (subjectPath && event.kind === "comment" && event.objectId && typeof note.body === "string") {
    // REST supplies the milliseconds that GraphQL omits.
    const rest = await ask(`${subjectPath}/notes/${event.objectId}`);
    const revision = date(rest.updated_at);
    if (
      rest.id !== event.objectId ||
      rest.body !== note.body ||
      record(rest.author).id !== gitlabUserId(note.author) ||
      revision === undefined ||
      second(revision) !== second(date(note.updatedAt))
    )
      return fresh ? undefined : facts;
    facts.commentRevision = revision;
  }
  const ids = new Set([event.sender.id]);
  const texts: EventText[] = [];
  const expected =
    (fresh || typeof lastEditors.body === "number") &&
    event.subject &&
    !event.texts.some((text) => text.name === "body")
      ? [
          ...event.texts,
          {
            name: "body" as const,
            authorId: event.texts.find((text) => text.name === "title")?.authorId ?? 0,
            value: undefined,
            edited: undefined,
          },
        ]
      : event.texts;
  for (const saved of expected) {
    const comment = saved.name === "comment";
    const item = comment ? note : parent;
    if (!parentVerified) continue;
    const text = comment
      ? item.body
      : saved.name === "title"
        ? item.title
        : item.description === null && typeof lastEditors.body === "number"
          ? ""
          : item.description;
    const author = comment ? gitlabUserId(item.author) : record(item.author).id;
    if (fresh && saved.name === "body" && text === null) continue;
    if (
      author !== saved.authorId ||
      typeof text !== "string" ||
      (!fresh &&
        saved.value !== undefined &&
        !(await sameText(text, saved.value, address, project.id, repository)))
    ) {
      if (fresh) return undefined;
      continue;
    }
    texts.push({ name: saved.name, value: text, authorId: saved.authorId });
    ids.add(saved.authorId);
    const editor = comment ? noteEditor(note, delivery, fresh) : lastEditors[saved.name];
    if (editor !== undefined && !(saved.edited && editor === null))
      facts.lastEditors[saved.name] = editor;
    if (comment && editor !== undefined) facts.textRevisions.comment = facts.commentRevision;
    if (typeof editor === "number") ids.add(editor);
  }
  facts.texts = texts;
  facts.authors = await Promise.all(
    [...ids].map(async (id): Promise<AuthorAnswer> => {
      const [membership, user] = await Promise.all([
        api.get(`${projectPath}/members/all/${id}`),
        ask(`/api/v4/users/${id}`),
      ]);
      if (user.id !== id || typeof user.bot !== "boolean" || typeof user.username !== "string")
        return { id, permission: "unknown" };
      facts.names.set(id, user.username);
      if (id === event.sender.id) facts.sender = { id, login: user.username, bot: user.bot };
      if (user.bot) return { id, permission: "bot" };
      if (membership.status === 404) return { id, permission: "read" };
      const member = membership.data;
      if (
        member.id !== id ||
        typeof member.access_level !== "number" ||
        typeof member.state !== "string"
      )
        return { id, permission: "unknown" };
      return {
        id,
        permission: member.state === "active" && member.access_level >= 30 ? "write" : "read",
      };
    }),
  );
  return facts;
}
