import { ok, parseRepoUrl, refuse } from "@runvo/core";
import type { Ports } from "@runvo/ports";
import type { Projects, Services } from "../interfaces";
import { listedRepo, trustedReposKey } from "../starts/github-repository";
import { changed } from "../system";
import { githubRepositoryId } from "../triggers/github-provider";
import { gitlabRepositoryId } from "../triggers/gitlab-provider";
import { projectOf } from ".";

export function trustedRepositories(
  { store, clock, gitlab }: Ports,
  all: () => Services,
): Pick<Projects, "project.trusted_repos.get" | "project.trusted_repos.set"> {
  const missing = () => refuse("not_found", "There is no such project.");
  return {
    async "project.trusted_repos.get"(_who, { project }) {
      return store.read((tx) => {
        if (!projectOf(tx, project)) return missing();
        const saved = tx.table("settings").get(trustedReposKey(project))?.value;
        const repos = Array.isArray(saved)
          ? saved.flatMap((item: unknown) =>
              typeof item === "string" ? [item] : listedRepo(item) ? [item.url] : [],
            )
          : [];
        return ok({ repos });
      });
    },
    async "project.trusted_repos.set"(who, { project, repos }) {
      const normalized: string[] = [];
      for (const raw of repos) {
        const parsed = parseRepoUrl(raw);
        if (!parsed.ok) return parsed;
        const segments = parsed.value.url
          .slice(`https://${parsed.value.host}`.length)
          .split("/")
          .filter(Boolean);
        if (segments.length < 2)
          return refuse("invalid", "Repository URLs must include owner and name.");
        if (!normalized.includes(parsed.value.url)) normalized.push(parsed.value.url);
      }
      const key = trustedReposKey(project);
      const before = store.read(
        (tx) =>
          projectOf(tx, project) && {
            saved: tx.table("settings").get(key)?.value,
            connections: tx
              .table("connections")
              .find()
              .filter((item) => item.removedAt === undefined),
            triggers: tx
              .table("triggers")
              .find({ project, kind: "gitlab" })
              .filter((item) => item.removedAt === undefined),
          },
      );
      if (!before) return missing();
      const entries = await Promise.all(
        normalized.map(async (url) => {
          const previous = Array.isArray(before.saved)
            ? before.saved.find((item: unknown) => listedRepo(item) && item.url === url)
            : undefined;
          if (listedRepo(previous)) return previous;
          const address = URL.parse(url);
          if (!address) return undefined;
          const connections = before.connections.filter((item) => item.address === address.origin);
          const path = address.pathname.replace(/\.git$/, "");
          const matching = new Set(
            before.triggers
              .filter((item) => item.settings.repository === path.slice(1))
              .map((item) => item.settings.connection),
          );
          const gitlabConnections = connections.filter((item) => item.kind === "gitlab");
          const chosen = gitlabConnections.filter((item) => matching.has(item.name));
          const provider =
            address.hostname === "github.com"
              ? "github"
              : address.hostname === "gitlab.com" || chosen.length
                ? "gitlab"
                : connections.some((item) => item.kind === "github")
                  ? "github"
                  : gitlabConnections.length
                    ? "gitlab"
                    : undefined;
          if (!provider) return url;
          if (provider === "gitlab") {
            if (!/^(?:\/[\w.-]+){2,}$/.test(path)) return url;
            for (const candidate of chosen.length ? chosen : gitlabConnections) {
              if (!candidate.on) continue;
              const selected = store.read((tx) =>
                all().connections.forCheckout(
                  tx,
                  candidate.name,
                  address.origin,
                  candidate.version,
                ),
              );
              if (!selected.ok || selected.value.id !== candidate.id) continue;
              const id = await gitlabRepositoryId(
                gitlab,
                address.origin,
                path,
                selected.value.value,
              );
              if (id !== undefined) return { url, origin: address.origin, id, provider };
            }
            // Existing URL approvals still work for owner starts. Webhooks require a verified id.
            return url;
          }
          const connection = connections.find((item) => item.kind === provider && item.on);
          const selected =
            connection &&
            store.read((tx) =>
              all().connections.forCheckout(
                tx,
                connection.name,
                address.origin,
                connection.version,
              ),
            );
          if (!connection && address.hostname !== "github.com") return undefined;
          if (selected && (!selected.ok || selected.value.id !== connection?.id)) return undefined;
          if (!/^\/[\w.-]+\/[\w.-]+$/.test(path)) return undefined;
          const id = await githubRepositoryId(address.origin, path, selected?.value.value);
          return id === undefined ? undefined : { url, origin: address.origin, id };
        }),
      );
      if (entries.some((entry) => entry === undefined))
        return refuse(
          "unavailable",
          "GitHub did not verify a repository. Check its address and connection.",
        );
      return store.change((tx) => {
        if (!projectOf(tx, project)) return missing();
        const existing = tx.table("settings").get(key);
        if (JSON.stringify(existing?.value) !== JSON.stringify(before.saved))
          return refuse("changed_meanwhile", "The trusted repositories changed. Load them again.");
        if (existing) tx.table("settings").replace(existing, { id: key, value: entries });
        else tx.table("settings").add({ id: key, value: entries });
        changed(tx, clock.now(), "projects", who.actor);
        return ok({ repos: normalized });
      });
    },
  };
}
