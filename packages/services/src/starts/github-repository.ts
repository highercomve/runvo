import type { ProjectId } from "@runvo/core";
import type { Ports, ReadTx, Row } from "@runvo/ports";
import type { Services } from "../interfaces";
import { githubRepositoryId } from "../triggers/github-provider";

/** Setting key for repository approvals. */
export const trustedReposKey = (project: ProjectId): string => `trusted_repos:${project}`;

export function listedRepo(item: unknown): item is { url: string; origin: string; id: number } {
  return (
    typeof item === "object" && item !== null && "url" in item && typeof item.url === "string" && "origin" in item && typeof item.origin === "string" && "id" in item && typeof item.id === "number"
  );
}

function githubRepo(value: unknown, repoUrl: string) {
  const entries: unknown[] = Array.isArray(value) ? value : [];
  return entries.find((item) => listedRepo(item) && item.url === repoUrl && item.origin === URL.parse(repoUrl)?.origin);
}

export function isTrustedRepo(tx: ReadTx, value: unknown, repoUrl: string, req: Row<"start_requests">): boolean {
  const pinned = githubRepo(value, repoUrl);
  if (req.githubEvent) return listedRepo(pinned) && pinned.id === req.githubRepositoryId;
  if (listedRepo(pinned)) return true;
  const url = URL.parse(repoUrl);
  if (!url || url.hostname === "github.com" || tx.table("connections").find({ kind: "github", address: url.origin }).length > 0) return false;
  return Array.isArray(value) && value.includes(repoUrl);
}

export async function checkGitHubRepository(services: Services, store: Ports["store"], trusted: unknown, repoUrl: string, req: Row<"start_requests">, checkoutToken?: string) {
  const pinned = githubRepo(trusted, repoUrl);
  if (!listedRepo(pinned)) return undefined;
  const path = new URL(repoUrl).pathname.replace(/\.git$/, "");
  const token =
    checkoutToken ??
    store.read((tx) => {
      const trigger = req.httpTrigger && tx.table("triggers").get(req.httpTrigger);
      const name = trigger && trigger.settings.connection;
      const selected = typeof name === "string" && services.connections.forCheckout(tx, name, pinned.origin);
      return selected && selected.ok ? selected.value.value : undefined;
    });
  const actual = await githubRepositoryId(pinned.origin, path, token);
  if (actual === pinned.id) return undefined;
  return actual === undefined ? "unavailable" : "changed";
}
