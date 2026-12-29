import { githubSettings, gitlabSettings, type Operations } from "@runvo/api";
import {
  type Caller,
  type EventProvider,
  id,
  inputsOf,
  matches,
  ok,
  originOf,
  postingRules,
  reached,
  readEvent,
  refuse,
  startKeysOf,
  type TriggerId,
  trustRules,
  type WebhookEvent,
} from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import type { RepositoryDelivery, RepositoryFacts, Services } from "../interfaces";
import { noteMerge } from "../knowledge/idea-links";
import { projectOf } from "../projects";
import { startRun } from "../starts/request";
import { changed } from "../system";
import { githubEvent, githubFacts } from "./github-provider";
import { gitlabEvent, gitlabFacts } from "./gitlab-provider";
import { bodyMask, jsonObject, maskedBody, utf8 } from "./http";
import { fingerprint, minimize, providerName, providerOfStart, record, repositoryReceipt } from "./provider";

const KEEP = 14 * 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const DUMMY = "0".repeat(64);
const openActions = ["opened", "updated", "reopened"];
const names = { pr: "Pull request", issue: "Issue", push: "Push", label: "Label", review: "Review", comment: "Comment" };

const providers = {
  github: { name: "GitHub", settings: githubSettings, event: githubEvent, facts: githubFacts, pull: "pull request", short: "PR" },
  gitlab: { name: "GitLab", settings: gitlabSettings, event: gitlabEvent, pull: "merge request", short: "MR" },
};

export function repositoryHook(kind: Row<"triggers">["kind"] | undefined): kind is EventProvider {
  return kind === "github" || kind === "gitlab";
}

export function recoveryAfterEnable(row: Row<"triggers">, now: number): Row<"triggers">["recovery"] {
  const recovery = row.recovery;
  if (row.on || (recovery?.restoreAt !== undefined && !recovery.restoreCompleteAddress)) return recovery;
  return { ...recovery, since: now, enabledSince: now, pending: undefined, goodSince: undefined, restoreAt: undefined };
}

export function configured(tx: ReadTx, kind: EventProvider, name: string) {
  return tx
    .table("connections")
    .find({ kind, name })
    .find((row) => row.removedAt === undefined);
}

export function active(tx: ReadTx, triggerId: TriggerId) {
  const trigger = tx.table("triggers").get(triggerId);
  if (!trigger || !repositoryHook(trigger.kind) || !trigger.on || trigger.removedAt !== undefined) return undefined;
  const pipeline = tx.table("pipelines").get(trigger.pipeline);
  if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, trigger.project)) return undefined;
  return { trigger, pipeline };
}

function compareSettings(tx: ReadTx, kind: EventProvider, trigger: Row<"triggers">, delivery: RepositoryDelivery, saved: Row<"pipeline_versions">) {
  const settings = providers[kind].settings.safeParse(trigger.settings);
  if (!settings.success) return undefined;
  const { connection, repository, filter, paths } = settings.data;
  const credentials = configured(tx, kind, connection);
  const url = new URL(delivery.event.repository.url);
  if (
    !credentials?.on ||
    credentials.address !== url.origin ||
    (kind === "github" ? url.pathname.toLowerCase() : url.pathname) !== `/${repository}` ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    return undefined;
  return { credentials, repository, filter, paths, saved, delivery };
}

export function makeRepositoryHooks({ store, clock, vault, gitlab: codeHost, publicHooksAddress }: Ports, all: () => Services) {
  return {
    save(kind: EventProvider, who: Caller, { id: existing, pipeline: pipelineId, on, settings: raw }: Operations["trigger.save"]["in"]) {
      const { rotate = false, ...value } = raw;
      const { name, settings: schema } = providers[kind];
      const parsed = schema.safeParse(value);
      if (!parsed.success || typeof rotate !== "boolean") return refuse("invalid", `Check the ${kind === "github" ? "repository" : "project path"}, ${name} connection, filters and input mappings.`);
      if (!vault) return refuse("unavailable", "The master key is unavailable.");
      const settings = parsed.data;
      return store.change((tx) => {
        const pipeline = tx.table("pipelines").get(pipelineId);
        if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, pipeline.project)) return refuse("not_found", "There is no such pipeline.");
        const before = existing ? tx.table("triggers").get(existing) : undefined;
        if (existing && (!before || before.kind !== kind || before.pipeline !== pipelineId || before.removedAt !== undefined)) return refuse("not_found", `There is no such ${name} trigger.`);
        if (!configured(tx, kind, settings.connection)) return refuse("invalid", `Choose a saved ${name} connection.`);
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
          kind,
          on: on ?? before?.on ?? true,
          settings,
          by: before?.by ?? who.actor,
          httpProof: credential ? { sealed: vault.seal(credential, triggerId, version), version } : before?.httpProof,
          recovery:
            before?.settings.repository === settings.repository && before.settings.connection === settings.connection
              ? ((on === true ? recoveryAfterEnable(before, clock.now()) : before.recovery) ?? { since: clock.now() })
              : { since: clock.now(), gap: before?.recovery?.gap },
          githubConnected: !credential && before?.settings.repository === settings.repository && before.settings.connection === settings.connection ? before.githubConnected : undefined,
          githubRevision: (before?.githubRevision ?? 0) + 1,
        };
        if (before) tx.table("triggers").replace(before, row);
        else tx.table("triggers").add(row);
        changed(tx, clock.now(), "triggers", who.actor);
        return ok({ row, credential });
      });
    },

    async arrive(kind: EventProvider, triggerId: TriggerId, headers: Record<string, unknown>, body: Uint8Array, verify: (secret: string) => boolean) {
      const { system } = all();
      const accepted = store.read((tx) => {
        const found = active(tx, triggerId);
        const proof = found?.trigger.kind === kind ? found.trigger.httpProof : undefined;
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
      const provider = providers[kind];
      const json = jsonObject(utf8(body));
      const parsed = readEvent(kind, headers, json);
      const parsedEvent = parsed.ok && parsed.value.is === "event" ? parsed.value.event : undefined;
      const { deliveryId, repository: repoName, test: ping, edit, details } = provider.event(headers, json, parsedEvent, accepted.trigger.settings.repository);
      if (typeof deliveryId !== "string" || !/^[\w-]{1,128}$/.test(deliveryId)) return undefined;
      const event = edit ? undefined : parsedEvent;
      const keys = event && startKeysOf(triggerId, event);
      const receipt = await repositoryReceipt(kind, triggerId, deliveryId);
      const headKey =
        event?.kind === "pr" && openActions.includes(event.action) && event.commit
          ? await fingerprint(JSON.stringify([triggerId, event.repository.id, event.subject?.number, event.commit]))
          : undefined;
      // Distinct PR commits can share GitHub’s update timestamp.
      const objectKey = keys?.objectVersion ? await fingerprint(JSON.stringify([keys.objectVersion, headKey])) : undefined;
      const safeEvent = event && json ? JSON.stringify({ event: await minimize(event), ...details, headKey, objectKey }) : undefined;
      const saved = store.change((tx) => {
        const found = active(tx, triggerId);
        if (
          !found ||
          found.trigger.kind !== kind ||
          found.trigger.githubRevision !== accepted.trigger.githubRevision ||
          found.pipeline.version !== accepted.pipeline.version ||
          system.standby() ||
          system.locked()
        )
          return undefined;
        const at = clock.now();
        const requests = tx.table("start_requests");
        const { trigger, pipeline } = found;
        const projectUrl = record(json?.project).web_url;
        const gitlabProject = kind === "gitlab" && typeof projectUrl === "string" && URL.parse(projectUrl);
        const connection = kind === "gitlab" && typeof trigger.settings.connection === "string" && configured(tx, kind, trigger.settings.connection);
        const connected =
          repoName === trigger.settings.repository &&
          (kind === "github" ||
            (connection &&
              connection.on &&
              gitlabProject &&
              gitlabProject.origin === connection.address &&
              gitlabProject.pathname === `/${repoName}` &&
              !gitlabProject.search &&
              !gitlabProject.hash &&
              !gitlabProject.username &&
              !gitlabProject.password));
        if (connected && !trigger.githubConnected) {
          tx.table("triggers").replace(trigger, { ...trigger, githubConnected: true });
          changed(tx, at, "triggers");
        }
        const recovery = trigger.recovery;
        const recovered = recovery?.pending?.[receipt];
        const previous = requests.get(receipt);
        if (previous) {
          if (!(recovered?.restore && previous.githubRestoreRefetch && !previous.run)) return receipt;
          requests.remove(receipt);
        }
        const testing = kind === "gitlab" && (recovery?.testUntil ?? 0) > at;
        const recoveringRestore =
          recovery?.restoreAt !== undefined &&
          (!recovery.restoreCompleteAddress ||
            (publicHooksAddress && recovery.restoreCompleteAddress !== publicHooksAddress() && at < (recovery.restoreCompleteAt ?? recovery.restoreAt) + (kind === "github" ? 3 : 7) * 24 * HOUR));
        const holdAfter = trigger.settings.holdAfterMinutes ?? 60;
        const old = recovered && typeof holdAfter === "number" && at - recovered.at > holdAfter * 60_000;
        const recoveryHold = testing
          ? "This arrived while Runvo was testing the GitLab hook. Start it?"
          : recovered?.hold || recoveringRestore
            ? "This arrived during webhook recovery. Start it?"
            : old
              ? "This arrived while Runvo was away. Start it?"
              : undefined;
        if (recovery && recovered) {
          const pending = { ...recovery.pending };
          delete pending[receipt];
          const row = tx.table("triggers").get(triggerId) ?? trigger;
          tx.table("triggers").replace(row, { ...row, recovery: { ...recovery, pending, fetched: (recovery.fetched ?? 0) + 1 } });
        }
        let payload: string | undefined;
        let problem: string | undefined;
        if (!ping) {
          if (edit) problem = `The ${provider.pull} was edited without a new commit.`;
          else if (!safeEvent) problem = parsed.ok && parsed.value.is === "ignored" ? parsed.value.because : `${provider.name} sent an invalid webhook body.`;
          else {
            try {
              const mask = bodyMask(tx, vault, [accepted.secret]);
              const containsSecret = maskedBody(safeEvent, mask) !== safeEvent || (kind === "gitlab" && event?.texts.some((text) => mask(text.value) !== text.value));
              if (!containsSecret) payload = safeEvent;
              else problem = "The event contains a credential and cannot be saved.";
            } catch {
              problem = "Runvo could not safely save this event.";
            }
          }
        }
        const subject = parsedEvent?.subject;
        const number = subject ? ` · ${subject.kind === "pr" ? provider.short : "issue"} #${subject.number}` : "";
        const label = ping
          ? "Connection test"
          : parsedEvent
            ? `${kind === "gitlab" && parsedEvent.kind === "pr" ? "Merge request" : names[parsedEvent.kind]} ${edit ? "edited" : parsedEvent.action}${number}`
            : `${provider.name} delivery`;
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
          githubRecoveryHold: recoveryHold,
          githubRecoveredAt: old && !testing && !recovered.hold && !recoveringRestore ? recovered.at : undefined,
          ...((system.pausedAt(trigger.project, at) || (recovered && system.pausedAt(trigger.project, recovered.at))) && { httpPaused: true }),
        });
        tx.table("trigger_events").add({ id: receipt, payload, problem });
        if (connected && payload) noteMerge(tx, at, kind, event, json);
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
        const kind = providerOfStart(start);
        const provider = providers[kind];
        if (!found || found.trigger.kind !== kind || !saved || (!row.githubTapped && found.trigger.githubRevision !== row.githubRevision))
          return finish({ state: "refused", problem: `The ${provider.name} trigger or pipeline is unavailable.` });
        if (!event || row.at + KEEP <= now) return finish({ state: "refused", problem: `The ${providerName(providerOfStart(start))} event expired.` });
        if (row.githubEvent === "Connection test") {
          tx.table("triggers").replace(found.trigger, { ...found.trigger, githubConnected: true });
          return finish({ state: "skipped", problem: "Connected." });
        }
        if (!event.payload) return finish({ state: "skipped", problem: event.problem ?? "There is no event to start from." });
        const delivery: RepositoryDelivery = JSON.parse(event.payload);
        const details = compareSettings(tx, kind, found.trigger, delivery, saved);
        if (!details)
          return finish({ state: "held", reason: `Check the ${kind === "gitlab" ? "project path" : "repository"} and ${provider.name} connection.`, ...(kind === "gitlab" && { githubPaused: true }) });
        const { commentBeginsWith: _comment, branches, ...filter } = details.filter;
        if (!matches({ ...filter, repositories: [delivery.event.repository.id], ...(!delivery.event.needsBranch && { branches }) }, delivery.event)) {
          return finish({ state: "skipped", problem: "The event did not match the trigger filters." });
        }
        if (row.githubRecoveryHold && !row.githubTapped) return finish({ state: "held", reason: row.githubRecoveryHold, githubPaused: true });
        const paused = !row.githubTapped && (row.httpPaused || services.system.pausedAt(found.trigger.project, row.at) || services.system.pausedAt(found.trigger.project, now));
        if (paused) return finish({ state: "held", reason: "Runvo was paused.", githubPaused: true });
        return { ...details, kind, provider, row, revision: found.trigger.githubRevision };
      });
      if (!loaded || !vault) return;
      const { row, kind, provider, credentials, repository, delivery, filter, paths, revision } = loaded;
      const token = (() => {
        try {
          return vault.open(credentials.sealed, credentials.id, credentials.version);
        } catch {
          return undefined;
        }
      })();
      let unavailable = false;
      const retryUnavailable = () => {
        unavailable = true;
      };
      const facts: RepositoryFacts | undefined = !token
        ? undefined
        : kind === "github"
          ? await providers.github.facts(credentials.address, token, repository, delivery, retryUnavailable)
          : codeHost && (await gitlabFacts(codeHost, credentials.address, token, repository, delivery, retryUnavailable));
      const event = delivery.event;
      const prComment = event.kind === "comment" && event.subject?.kind === "pr";
      const gitlab = kind === "gitlab";
      const mergeRequest = event.subject?.kind === "pr";
      const branch = prComment || (gitlab && mergeRequest) ? facts?.branch : (event.branch ?? facts?.branch);
      const commit = prComment || (gitlab && mergeRequest) ? facts?.resolvedCommit : (event.commit ?? facts?.resolvedCommit);
      const headKey =
        delivery.headKey ??
        (gitlab && event.kind === "pr" && openActions.includes(event.action) && commit
          ? await fingerprint(JSON.stringify([row.httpTrigger, event.repository.id, event.subject?.number, commit]))
          : undefined);
      const branchKey = branch && (await fingerprint(JSON.stringify([...(gitlab ? [kind] : []), credentials.address, event.repository.id, branch])));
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
        if (!found || found.trigger.kind !== kind || services.system.standby() || services.system.locked() || found.trigger.githubRevision !== revision)
          return finish({ state: "refused", problem: `The ${provider.name} trigger changed or is unavailable.` });
        const connection = configured(tx, kind, credentials.name);
        if (!connection?.on || connection.id !== credentials.id || connection.version !== credentials.version)
          return finish({ state: "held", reason: `The ${provider.name} connection changed.`, ...(gitlab && { githubPaused: true }) });
        const retry = (reason: string) => {
          if (unavailable && !current.githubRetried && !current.githubTapped) {
            tx.jobs.add({ key: `github_retry:${start}`, notBefore: now + 10_000, job: { do: "github_dispatch", start } });
            return finish({ githubRetried: true, reason });
          }
          return finish({ state: "held", reason, githubPaused: true });
        };
        if (!facts) return retry(`${provider.name} did not verify this ${gitlab ? "project" : "repository"}.`);
        if (event.subject?.kind === "pr" && facts.sourceRepositoryId !== event.repository.id)
          return facts.sourceRepositoryId === undefined
            ? retry(`${provider.name} did not verify the ${provider.pull}’s source ${gitlab ? "project" : "repository"}.`)
            : finish({ state: "held", reason: `This ${provider.pull} is from a fork.` });
        if (gitlab && prComment) {
          if (!commit) return retry("GitLab did not verify the merge request’s commit.");
          if (delivery.verifiedCommit && delivery.verifiedCommit !== commit) return finish({ state: "held", reason: "The merge request moved after this comment’s commit was verified." });
          const savedEvent = tx.table("trigger_events").get(start);
          if (savedEvent && !delivery.verifiedCommit) tx.table("trigger_events").replace(savedEvent, { ...savedEvent, payload: JSON.stringify({ ...delivery, verifiedCommit: commit }) });
        }
        if (facts.identity === undefined) return retry(`${provider.name} did not identify the connected account.`);
        if (facts.texts.length !== event.texts.length) return retry(`${provider.name} did not verify the text in this delivery.`);
        if (gitlab && mergeRequest && !branch) return retry("GitLab did not verify the merge request’s branch.");
        if (gitlab && event.kind === "pr" && openActions.includes(event.action) && (!commit || (event.commit && event.commit !== commit)))
          return retry("GitLab did not verify the merge request’s commit.");
        const verified: WebhookEvent = {
          ...event,
          texts: facts.texts,
          ...(prComment && { branch, commit: facts.resolvedCommit }),
          ...(gitlab && {
            branch,
            commit,
            sender: facts.sender ?? event.sender,
            subject: event.subject && { ...event.subject, url: facts.subjectUrl },
          }),
        };
        if (!matches({ ...filter, repositories: [event.repository.id] }, verified, facts.branch)) return finish({ state: "skipped", problem: "The event did not match the trigger filters." });
        if (!row.githubTapped && services.system.pausedAt(found.trigger.project, now)) return finish({ state: "held", reason: "Runvo was paused.", githubPaused: true });
        const requests = tx.table("start_requests");
        const { objectKey } = delivery;
        const claimed = (other: Row<"start_requests">) => other.id !== start && (other.state === "checking" || other.state === "started");
        if ((headKey && requests.find({ githubHead: headKey }).some(claimed)) || (objectKey && requests.find({ githubObject: objectKey }).some(claimed))) {
          return finish({ state: "skipped", problem: `This ${provider.pull} commit or event already started or is being checked.` });
        }
        const inputs = inputsOf(paths, verified, facts.branch);
        if (facts.confidential && inputs.texts.length) return finish({ state: "held", reason: "Confidential text cannot be mapped to pipeline inputs." });
        const project = found.trigger.project;
        const footer = tx.table("projects").get(project)?.footer;
        const address = new URL(credentials.address);
        const toolIds = tx
          .table("tool_accounts")
          .find()
          .filter((account) =>
            gitlab ? account.id.startsWith("glab/") && (account.host ?? "gitlab.com") === address.host : account.id.startsWith("gh/") && (account.host ?? "github.com") === address.hostname,
          )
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
        if (posting.is !== "ignore" && facts.texts.some((item) => facts.lastEditors[item.name] === undefined)) return retry(`${provider.name} did not identify the last editor.`);
        if (gitlab && posting.is !== "ignore" && facts.authors.some((author) => author.permission === "unknown")) return retry("GitLab did not verify an author’s project access.");
        if (posting.is !== "continue")
          return finish({
            state: posting.is === "ignore" ? "skipped" : "held",
            ...(posting.is === "wait" && postingRules({ ...verified, branch }, { ...postingAccounts, startsInLastHour: 0 }).is === "continue" && { githubPaused: true }),
            reason: posting.because === "I wrote this, or have read it. Start it?" ? "Text from an account shared with Runvo needs confirmation." : posting.because,
          });
        const answer = originOf({ ...verified, branch }, { ...facts, checkout: "none", posting: { accounts } });
        if (answer.needsCommit) return retry(`${provider.name} did not verify the ${provider.pull}’s commit.`);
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
          ...(["pending", "held"].includes(row.state) && { state: "refused", reason: undefined, problem: `The ${providerName(providerOfStart(start))} event expired.` }),
          ...(row.state === "checking" && { checkStopping: true }),
        });
        if (row.state === "checking") tx.jobs.add({ key: `check_start:${start}`, job: { do: "check_start", start } });
        changed(tx, clock.now(), "triggers");
      });
    },
  };
}
