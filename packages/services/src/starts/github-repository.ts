import { type ProjectId, type ProviderId, providerId } from "@runvo/core";
import type { Ports, Row } from "@runvo/ports";
import type { Services } from "../interfaces";
import { githubRepositoryId } from "../triggers/github-provider";
import { gitlabRepositoryId } from "../triggers/gitlab-provider";
import { MINUTE, providerOfStart, retryTime } from "../triggers/provider";

/** Setting key for repository approvals. */
export const trustedReposKey = (project: ProjectId): string => `trusted_repos:${project}`;

export function listedRepo(
  item: unknown,
): item is { url: string; origin: string; id: ProviderId; provider?: "gitlab" } {
  return (
    typeof item === "object" &&
    item !== null &&
    "url" in item &&
    typeof item.url === "string" &&
    "origin" in item &&
    typeof item.origin === "string" &&
    "id" in item &&
    providerId(item.id) &&
    (!("provider" in item) || item.provider === "gitlab")
  );
}

function githubRepoPath(url: URL) {
  return url.pathname.replace(/\.git$/i, "").toLowerCase();
}

function pinnedRepo(value: unknown, repoUrl: string) {
  const entries: unknown[] = Array.isArray(value) ? value : [];
  const wanted = URL.parse(repoUrl);
  if (!wanted) return undefined;
  return entries.find((item) => {
    if (!listedRepo(item) || item.origin !== wanted.origin) return false;
    if (item.url === repoUrl) return true;
    const actual = URL.parse(item.url);
    return (
      !item.provider &&
      actual?.origin === wanted.origin &&
      githubRepoPath(actual) === githubRepoPath(wanted)
    );
  });
}

/** An event starts only from a repository whose id was approved. The owner's own starts also accept an approval by address, as saved before ids existed. */
export function isTrustedRepo(
  value: unknown,
  repoUrl: string,
  req: Row<"start_requests">,
): boolean {
  const pinned = pinnedRepo(value, repoUrl);
  if (req.githubEvent)
    return (
      listedRepo(pinned) &&
      pinned.id === req.githubRepositoryId &&
      (pinned.provider ?? "github") === providerOfStart(req.id)
    );
  return listedRepo(pinned) || (Array.isArray(value) && value.includes(repoUrl));
}

export async function checkPinnedRepository(
  services: Services,
  { store, clock, gitlab: codeHost }: Ports,
  trusted: unknown,
  repoUrl: string,
  req: Row<"start_requests">,
  checkoutToken?: string,
) {
  const pinned = pinnedRepo(trusted, repoUrl);
  if (!listedRepo(pinned)) return undefined;
  const path = new URL(repoUrl).pathname.replace(/\.git$/, "");
  const hookToken = () =>
    store.read((tx) => {
      const trigger = req.httpTrigger && tx.table("triggers").get(req.httpTrigger);
      const name = trigger && trigger.settings.connection;
      const selected =
        typeof name === "string" && services.connections.forCheckout(tx, name, pinned.origin);
      return selected && selected.ok ? selected.value.value : undefined;
    });
  if (pinned.provider === "gitlab") {
    const token = req.githubEvent ? hookToken() : (checkoutToken ?? hookToken());
    const actual =
      token || !req.githubEvent
        ? await gitlabRepositoryId(codeHost, pinned.origin, path, token)
        : undefined;
    return actual === pinned.id
      ? undefined
      : ({ provider: "gitlab", unavailable: actual === undefined } as const);
  }
  let until: number | undefined;
  const ask = (token?: string) =>
    githubRepositoryId(pinned.origin, path, token, (headers) => {
      until = retryTime(headers, clock.now()) ?? clock.now() + MINUTE;
    });
  // GitHub answers only 60 questions an hour without a sign-in, so a public repository also uses a saved one.
  const saved = () =>
    store.read((tx) => {
      const row = tx
        .table("connections")
        .find()
        .find(
          (item) =>
            item.kind === "github" && item.address === pinned.origin && item.on && !item.removedAt,
        );
      const selected = row && services.connections.forCheckout(tx, row.name, pinned.origin);
      return selected?.ok ? selected.value.value : undefined;
    });
  const own = checkoutToken ?? hookToken();
  const token = own ?? saved();
  let actual = await ask(token);
  // The saved sign-in may have ended. A public repository needs none.
  if (actual === undefined && until === undefined && token && !own) actual = await ask();
  if (actual === pinned.id) return undefined;
  return { provider: "github", unavailable: actual === undefined, until } as const;
}
