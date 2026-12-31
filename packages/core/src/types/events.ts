import type { Origin } from "./access";
import type { Result } from "./base";
import type { Value } from "./pipeline";
import type { Footer } from "./tools";

export type ProviderId = number | string;
export type EventProvider = "github" | "gitlab";
export type EventKind = "push" | "pr" | "comment" | "review" | "issue" | "label";
export type EventTextName = "title" | "body" | "comment";

export type EventText = {
  name: EventTextName;
  value: string;
  authorId: number;
  /**
   * Null means known to be unedited. An absent editor means the provider hasn't established who
   * last edited it.
   */
  lastEditorId?: number | null;
  bot?: boolean;
  edited?: true;
};

export type WebhookEvent = {
  provider: EventProvider;
  deliveryId: string;
  kind: EventKind;
  action:
    | "pushed"
    | "opened"
    | "reopened"
    | "updated"
    | "closed"
    | "created"
    | "edited"
    | "submitted"
    | "dismissed"
    | "approved"
    | "unapproved"
    | "added";
  repository: { id: ProviderId; url: string };
  sender: { id: number; login: string; bot?: boolean };
  subject?: { kind: "pr" | "issue"; number: number; url?: string };
  branch?: string;
  /** Resolve the PR head branch before matching branch filters or mapping the branch input. */
  needsBranch?: true;
  commit?: string;
  sourceRepositoryId?: ProviderId;
  objectId?: ProviderId;
  commentOn?: "diff";
  submittedAt?: string;
  updatedAt?: string;
  labels: readonly string[];
  texts: readonly EventText[];
  ownTexts: readonly EventTextName[];
};

export type ReadEvent = Result<
  { is: "event"; event: WebhookEvent } | { is: "ignored"; because: string }
>;

/**
 * Hold API recovery when there is no reliable second key. Direct deliveries still have their
 * delivery key.
 */
export type StartKeys =
  | { delivery: string; objectVersion: string }
  | { delivery: string; objectVersion?: undefined; holdRecovery: true };

export type EventFilter = {
  kinds?: readonly EventKind[];
  actions?: readonly WebhookEvent["action"][];
  repositories?: readonly ProviderId[];
  branches?: readonly string[];
  labels?: readonly string[];
  commentBeginsWith?: string;
  authors?: readonly number[];
};

export type EventInput =
  | "pr.url"
  | "pr.number"
  | "pr.title"
  | "pr.body"
  | "issue.url"
  | "issue.number"
  | "issue.title"
  | "issue.body"
  | "comment.text"
  | "branch"
  | "commit"
  | "repository.url"
  | "repository.id"
  | "sender.login"
  | "sender.id";

export type EventInputs = { values: Record<string, Value>; texts: EventText[] };

export type AuthorAnswer = {
  id: number;
  permission: "owner" | "listed" | "write" | "read" | "bot" | "unknown";
};

export type LastEditors = Partial<Record<EventTextName, number | null>>;

export type OriginAnswers = {
  /** Provider answers must be for this event's repository and exact text versions. */
  authors?: readonly AuthorAnswer[];
  lastEditors?: LastEditors;
  repositoryListed?: boolean;
  sourceRepositoryId?: ProviderId;
  /** The exact commit resolved by the provider when the event has no commit. */
  resolvedCommit?: string;
  checkout?: "none" | { branchCheck?: { commit: string; onBranch: boolean } };
  posting?: { accounts: Omit<PostingAccounts, "lastEditors">; confirmed?: ConfirmedTexts };
};

export type EventOrigin = { origin: Origin; commit?: string; needsCommit: boolean };

export type PostingAccounts = {
  shared?: readonly number[];
  ignored?: readonly number[];
  footers?: readonly Footer[];
  mappedTexts?: readonly EventText[];
  /** Provider answers for the exact text versions in this event. */
  lastEditors?: LastEditors;
  /** The owner answered for this label event and its subject. */
  confirmedLabel?: boolean;
  /** Starts on this repository and branch in the preceding hour, using server time. */
  startsInLastHour?: number;
};

export type ConfirmedTexts = {
  provider: EventProvider;
  repositoryId: ProviderId;
  deliveryId: string;
  texts: readonly EventText[];
};

export type PostingDecision =
  | { is: "ignore"; because: string }
  | { is: "wait"; because: string; texts: EventText[] }
  | { is: "continue"; withheld: EventText[] };
