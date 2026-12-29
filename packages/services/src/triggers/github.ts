import { githubSettings, type Operations } from "@runvo/api";
import { type Caller, id, inputsOf, matches, ok, originOf, postingRules, reached, readEvent, refuse, startKeysOf, type TriggerId, trustRules, type WebhookEvent } from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import type { Services } from "../interfaces";
import { projectOf } from "../projects";
import { startRun } from "../starts/request";
import { changed } from "../system";
import { fingerprint, type GitHubDelivery, githubFacts, minimize, record } from "./github-provider";
import { bodyMask, jsonObject, maskedBody, utf8 } from "./http";

const KEEP = 14 * 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const DUMMY = "0".repeat(64);
const openActions = ["opened", "updated", "reopened"];
const names = { pr: "Pull request", issue: "Issue", push: "Push", label: "Label", review: "Review", comment: "Comment" };

function configured(tx: ReadTx, name: string) {
  return tx
    .table("connections")
    .find({ kind: "github", name })
    .find((row) => row.removedAt === undefined);
}

function active(tx: ReadTx, triggerId: TriggerId) {
  const trigger = tx.table("triggers").get(triggerId);
  if (trigger?.kind !== "github" || !trigger.on || trigger.removedAt !== undefined) return undefined;
  const pipeline = tx.table("pipelines").get(trigger.pipeline);
  if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, trigger.project)) return undefined;
  return { trigger, pipeline };
}

function compareSettings(tx: ReadTx, trigger: Row<"triggers">, delivery: GitHubDelivery, saved: Row<"pipeline_versions">) {
  const settings = githubSettings.safeParse(trigger.settings);
  if (!settings.success) return undefined;
  const { connection, repository, filter, paths } = settings.data;
  const credentials = configured(tx, connection);
  const url = new URL(delivery.event.repository.url);
  if (!credentials?.on || credentials.address !== url.origin || url.pathname.toLowerCase() !== `/${repository}` || url.search || url.hash || url.username || url.password) return undefined;
  return { credentials, repository, filter, paths, saved, delivery };
}

export function makeGitHub({ store, clock, vault }: Ports, all: () => Services) {
  return {
    save(who: Caller, { id: existing, pipeline: pipelineId, on, settings: raw }: Operations["trigger.save"]["in"]) {
      const { rotate = false, ...value } = raw;
      const parsed = githubSettings.safeParse(value);
      if (!parsed.success || typeof rotate !== "boolean") return refuse("invalid", "Check the repository, GitHub connection, filters and input mappings.");
      if (!vault) return refuse("unavailable", "The master key is unavailable.");
      const settings = parsed.data;
      return store.change((tx) => {
        const pipeline = tx.table("pipelines").get(pipelineId);
        if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, pipeline.project)) return refuse("not_found", "There is no such pipeline.");
        const before = existing ? tx.table("triggers").get(existing) : undefined;
        if (existing && (!before || before.kind !== "github" || before.pipeline !== pipelineId || before.removedAt !== undefined)) return refuse("not_found", "There is no such GitHub trigger.");
        if (!configured(tx, settings.connection)) return refuse("invalid", "Choose a saved GitHub connection.");
        const rules = tx.table("pipeline_versions").get(`${pipelineId}/${pipeline.version}`)?.compiled.pipeline.inputs ?? {};
        const previous = record(before?.settings.paths);
        if (Object.entries(settings.paths).some(([name, source]) => !Object.hasOwn(rules, name) && !(rotate && previous[name] === source))) {
          return refuse("invalid", "Map only inputs that belong to this pipeline.");
        }
        const triggerId = before?.id ?? id<"trigger">().parse(clock.newId());
        const credential = rotate || !before?.httpProof ? clock.secret() : undefined;
        const version = (before?.httpProof?.version ?? 0) + 1;
        const row: Row<"triggers"> = {
          id: triggerId,
          pipeline: pipelineId,
          project: pipeline.project,
          kind: "github",
          on: on ?? before?.on ?? true,
          settings,
          by: before?.by ?? who.actor,
          httpProof: credential ? { sealed: vault.seal(credential, triggerId, version), version } : before?.httpProof,
          githubConnected: !credential && before?.settings.repository === settings.repository && before.settings.connection === settings.connection ? before.githubConnected : undefined,
          githubRevision: (before?.githubRevision ?? 0) + 1,
        };
        if (before) tx.table("triggers").replace(before, row);
        else tx.table("triggers").add(row);
        changed(tx, clock.now(), "triggers", who.actor);
        return ok({ row, credential });
      });
    },

    async arrive(triggerId: TriggerId, headers: Record<string, unknown>, body: Uint8Array, verify: (secret: string) => boolean) {
      const { system } = all();
      const accepted = store.read((tx) => {
        const found = active(tx, triggerId);
        const proof = found?.trigger.httpProof;
        let secret: string | undefined;
        if (vault && proof && !system.standby() && !system.locked()) {
          try {
            secret = vault.open(proof.sealed, triggerId, proof.version);
          } catch {
            /* Use the same refusal. */
          }
        }
        return verify(secret ?? DUMMY) && secret && found ? { ...found, secret } : undefined;
      });
      if (!accepted || !vault) return undefined;
      const hook = headers["x-github-event"];
      const deliveryId = headers["x-github-delivery"];
      if (typeof deliveryId !== "string" || !/^[\w-]{1,128}$/.test(deliveryId)) return undefined;
      const json = jsonObject(utf8(body));
      const repoName = record(json?.repository).full_name;
      const ping = hook === "ping" && typeof repoName === "string" && repoName.toLowerCase() === accepted.trigger.settings.repository;
      const parsed = readEvent("github", headers, json);
      const parsedEvent = parsed.ok && parsed.value.is === "event" ? parsed.value.event : undefined;
      const prEdit = parsedEvent?.kind === "pr" && json?.action === "edited";
      const event = prEdit ? undefined : parsedEvent;
      const keys = event && startKeysOf(triggerId, event);
      const receipt = `github:${triggerId}:${await fingerprint(keys?.delivery ?? JSON.stringify(["delivery", triggerId, deliveryId]))}`;
      const headKey =
        event?.kind === "pr" && openActions.includes(event.action) && event.commit
          ? await fingerprint(JSON.stringify([triggerId, event.repository.id, event.subject?.number, event.commit]))
          : undefined;
      // Distinct PR commits can share GitHub’s update timestamp.
      const objectKey = keys?.objectVersion ? await fingerprint(JSON.stringify([keys.objectVersion, headKey])) : undefined;
      const safeEvent = event && json ? JSON.stringify({ ...(await minimize(event, json)), headKey, objectKey }) : undefined;
      const saved = store.change((tx) => {
        const found = active(tx, triggerId);
        if (!found || found.trigger.githubRevision !== accepted.trigger.githubRevision || found.pipeline.version !== accepted.pipeline.version || system.standby() || system.locked()) return undefined;
        const at = clock.now();
        const requests = tx.table("start_requests");
        const { trigger, pipeline } = found;
        if (typeof repoName === "string" && repoName.toLowerCase() === trigger.settings.repository && !trigger.githubConnected) {
          tx.table("triggers").replace(trigger, { ...trigger, githubConnected: true });
          changed(tx, at, "triggers");
        }
        if (requests.get(receipt)) return receipt;
        let payload: string | undefined;
        let problem: string | undefined;
        if (!ping) {
          if (prEdit) problem = "The pull request was edited without a new commit.";
          else if (!safeEvent) problem = parsed.ok && parsed.value.is === "ignored" ? parsed.value.because : "GitHub sent an invalid webhook body.";
          else {
            try {
              if (maskedBody(safeEvent, bodyMask(tx, vault, [accepted.secret])) === safeEvent) payload = safeEvent;
              else problem = "The event contains a credential and cannot be saved.";
            } catch {
              problem = "Runvo could not safely save this event.";
            }
          }
        }
        const subject = parsedEvent?.subject;
        const number = subject ? ` · ${subject.kind === "pr" ? "PR" : "issue"} #${subject.number}` : "";
        const label = ping ? "Connection test" : parsedEvent ? `${names[parsedEvent.kind]} ${prEdit ? "edited" : parsedEvent.action}${number}` : "GitHub delivery";
        requests.add({
          id: receipt,
          startKey: receipt,
          pipeline: pipeline.id,
          version: pipeline.version,
          at,
          inputs: {},
          by: { service: "trigger", id: triggerId },
          state: "pending",
          untapped: true,
          httpTrigger: triggerId,
          origin: { starter: "stranger", code: { none: true }, text: [] },
          githubEvent: label,
          githubRevision: trigger.githubRevision,
          ...(system.pausedAt(trigger.project, at) && { httpPaused: true }),
        });
        tx.table("trigger_events").add({ id: receipt, payload, problem });
        tx.jobs.add({ key: `github_dispatch:${receipt}`, job: { do: "github_dispatch", start: receipt } });
        tx.jobs.add({ key: `github_expire:${receipt}`, notBefore: at + KEEP, job: { do: "github_expire", start: receipt } });
        changed(tx, at, "triggers");
        return receipt;
      });
      if (saved) reached("server.http_saved");
      return saved;
    },

    async dispatch(start: string) {
      const services = all();
      if (services.system.standby() || services.system.locked()) return;
      const now = clock.now();
      const loaded = store.change((tx) => {
        const row = tx.table("start_requests").get(start);
        if (!row?.httpTrigger || !row.githubEvent || row.state !== "pending") return undefined;
        const found = active(tx, row.httpTrigger);
        const event = tx.table("trigger_events").get(start);
        const saved = tx.table("pipeline_versions").get(`${row.pipeline}/${row.version}`);
        const finish = (patch: Partial<Row<"start_requests">>) => {
          tx.table("start_requests").replace(row, { ...row, ...patch });
          changed(tx, now, "triggers");
          return undefined;
        };
        if (!found || !saved || (!row.githubTapped && found.trigger.githubRevision !== row.githubRevision))
          return finish({ state: "refused", problem: "The GitHub trigger or pipeline is unavailable." });
        if (!event || row.at + KEEP <= now) return finish({ state: "refused", problem: "The GitHub event expired." });
        if (row.githubEvent === "Connection test") {
          tx.table("triggers").replace(found.trigger, { ...found.trigger, githubConnected: true });
          return finish({ state: "skipped", problem: "Connected." });
        }
        if (!event.payload) return finish({ state: "skipped", problem: event.problem ?? "There is no event to start from." });
        const delivery: GitHubDelivery = JSON.parse(event.payload);
        const details = compareSettings(tx, found.trigger, delivery, saved);
        if (!details) return finish({ state: "held", reason: "Check the repository and GitHub connection." });
        const { commentBeginsWith: _comment, branches, ...filter } = details.filter;
        if (!matches({ ...filter, repositories: [delivery.event.repository.id], ...(!delivery.event.needsBranch && { branches }) }, delivery.event)) {
          return finish({ state: "skipped", problem: "The event did not match the trigger filters." });
        }
        const paused = !row.githubTapped && (row.httpPaused || services.system.pausedAt(found.trigger.project, row.at) || services.system.pausedAt(found.trigger.project, now));
        if (paused) return finish({ state: "held", reason: "Runvo was paused.", githubPaused: true });
        return { ...details, row, revision: found.trigger.githubRevision };
      });
      if (!loaded || !vault) return;
      const { row, credentials, repository, delivery, filter, paths, revision } = loaded;
      const token = (() => {
        try {
          return vault.open(credentials.sealed, credentials.id, credentials.version);
        } catch {
          return undefined;
        }
      })();
      let unavailable = false;
      const facts = token
        ? await githubFacts(credentials.address, token, repository, delivery, () => {
            unavailable = true;
          })
        : undefined;
      const event = delivery.event;
      const prComment = event.kind === "comment" && event.subject?.kind === "pr";
      const branch = (prComment ? facts?.branch : event.branch) ?? facts?.branch;
      const branchKey = branch && (await fingerprint(JSON.stringify([credentials.address, event.repository.id, branch])));
      const dispatched = store.change((tx) => {
        const current = tx.table("start_requests").get(start);
        if (!current?.httpTrigger || current.state !== "pending") return false;
        const found = active(tx, current.httpTrigger);
        const now = clock.now();
        const finish = (patch: Partial<Row<"start_requests">>) => {
          tx.table("start_requests").replace(current, { ...current, githubPaused: undefined, ...patch });
          changed(tx, now, "triggers");
          return true;
        };
        if (!found || services.system.standby() || services.system.locked() || found.trigger.githubRevision !== revision)
          return finish({ state: "refused", problem: "The GitHub trigger changed or is unavailable." });
        const connection = configured(tx, credentials.name);
        if (!connection?.on || connection.id !== credentials.id || connection.version !== credentials.version) return finish({ state: "held", reason: "The GitHub connection changed." });
        const retry = (reason: string) => {
          if (unavailable && !current.githubRetried && !current.githubTapped) {
            tx.jobs.add({ key: `github_retry:${start}`, notBefore: now + 10_000, job: { do: "github_dispatch", start } });
            return finish({ githubRetried: true, reason });
          }
          return finish({ state: "held", reason, githubPaused: true });
        };
        if (!facts) return retry("GitHub did not verify this repository.");
        if (event.subject?.kind === "pr" && facts.sourceRepositoryId !== event.repository.id)
          return facts.sourceRepositoryId === undefined ? retry("GitHub did not verify the pull request’s source repository.") : finish({ state: "held", reason: "This pull request is from a fork." });
        if (facts.identity === undefined) return retry("GitHub did not identify the connected account.");
        if (facts.texts.length !== event.texts.length) return retry("GitHub did not verify the text in this delivery.");
        const verified: WebhookEvent = {
          ...event,
          texts: facts.texts,
          ...(prComment && { branch, commit: facts.resolvedCommit }),
        };
        if (!matches({ ...filter, repositories: [event.repository.id] }, verified, facts.branch)) return finish({ state: "skipped", problem: "The event did not match the trigger filters." });
        if (!row.githubTapped && services.system.pausedAt(found.trigger.project, now)) return finish({ state: "held", reason: "Runvo was paused.", githubPaused: true });
        const requests = tx.table("start_requests");
        const { headKey, objectKey } = delivery;
        const claimed = (other: Row<"start_requests">) => other.id !== start && (other.state === "checking" || other.state === "started");
        if ((headKey && requests.find({ githubHead: headKey }).some(claimed)) || (objectKey && requests.find({ githubObject: objectKey }).some(claimed))) {
          return finish({ state: "skipped", problem: "This pull request commit or event already started or is being checked." });
        }
        const inputs = inputsOf(paths, verified, facts.branch);
        const project = found.trigger.project;
        const footer = tx.table("projects").get(project)?.footer;
        const host = new URL(credentials.address).hostname;
        const toolIds = tx
          .table("tool_accounts")
          .find()
          .filter((account) => account.id.startsWith("gh/") && (account.host ?? "github.com") === host)
          .map((account) => Number(account.id.split("/").at(-1)));
        const bots = new Set(facts.authors.filter((answer) => answer.permission === "bot").map((answer) => answer.id));
        if (event.sender.bot) bots.add(event.sender.id);
        const shared = [...new Set([...toolIds, facts.identity])];
        const starts = row.githubTapped
          ? 0
          : branchKey
            ? tx
                .table("start_requests")
                .find({ githubBranch: branchKey })
                .filter((item) => !item.githubTapped && (item.state === "checking" || (item.state === "started" && (item.githubAdmittedAt ?? 0) > now - HOUR))).length
            : undefined;
        const accounts = {
          shared: shared.filter((id) => !bots.has(id)),
          ignored: shared.filter((id) => bots.has(id)),
          footers: footer ? [footer] : [],
          mappedTexts: inputs.texts,
          startsInLastHour: starts,
        };
        const postingAccounts = { ...accounts, lastEditors: facts.lastEditors };
        const posting = postingRules({ ...verified, branch }, postingAccounts);
        if (posting.is !== "ignore" && facts.texts.some((item) => !Object.hasOwn(facts.lastEditors, item.name))) return retry("GitHub did not identify the last editor.");
        if (posting.is !== "continue")
          return finish({
            state: posting.is === "ignore" ? "skipped" : "held",
            ...(posting.is === "wait" && postingRules({ ...verified, branch }, { ...postingAccounts, startsInLastHour: 0 }).is === "continue" && { githubPaused: true }),
            reason: posting.because === "I wrote this, or have read it. Start it?" ? "Text from an account shared with Runvo needs confirmation." : posting.because,
          });
        const answer = originOf({ ...verified, branch }, { ...facts, checkout: "none", posting: { accounts } });
        if (answer.needsCommit) return retry("GitHub did not verify the pull request’s commit.");
        const trust = trustRules.of(answer.origin);
        if (trust.trust !== "trusted") return unavailable ? retry(trust.because) : finish({ state: "held", reason: trust.because });
        const workspace = loaded.saved.compiled.pipeline.workspace;
        if (workspace && !answer.commit && workspace.ref.includes("${{")) return finish({ state: "held", reason: "This event needs a fixed workspace ref." });
        try {
          const mask = bodyMask(tx, vault, token ? [token] : []);
          if (Object.values(inputs.values).some((value) => mask(String(value)) !== String(value))) return finish({ state: "held", reason: "A mapped input contains a credential." });
        } catch {
          return finish({ state: "held", reason: "Runvo could not safely save the mapped inputs." });
        }
        const admitted = {
          ...current,
          githubRevision: revision,
          githubHead: headKey,
          githubObject: objectKey,
          githubBranch: branchKey,
          githubAdmittedAt: now,
          reason: undefined,
          githubPaused: undefined,
        };
        tx.table("start_requests").replace(current, admitted);
        const result = startRun(
          tx,
          clock,
          services,
          {
            ...admitted,
            inputs: inputs.values,
            origin: answer.origin,
            tapped: !!row.githubTapped,
            ...(workspace && { eventCheckout: { repo: event.repository.url, commit: answer.commit, repositoryId: event.repository.id } }),
          },
          current.version,
        );
        if (!result.ok && tx.table("start_requests").get(start)?.state === "pending") {
          tx.table("start_requests").replace(admitted, { ...admitted, state: "refused", problem: result.problems[0]?.text });
        }
        changed(tx, now, "triggers");
        return true;
      });
      if (dispatched) reached("server.start_saved");
    },

    expire(start: string) {
      store.change((tx) => {
        const row = tx.table("start_requests").get(start);
        if (!row?.githubEvent || row.at + KEEP > clock.now()) return;
        tx.table("trigger_events").remove(start);
        tx.table("start_requests").replace(row, {
          ...row,
          inputs: {},
          githubPaused: undefined,
          ...(["pending", "held"].includes(row.state) && { state: "refused", reason: undefined, problem: "The GitHub event expired." }),
          ...(row.state === "checking" && { checkStopping: true }),
        });
        if (row.state === "checking") tx.jobs.add({ key: `check_start:${start}`, job: { do: "check_start", start } });
        changed(tx, clock.now(), "triggers");
      });
    },
  };
}
