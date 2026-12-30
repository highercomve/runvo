import { footerLine, validFooter } from "../pipeline/footer";
import { isCommitSha, isValidGitRef } from "../trust";
import type { Origin } from "../types/access";
import type {
  ConfirmedTexts,
  EventFilter,
  EventInput,
  EventInputs,
  EventOrigin,
  EventText,
  EventTextName,
  LastEditors,
  OriginAnswers,
  PostingAccounts,
  PostingDecision,
  StartKeys,
  WebhookEvent,
} from "../types/events";
import type { Value } from "../types/pipeline";
import { timestamp } from "./read";

export { exactJson, providerId } from "./ids";
export { readEvent } from "./read";

export const WEBHOOK_BODY_LIMIT = 5 * 1024 * 1024;

/** verifiedUpdatedAt is the provider's update time for this exact event version. */
export function startKeysOf(
  trigger: string,
  event: WebhookEvent,
  verifiedUpdatedAt?: string,
): StartKeys {
  const scope = [
    trigger,
    event.provider,
    event.repository.url.split("/")[2]?.toLowerCase(),
    event.repository.id,
  ];
  const created =
    event.action === "opened" ||
    event.action === "created" ||
    (event.kind === "review" && event.action === "submitted");
  const updated = timestamp(verifiedUpdatedAt ?? event.updatedAt);
  // Older GitLab hooks report whole seconds even when the API reports milliseconds.
  const version = created
    ? "created"
    : event.provider === "gitlab"
      ? updated?.replace(/\.\d+Z$/, "Z")
      : updated;
  const labels = event.kind === "label" ? [...new Set(event.labels)].sort() : undefined;
  const reviewer =
    event.kind === "review" && event.provider === "gitlab" ? event.sender.id : undefined;
  const object =
    event.kind === "push"
      ? event.commit && [event.kind, event.commit]
      : event.objectId !== undefined &&
        version && [
          event.kind,
          event.subject?.kind,
          event.commentOn,
          event.objectId,
          event.action,
          labels,
          reviewer,
          version,
        ];
  const delivery = JSON.stringify(["delivery", trigger, event.deliveryId]);
  return object
    ? { delivery, objectVersion: JSON.stringify(["object", ...scope, ...object]) }
    : { delivery, holdRecovery: true };
}

function matchParts(value: string, parts: string[]) {
  const first = parts[0] ?? "";
  const last = parts.at(-1) ?? "";
  if (parts.length === 1) return value === first;
  const end = value.length - last.length;
  if (!value.startsWith(first) || !value.endsWith(last) || first.length > end) return false;
  let next = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = value.indexOf(part, next);
    if (found < 0 || found + part.length > end) return false;
    next = found + part.length;
  }
  return true;
}

function branchOf(event: WebhookEvent, resolvedBranch?: string) {
  return (
    event.branch ??
    (event.needsBranch && resolvedBranch && isValidGitRef(resolvedBranch)
      ? resolvedBranch
      : undefined)
  );
}

export function matches(
  filter: EventFilter,
  event: WebhookEvent,
  resolvedBranch?: string,
): boolean {
  const { kinds, actions, repositories, branches, labels, commentBeginsWith, authors } = filter;
  if (
    !(
      kinds?.length ||
      actions?.length ||
      repositories?.length ||
      branches?.length ||
      labels?.length ||
      commentBeginsWith ||
      authors?.length
    )
  )
    return false;
  if (kinds && !kinds.includes(event.kind)) return false;
  if (actions && !actions.includes(event.action)) return false;
  if (repositories && !repositories.includes(event.repository.id)) return false;
  if (authors && !authors.includes(event.sender.id)) return false;
  const branch = branchOf(event, resolvedBranch);
  if (
    branches &&
    (branch === undefined || !branches.some((pattern) => matchParts(branch, pattern.split("*"))))
  )
    return false;
  if (labels && !labels.some((label) => event.labels.includes(label))) return false;
  if (commentBeginsWith !== undefined) {
    const comment = event.texts.find((item) => item.name === "comment");
    if (
      event.kind !== "comment" ||
      !commentBeginsWith ||
      /\s/u.test(commentBeginsWith) ||
      comment?.value.split(/\s/u, 1)[0] !== commentBeginsWith
    )
      return false;
  }
  return true;
}

export function inputsOf(
  mapping: Readonly<Record<string, EventInput>>,
  event: WebhookEvent,
  resolvedBranch?: string,
): EventInputs {
  const values: [string, Value][] = [];
  const texts = new Set<EventText>();
  const pr = event.subject?.kind === "pr" ? event.subject : undefined;
  const issue = event.subject?.kind === "issue" ? event.subject : undefined;
  const plain: Partial<Record<EventInput, Value>> = {
    "pr.url": pr?.url,
    "pr.number": pr?.number,
    "issue.url": issue?.url,
    "issue.number": issue?.number,
    "repository.url": event.repository.url,
    "repository.id": event.repository.id,
    "sender.login": event.sender.login,
    "sender.id": event.sender.id,
    branch: branchOf(event, resolvedBranch),
    commit: event.commit,
  };
  const names: Partial<Record<EventInput, EventTextName>> = {
    "pr.title": pr && "title",
    "pr.body": pr && "body",
    "issue.title": issue && "title",
    "issue.body": issue && "body",
    "comment.text": "comment",
  };
  for (const [input, source] of Object.entries(mapping)) {
    const item = Object.hasOwn(names, source)
      ? event.texts.find((text) => text.name === names[source])
      : undefined;
    if (item) {
      texts.add(item);
      values.push([input, item.value]);
    } else if (Object.hasOwn(plain, source)) {
      const value = plain[source];
      if (value !== undefined) values.push([input, value]);
    }
  }
  return { values: Object.fromEntries(values), texts: [...texts] };
}

function sameText(a: EventText, b: EventText) {
  return (
    a.name === b.name &&
    a.value === b.value &&
    a.authorId === b.authorId &&
    a.lastEditorId === b.lastEditorId &&
    a.bot === b.bot &&
    a.edited === b.edited
  );
}

function permission(id: number, answers: OriginAnswers) {
  if (!Number.isSafeInteger(id) || id <= 0) return "unknown";
  const facts = answers.authors?.filter((answer) => answer.id === id) ?? [];
  if (facts.some((answer) => answer.permission === "read" || answer.permission === "bot"))
    return "stranger";
  if (
    !facts.length ||
    !facts.every(
      (answer) =>
        answer.permission === "owner" ||
        answer.permission === "listed" ||
        answer.permission === "write",
    )
  )
    return "unknown";
  return facts.every((answer) => answer.permission === "owner") ? "owner" : "trusted";
}

function editorOf(item: EventText, checked: LastEditors[EventTextName]) {
  const conflict =
    checked !== undefined && item.lastEditorId !== undefined && checked !== item.lastEditorId;
  const editor = item.lastEditorId === undefined ? checked : item.lastEditorId;
  if (
    conflict ||
    (editor === null && item.edited) ||
    (typeof editor === "number" && (!Number.isSafeInteger(editor) || editor <= 0))
  )
    return undefined;
  return editor;
}

function textTrust(item: EventText, answers: OriginAnswers): Origin["text"][number] {
  const author = item.bot ? "stranger" : permission(item.authorId, answers);
  const checked = answers.lastEditors?.[item.name];
  const editor = editorOf(item, checked);
  if (
    author === "stranger" ||
    [item.lastEditorId, checked].some(
      (id) => typeof id === "number" && permission(id, answers) === "stranger",
    )
  )
    return { by: "stranger" };
  if (
    author === "unknown" ||
    editor === undefined ||
    (editor !== null && permission(editor, answers) === "unknown")
  )
    return { by: "unknown" };
  return { by: "trusted" };
}

export function originOf(event: WebhookEvent, answers: OriginAnswers): EventOrigin {
  const starter = event.sender.bot ? "stranger" : permission(event.sender.id, answers);
  const checkout = answers.checkout;
  const checkedCommit = answers.resolvedCommit;
  const candidate = event.kind === "comment" ? checkedCommit : (event.commit ?? checkedCommit);
  const commit =
    candidate && isCommitSha(candidate) && !/^0+$/.test(candidate) ? candidate : undefined;
  const needsCommit =
    !commit && ((event.kind === "comment" && event.subject?.kind === "pr") || checkout !== "none");
  const code: Origin["code"] =
    checkout === "none"
      ? { none: true }
      : {
          repositoryListed: answers.repositoryListed === true,
          sameRepository:
            event.subject?.kind !== "pr" || answers.sourceRepositoryId === event.repository.id,
          onBranch:
            !!commit &&
            (checkedCommit === undefined || checkedCommit === commit) &&
            checkout?.branchCheck?.commit === commit &&
            checkout.branchCheck.onBranch === true,
        };
  const posting =
    answers.posting &&
    postingRules(
      event,
      { ...answers.posting.accounts, lastEditors: answers.lastEditors },
      answers.posting.confirmed,
    );
  const withheld = posting?.is === "continue" ? posting.withheld : [];
  const text = event.texts
    .filter((item) => !withheld.includes(item))
    .map((item) => textTrust(item, answers));
  return {
    origin: {
      starter:
        starter === "owner" ? "owner" : starter === "trusted" ? "trusted_author" : "stranger",
      code,
      text,
    },
    commit,
    needsCommit,
  };
}

function marked(value: string, templates: PostingAccounts["footers"]) {
  // A marker longer than any approved template cannot be part of a fixed span.
  const marker = "界".repeat(201);
  const line =
    value
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .at(-1) ?? "";
  return templates?.some(
    ({ template }) =>
      validFooter(template) &&
      matchParts(
        line,
        footerLine(template, { pipeline: marker, step: marker, run: marker }).split(marker),
      ),
  );
}

export const confirmPostingText = "I wrote this, or have read it. Start it?";

export function postingRules(
  event: WebhookEvent,
  accounts: PostingAccounts,
  confirmed?: ConfirmedTexts,
): PostingDecision {
  const { ignored, shared = [], footers, mappedTexts, startsInLastHour, lastEditors } = accounts;
  const wait = (because: string, texts: EventText[]): PostingDecision => ({
    is: "wait",
    because,
    texts,
  });
  if (
    event.texts.some((item) => event.ownTexts.includes(item.name) && marked(item.value, footers))
  ) {
    return { is: "ignore", because: "This event's text ends with a Runvo footer." };
  }
  if (ignored?.includes(event.sender.id))
    return { is: "ignore", because: "This event came from a Runvo app or tool bot account." };

  const confirmations =
    confirmed?.provider === event.provider &&
    confirmed.repositoryId === event.repository.id &&
    confirmed.deliveryId === event.deliveryId
      ? confirmed.texts
      : [];
  const editor = (item: EventText) => editorOf(item, lastEditors?.[item.name]);
  const unconfirmed = event.texts.filter((item) => {
    const editedBy = editor(item);
    return (
      (shared.includes(item.authorId) ||
        (typeof editedBy === "number"
          ? shared.includes(editedBy)
          : editedBy === undefined && shared.length > 0)) &&
      !confirmations.some((old) => sameText(item, old))
    );
  });
  const ask = confirmPostingText;
  const opening = event.kind === "pr" && ["opened", "reopened", "updated"].includes(event.action);
  const unmapped =
    opening &&
    mappedTexts !== undefined &&
    !mappedTexts.some((item) => item.name === "title" || item.name === "body");
  if (event.kind === "label" && shared.includes(event.sender.id) && !accounts.confirmedLabel)
    return wait(
      ask,
      event.texts.filter((item) => item.name !== "comment"),
    );
  const canWithhold = event.kind === "push" || unmapped;
  const withheld = canWithhold
    ? unconfirmed.filter((item) => {
        const editedBy = editor(item);
        return (
          item.name !== "comment" &&
          !mappedTexts?.some((mapped) => mapped.name === item.name) &&
          shared.includes(item.authorId) &&
          (editedBy === null || (typeof editedBy === "number" && shared.includes(editedBy)))
        );
      })
    : [];
  if (withheld.length < unconfirmed.length) return wait(ask, unconfirmed);
  if (canWithhold || (opening && (mappedTexts === undefined || shared.length > 0))) {
    if (
      !event.branch ||
      startsInLastHour === undefined ||
      !Number.isSafeInteger(startsInLastHour) ||
      startsInLastHour < 0
    ) {
      return wait("The number of starts on this branch couldn't be checked.", []);
    }
    if (startsInLastHour >= 6)
      return wait("Six runs already started on this branch in the last hour.", []);
  }
  return { is: "continue", withheld };
}
