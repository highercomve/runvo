import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { box } from "./box";
import type { Screen } from "./interfaces";

export type TrustedReposState = {
  repos: string[];
  loading: boolean;
  saving: boolean;
  loadProblem?: string;
  problem?: string;
  note?: string;
};

export interface TrustedReposScreen extends Screen<TrustedReposState> {
  add(rawUrl: string): Promise<boolean>;
  remove(repo: string): Promise<boolean>;
  reload(): Promise<void>;
}

/**
 * True when a start/refusal message is about the repository missing from the project's trusted
 * list.
 */
export function isRepoListedError(text: string): boolean {
  return /trusted list/i.test(text);
}

export function openTrustedRepos(client: Client, project: c.ProjectId): TrustedReposScreen {
  let repos: string[] = [];
  let loading = true;
  let saving = false;
  let loadProblem: string | undefined;
  let problem: string | undefined;
  let note: string | undefined;
  let closed = false;
  let loadSeq = 0;

  const read = (): TrustedReposState => ({
    repos,
    loading,
    saving,
    ...(loadProblem !== undefined && { loadProblem }),
    ...(problem !== undefined && { problem }),
    ...(note !== undefined && { note }),
  });

  const state = box(read());
  const update = () => {
    if (!closed) state.set(read());
  };

  const reload = async (fromOtherTab = false) => {
    const seq = ++loadSeq;
    const result = await client.call("project.trusted_repos.get", { project });
    if (closed || seq !== loadSeq) return;
    loading = false;
    if (result.ok) {
      const changed = fromOtherTab && JSON.stringify(result.value.repos) !== JSON.stringify(repos);
      repos = result.value.repos;
      loadProblem = undefined;
      if (changed) note = "Updated from another tab.";
    } else {
      loadProblem = result.problems[0]?.text ?? "Could not load trusted repositories.";
    }
    update();
  };

  const saveList = async (next: string[]): Promise<boolean> => {
    if (saving) return false;
    saving = true;
    problem = undefined;
    note = undefined;
    update();
    try {
      const result = await client.call("project.trusted_repos.set", { project, repos: next });
      if (closed) return false;
      if (!result.ok) {
        problem = result.problems[0]?.text ?? "Could not save trusted repositories.";
        return false;
      }
      repos = result.value.repos;
      return true;
    } finally {
      saving = false;
      update();
    }
  };

  const stopLive = client.live.follow(["overview"], (event) => {
    // While this page saves, the answer to that brings the list.
    if (event.is === "changed" && event.what === "projects" && !saving) void reload(true);
  });

  void reload(false);

  return {
    now: state.now,
    changed: state.changed,
    async add(rawUrl) {
      const trimmed = rawUrl.trim();
      if (!trimmed) {
        problem = "Enter a repository address.";
        update();
        return false;
      }
      if (repos.includes(trimmed)) {
        problem = "That repository is already in the list.";
        update();
        return false;
      }
      return saveList([...repos, trimmed]);
    },
    async remove(repo) {
      return saveList(repos.filter((r) => r !== repo));
    },
    reload: () => reload(false),
    close() {
      closed = true;
      stopLive();
    },
  };
}
