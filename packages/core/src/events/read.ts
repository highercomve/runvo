import { z } from "zod";
import { isCommitSha, isValidGitRef } from "../trust";
import { ok, refuse } from "../types/base";
import type {
  EventProvider,
  EventText,
  EventTextName,
  ProviderId,
  ReadEvent,
  WebhookEvent,
} from "../types/events";

import { providerId } from "./ids";

const exactId = z.custom<ProviderId>(providerId);
const id = z.number().int().positive();
const token = z.string().regex(/^[^\s\p{C},]+$/u);
const address = /^https?:\/\/(\[[\da-f:.]+\]|[a-z\d.-]+)(?::(\d+))?\/[^\s\p{C}\\]+$/iu;
const hostname = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)*[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.?$/i;
const ipv4 = z.ipv4();
const ipv6 = z.ipv6();

const url = z.string().refine((value) => {
  const [, host, port] = address.exec(value) ?? [];
  if (!host || (port !== undefined && Number(port) > 65535)) return false;
  if (host.startsWith("[")) return ipv6.safeParse(host.slice(1, -1)).success;
  if (/(?:^|\.)(?:\d+|0x[\da-f]*)\.?$/i.test(host))
    return ipv4.safeParse(host.replace(/\.$/, "")).success;
  return host.length <= 253 && hostname.test(host);
});

const sha = z.string().refine(isCommitSha);
const branch = z.string().refine(isValidGitRef);
const text = z.string().nullable();

const edited = z.object({
  last_edited_at: z.string().nullable().optional(),
  last_edited_by_id: id.nullable().optional(),
});

const times = z.object({ updated_at: z.string().nullish() });
const ghUser = z.object({ id, login: token, type: token.optional() });
const glUser = z.object({ id, username: token });
const ghLabels = z.array(z.object({ name: z.string().min(1) }));
const glLabels = z.array(z.object({ id, title: z.string().min(1) }));

const ghSubject = times.extend({
  id: exactId,
  number: id,
  html_url: url,
  title: z.string(),
  body: text,
  user: ghUser,
  labels: ghLabels.optional(),
});

const ghPR = ghSubject.extend({
  head: z.object({ ref: branch, sha, repo: z.object({ id: exactId }).nullable() }),
});

const glSubject = times.extend({
  ...edited.shape,
  id: exactId,
  iid: id,
  url: url.optional(),
  title: z.string(),
  description: text,
  author_id: id,
  labels: glLabels.optional(),
});

const glPR = glSubject.extend({
  source_branch: branch,
  source_project_id: exactId.nullable(),
  last_commit: z.object({ id: sha }).nullish(),
});

type Details = Omit<
  WebhookEvent,
  "provider" | "deliveryId" | "repository" | "sender" | "labels" | "texts" | "ownTexts"
> &
  Partial<Pick<WebhookEvent, "labels" | "texts" | "ownTexts">>;

const ignored = (because: string) => ({ is: "ignored" as const, because });

function header(headers: Record<string, unknown>, name: string): string | undefined {
  const found = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (!found.length) return undefined;
  if (found.length !== 1) throw new Error("Duplicate webhook header.");
  return z.string().min(1).parse(found[0]?.[1]);
}

export function timestamp(raw: string | null | undefined) {
  const iso = raw
    ?.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T")
    .replace(/ (Z|[+-]\d{2}:\d{2})$/, "$1")
    .replace(/ UTC$/, "Z");
  if (!iso) return undefined;
  const parsed = z.iso.datetime({ offset: true }).safeParse(iso);
  if (!parsed.success || !Number.isFinite(Date.parse(iso))) return undefined;
  const second = new Date(Date.parse(iso)).toISOString().replace(/\.\d{3}Z$/, "");
  const fraction = /\.(\d+)/.exec(iso)?.[1]?.replace(/0+$/, "");
  return second + (fraction ? `.${fraction}Z` : "Z");
}

function ghSender(user: z.infer<typeof ghUser>) {
  return { id: user.id, login: user.login, bot: user.type === "Bot" };
}

function eventText(
  name: EventTextName,
  value: string | null,
  authorId: number,
  lastEditorId?: number | null,
  bot?: boolean,
  edited?: true,
): EventText[] {
  return value === null ? [] : [{ name, value, authorId, lastEditorId, bot, edited }];
}

function ghParent(item: z.infer<typeof ghSubject>, kind: "pr" | "issue", created = false): Details {
  const { id, bot } = ghSender(item.user);
  const editor = created ? null : undefined;
  return {
    kind,
    action: "opened",
    objectId: item.id,
    updatedAt: timestamp(item.updated_at),
    subject: { kind, number: item.number, url: item.html_url },
    labels: item.labels?.map((label) => label.name),
    texts: [
      ...eventText("title", item.title, id, editor, bot),
      ...eventText("body", item.body, id, editor, bot),
    ],
  };
}

function ghPull(pr: z.infer<typeof ghPR>, created = false, includeCommit = true): Details {
  return {
    ...ghParent(pr, "pr", created),
    branch: pr.head.ref,
    commit: includeCommit ? pr.head.sha : undefined,
    sourceRepositoryId: pr.head.repo?.id,
  };
}

function editedTexts(texts: readonly EventText[] | undefined, names: readonly EventTextName[]) {
  return texts?.map(
    (item): EventText =>
      names.includes(item.name)
        ? { ...item, edited: true, lastEditorId: item.lastEditorId ?? undefined }
        : item,
  );
}

function glEditor(item: z.infer<typeof edited>, created: boolean) {
  if (typeof item.last_edited_by_id === "number") return item.last_edited_by_id;
  if (typeof item.last_edited_at === "string") return undefined;
  return created || (item.last_edited_at === null && item.last_edited_by_id === null)
    ? null
    : undefined;
}

function glEdited(item: z.infer<typeof edited>) {
  return typeof item.last_edited_at === "string" || typeof item.last_edited_by_id === "number"
    ? true
    : undefined;
}

function glParent(
  item: z.infer<typeof glSubject>,
  kind: "pr" | "issue",
  created = false,
  changed: readonly EventTextName[] = [],
): Details {
  const editor = glEditor(item, created);
  const forField = (name: EventTextName) =>
    changed.includes(name) ? (editor ?? undefined) : editor === null ? null : undefined;
  return {
    kind,
    action: "opened",
    objectId: item.id,
    updatedAt: timestamp(item.updated_at),
    subject: { kind, number: item.iid, url: item.url },
    labels: item.labels?.map((label) => label.title),
    texts: [
      ...eventText(
        "title",
        item.title,
        item.author_id,
        forField("title"),
        undefined,
        changed.includes("title") ? true : undefined,
      ),
      ...eventText(
        "body",
        item.description,
        item.author_id,
        forField("body"),
        undefined,
        changed.includes("body") ? true : undefined,
      ),
    ],
  };
}

function glPull(
  pr: z.infer<typeof glPR>,
  created = false,
  includeCommit = true,
  changed?: readonly EventTextName[],
): Details {
  return {
    ...glParent(pr, "pr", created, changed),
    branch: pr.source_branch,
    commit: includeCommit ? pr.last_commit?.id : undefined,
    sourceRepositoryId: pr.source_project_id ?? undefined,
  };
}

function push(ref: string, commit: string, deleted = false): Details | ReturnType<typeof ignored> {
  if (!ref.startsWith("refs/heads/")) return ignored("This push is outside a branch.");
  if (deleted || /^0+$/.test(commit)) return ignored("This push deleted a branch.");
  return {
    kind: "push",
    action: "pushed",
    branch: branch.parse(ref.slice("refs/heads/".length)),
    commit,
  };
}

function github(hook: string, body: unknown): Details | ReturnType<typeof ignored> {
  if (hook === "push") {
    const payload = z
      .object({ ref: branch, after: sha, deleted: z.boolean().optional() })
      .parse(body);
    return push(payload.ref, payload.after, payload.deleted);
  }
  if (
    ![
      "pull_request",
      "issues",
      "issue_comment",
      "pull_request_review_comment",
      "pull_request_review",
    ].includes(hook)
  ) {
    return ignored("This GitHub event isn't supported.");
  }
  const { action } = z.object({ action: token }).parse(body);
  if (hook === "pull_request" || hook === "issues") {
    const pr = hook === "pull_request";
    let normalized: WebhookEvent["action"] | undefined;
    if (action === "opened" || (pr && (action === "closed" || action === "reopened")))
      normalized = action;
    else if (action === "labeled") normalized = "added";
    else if (action === "edited" || (pr && action === "synchronize"))
      normalized = pr ? "updated" : "edited";
    if (!normalized) return ignored("This GitHub action isn't supported.");
    const payload = z
      .object({
        changes: z
          .object({
            title: z.object({ from: z.string() }).optional(),
            body: z.object({ from: text }).optional(),
          })
          .optional(),
        label: z.object({ name: z.string().min(1) }).optional(),
      })
      .parse(body);
    const details = pr
      ? ghPull(z.object({ pull_request: ghPR }).parse(body).pull_request, action === "opened")
      : ghParent(z.object({ issue: ghSubject }).parse(body).issue, "issue", action === "opened");
    const ownTexts: EventTextName[] = [];
    if (action === "opened" || (action === "edited" && (!payload.changes || payload.changes.title)))
      ownTexts.push("title");
    if (action === "opened" || (action === "edited" && (!payload.changes || payload.changes.body)))
      ownTexts.push("body");
    if (normalized === "added")
      details.labels = [z.object({ name: z.string().min(1) }).parse(payload.label).name];
    return {
      ...details,
      kind: normalized === "added" ? "label" : details.kind,
      action: normalized,
      ownTexts,
      texts: editedTexts(details.texts, action === "edited" ? ownTexts : []),
    };
  }
  if (hook === "issue_comment" || hook === "pull_request_review_comment") {
    if (action !== "created" && action !== "edited")
      return ignored("This GitHub comment action isn't supported.");
    const { comment } = z
      .object({ comment: times.extend({ id: exactId, body: z.string(), user: ghUser }) })
      .parse(body);
    const details =
      hook === "issue_comment"
        ? ghIssueComment(body)
        : ghPull(z.object({ pull_request: ghPR }).parse(body).pull_request, false, false);
    return {
      ...details,
      kind: "comment",
      commentOn: hook === "pull_request_review_comment" ? "diff" : undefined,
      action,
      objectId: comment.id,
      updatedAt: timestamp(comment.updated_at),
      texts: [
        ...(details.texts ?? []),
        ...eventText(
          "comment",
          comment.body,
          comment.user.id,
          action === "created" ? null : undefined,
          ghSender(comment.user).bot,
          action === "edited" ? true : undefined,
        ),
      ],
      ownTexts: ["comment"],
    };
  }
  if (action !== "submitted" && action !== "edited" && action !== "dismissed")
    return ignored("This GitHub review action isn't supported.");
  const { pull_request: pr, review } = z
    .object({
      pull_request: ghPR,
      review: times.extend({
        id: exactId,
        body: text,
        user: ghUser,
        commit_id: sha.nullish(),
        submitted_at: z.string().nullish(),
      }),
    })
    .parse(body);
  const details = ghPull(pr);
  return {
    ...details,
    kind: "review",
    action,
    commit: review.commit_id ?? details.commit,
    objectId: review.id,
    submittedAt: timestamp(review.submitted_at),
    updatedAt: timestamp(review.updated_at),
    texts: [
      ...(details.texts ?? []),
      ...eventText(
        "comment",
        review.body,
        review.user.id,
        action === "submitted" ? null : undefined,
        ghSender(review.user).bot,
        action === "edited" ? true : undefined,
      ),
    ],
    ownTexts: ["comment"],
  };
}

function ghIssueComment(body: unknown) {
  const { issue } = z
    .object({ issue: ghSubject.extend({ pull_request: z.object({ html_url: url }).optional() }) })
    .parse(body);
  const details = ghParent(
    { ...issue, html_url: issue.pull_request?.html_url ?? issue.html_url },
    issue.pull_request ? "pr" : "issue",
  );
  if (issue.pull_request) details.needsBranch = true;
  return details;
}

function gitlab(hook: string, body: unknown): Details | ReturnType<typeof ignored> {
  if (hook === "Push Hook") {
    const payload = z
      .object({ object_kind: z.literal("push"), ref: branch, after: sha })
      .parse(body);
    return push(payload.ref, payload.after);
  }
  if (hook === "Note Hook" || hook === "Confidential Note Hook") return glNote(body);
  const pr = hook === "Merge Request Hook";
  if (!pr && hook !== "Issue Hook" && hook !== "Confidential Issue Hook")
    return ignored("This GitLab event isn't supported.");
  if (!pr && z.object({ object_kind: z.literal("work_item") }).safeParse(body).success)
    return ignored("This GitLab work item isn't an issue.");
  const {
    object_attributes: attrs,
    changes,
    labels,
  } = z
    .object({
      object_kind: z.literal(pr ? "merge_request" : "issue"),
      object_attributes: z.object({
        action: token,
        actioned_at: z.string().nullish(),
        oldrev: sha.nullish(),
        system: z.boolean().optional(),
      }),
      changes: z
        .object({
          title: z.object({ previous: text, current: z.string() }).optional(),
          description: z.object({ previous: text, current: text }).optional(),
          labels: z.object({ previous: glLabels, current: glLabels }).optional(),
        })
        .optional(),
      labels: glLabels.optional(),
    })
    .parse(body);
  const action = attrs.action;
  if (attrs.system) return ignored("GitLab generated this event.");
  const added = changes?.labels?.current.filter(
    (label) => !changes.labels?.previous.some((old) => old.id === label.id),
  );
  const labeled = action === "update" && !!added?.length;
  const review = pr && ["approval", "approved", "unapproval", "unapproved"].includes(action);
  let normalized: WebhookEvent["action"] | undefined;
  if (labeled) normalized = "added";
  else if (review) normalized = action.startsWith("un") ? "unapproved" : "approved";
  else if (action === "open") normalized = "opened";
  else if (action === "update") normalized = pr ? "updated" : "edited";
  else if (pr && (action === "close" || action === "merge")) normalized = "closed";
  else if (pr && action === "reopen") normalized = "reopened";
  if (!normalized) return ignored("This GitLab action isn't supported.");
  const changed: EventTextName[] = [];
  if (action === "update" && changes?.title && changes.title.previous !== changes.title.current)
    changed.push("title");
  if (
    action === "update" &&
    changes?.description &&
    changes.description.previous !== changes.description.current
  )
    changed.push("body");
  if (action === "update" && !labeled && !changed.length && !(pr && attrs.oldrev)) {
    return ignored(
      pr ? "The merge request code and text didn't change." : "The issue text didn't change.",
    );
  }
  const mergeRequest = pr
    ? z.object({ object_attributes: glPR }).parse(body).object_attributes
    : undefined;
  const subject =
    mergeRequest ?? z.object({ object_attributes: glSubject }).parse(body).object_attributes;
  const editors = changed.filter((name) =>
    name === "title"
      ? changes?.title?.current === subject.title
      : changes?.description?.current === subject.description,
  );
  const details = mergeRequest
    ? glPull(mergeRequest, action === "open", true, editors)
    : glParent(subject, "issue", action === "open", editors);
  const ownTexts: EventTextName[] = action === "open" ? ["title", "body"] : labeled ? [] : changed;
  return {
    ...details,
    kind: labeled ? "label" : review ? "review" : details.kind,
    action: normalized,
    ownTexts,
    labels: labeled
      ? added?.map((label) => label.title)
      : (details.labels ?? labels?.map((label) => label.title)),
    updatedAt: review ? timestamp(attrs.actioned_at) : details.updatedAt,
    texts: editedTexts(details.texts, changed),
  };
}

function glNote(body: unknown): Details | ReturnType<typeof ignored> {
  const { object_attributes: note } = z
    .object({
      object_kind: z.literal("note"),
      object_attributes: z.object({
        action: token.optional(),
        noteable_type: token,
        system: z.boolean().optional(),
      }),
    })
    .parse(body);
  if (note.system) return ignored("GitLab generated this comment.");
  if (note.noteable_type !== "MergeRequest" && note.noteable_type !== "Issue")
    return ignored("This GitLab comment isn't on an issue or merge request.");
  if (note.action && note.action !== "create" && note.action !== "update")
    return ignored("This GitLab comment action isn't supported.");
  const { object_attributes: item } = z
    .object({
      object_attributes: times.extend({
        ...edited.shape,
        id: exactId,
        author_id: id,
        note: z.string(),
        url: url.optional(),
      }),
    })
    .parse(body);
  const pr = note.noteable_type === "MergeRequest";
  const details = pr
    ? glPull(z.object({ merge_request: glPR }).parse(body).merge_request, false, false)
    : glParent(z.object({ issue: glSubject }).parse(body).issue, "issue");
  const created = note.action === "create";
  const anchor = "#note_" + item.id;
  const parentUrl = item.url?.endsWith(anchor) ? item.url.slice(0, -anchor.length) : undefined;
  if (details.subject && !details.subject.url && parentUrl && url.safeParse(parentUrl).success)
    details.subject.url = parentUrl;
  return {
    ...details,
    kind: "comment",
    action: created ? "created" : "edited",
    objectId: item.id,
    updatedAt: timestamp(item.updated_at),
    texts: [
      ...(details.texts ?? []),
      ...eventText(
        "comment",
        item.note,
        item.author_id,
        glEditor(item, created),
        undefined,
        note.action === "update" ? true : glEdited(item),
      ),
    ],
    ownTexts: ["comment"],
  };
}

export function readEvent(
  provider: EventProvider,
  headers: Record<string, unknown>,
  body: unknown,
): ReadEvent {
  try {
    const gh = provider === "github";
    const hook = header(headers, gh ? "x-github-event" : "x-gitlab-event");
    if (!hook) return refuse("invalid", "The webhook event header is missing.");
    const details = gh ? github(hook, body) : gitlab(hook, body);
    if ("is" in details) return ok(details);
    const primary = header(headers, gh ? "x-github-delivery" : "webhook-id");
    const fallback = gh ? undefined : header(headers, "idempotency-key");
    if (primary !== undefined && fallback !== undefined && primary !== fallback)
      return refuse("invalid", "The GitLab delivery headers disagree.");
    const delivery = primary ?? fallback;
    if (!delivery) return refuse("invalid", "The webhook delivery id is missing.");
    const deliveryId = token.parse(delivery);
    const identity = gh
      ? z
          .object({ repository: z.object({ id: exactId, html_url: url }), sender: ghUser })
          .transform(({ repository, sender }) => ({
            repository: { id: repository.id, url: repository.html_url },
            sender: ghSender(sender),
          }))
          .parse(body)
      : hook === "Push Hook"
        ? z
            .object({
              project: z.object({ id: exactId, web_url: url }),
              user_id: id,
              user_username: token,
            })
            .transform(({ project, user_id, user_username }) => ({
              repository: { id: project.id, url: project.web_url },
              sender: { id: user_id, login: user_username },
            }))
            .parse(body)
        : z
            .object({ project: z.object({ id: exactId, web_url: url }), user: glUser })
            .transform(({ project, user }) => ({
              repository: { id: project.id, url: project.web_url },
              sender: { id: user.id, login: user.username },
            }))
            .parse(body);
    return ok({
      is: "event",
      event: {
        ...details,
        provider,
        deliveryId,
        ...identity,
        labels: details.labels ?? [],
        texts: details.texts ?? [],
        ownTexts: details.ownTexts ?? [],
      },
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      const field = error.issues[0]?.path.join(".");
      return refuse(
        "invalid",
        field
          ? `The webhook field "${field}" is missing or invalid.`
          : "A webhook value is missing or invalid.",
      );
    }
    if (error instanceof Error && error.message === "Duplicate webhook header.")
      return refuse("invalid", error.message);
    throw error;
  }
}
