import { githubSettings, gitlabSettings, type Operations, type TextReview } from "@runvo/api";
import {
  accessRules,
  type Caller,
  type ConfirmedTexts,
  confirmPostingText,
  type EventProvider,
  exactJson,
  type InputRule,
  id,
  inputsOf,
  isCommitSha,
  matches,
  ok,
  originOf,
  parseRepoUrl,
  pipelineText,
  policyRules,
  postingRules,
  type Result,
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
import { ownerOf } from "../people";
import { projectOf } from "../projects";
import { isTrustedRepo, trustedReposKey } from "../starts/github-repository";
import { resolveWorkspace, startRun } from "../starts/request";
import { changed } from "../system";
import { githubEvent, githubFacts } from "./github-provider";
import { gitlabEvent, gitlabFacts } from "./gitlab-provider";
import { bodyMask, jsonObject, maskedBody, utf8 } from "./http";
import {
  fingerprint,
  GITHUB_LIMIT,
  githubLimitEnd,
  minimize,
  providerName,
  providerOfStart,
  record,
  repositoryReceipt,
} from "./provider";

import {
  isTextReview,
  eventLifetime as KEEP,
  openTextReview,
  originalOf,
  outsideHold,
  reviewSummary,
  reviewVersions,
  saveTextConfirmations,
  textSnapshot,
} from "./text-review";

const reviewNeeded = "Text from an account shared with Runvo needs confirmation.";
const HOUR = 60 * 60_000;
const DUMMY = "0".repeat(64);
const openActions = ["opened", "updated", "reopened"];
const names = {
  pr: "Pull request",
  issue: "Issue",
  push: "Push",
  label: "Label",
  review: "Review",
  comment: "Comment",
};

const samePull = (pull: Row<"start_requests">["pull"], event: WebhookEvent) =>
  pull?.number === event.subject?.number && pull?.repository === event.repository.id;

const providers = {
  github: {
    name: "GitHub",
    settings: githubSettings,
    event: githubEvent,
    facts: githubFacts,
    pull: "pull request",
    short: "PR",
  },
  gitlab: {
    name: "GitLab",
    settings: gitlabSettings,
    event: gitlabEvent,
    pull: "merge request",
    short: "MR",
  },
};

export function repositoryHook(kind: Row<"triggers">["kind"] | undefined): kind is EventProvider {
  return kind === "github" || kind === "gitlab";
}

export function recoveryAfterEnable(
  row: Row<"triggers">,
  now: number,
): Row<"triggers">["recovery"] {
  const recovery = row.recovery;
  if (row.on || (recovery?.restoreAt !== undefined && !recovery.restoreCompleteAddress))
    return recovery;
  return {
    ...recovery,
    since: now,
    enabledSince: now,
    pending: undefined,
    goodSince: undefined,
    restoreAt: undefined,
  };
}

export function configured(tx: ReadTx, kind: EventProvider, name: string) {
  return tx
    .table("connections")
    .find({ kind, name })
    .find((row) => row.removedAt === undefined);
}

export function repositoryTriggerSettings(
  tx: ReadTx,
  kind: EventProvider,
  raw: Record<string, unknown>,
  rules: Record<string, InputRule>,
  previousPaths?: unknown,
) {
  const { rotate = false, ...value } = raw;
  const { name, settings: schema } = providers[kind];
  const parsed = schema.safeParse(value);
  if (!parsed.success || typeof rotate !== "boolean")
    return refuse(
      "invalid",
      `Check the ${kind === "github" ? "repository" : "project path"}, ${name} connection, filters and input mappings.`,
    );
  const settings = parsed.data;
  if (!configured(tx, kind, settings.connection))
    return refuse("invalid", `Choose a saved ${name} connection.`, { field: "connection" });
  const previous = record(previousPaths);
  if (
    Object.entries(settings.paths).some(
      ([name, source]) => !Object.hasOwn(rules, name) && !(rotate && previous[name] === source),
    )
  ) {
    return refuse("invalid", "Map only inputs that belong to this pipeline.");
  }
  return ok({ settings, rotate });
}

export function active(tx: ReadTx, triggerId: TriggerId) {
  const trigger = tx.table("triggers").get(triggerId);
  if (!trigger || !repositoryHook(trigger.kind) || !trigger.on || trigger.removedAt !== undefined)
    return undefined;
  const pipeline = tx.table("pipelines").get(trigger.pipeline);
  if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, trigger.project))
    return undefined;
  return { trigger, pipeline };
}

function compareSettings(
  tx: ReadTx,
  kind: EventProvider,
  trigger: Row<"triggers">,
  delivery: RepositoryDelivery,
  saved: Row<"pipeline_versions">,
) {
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
  const sameRepository = "sameRepository" in filter && filter.sameRepository === true;
  const baseBranch =
    "baseBranch" in filter && typeof filter.baseBranch === "string" ? filter.baseBranch : undefined;
  const event = sameRepository
    ? {
        ...delivery.event,
        repository: { ...delivery.event.repository, url: `${url.origin}/${repository}` },
      }
    : delivery.event;
  return {
    credentials,
    repository,
    filter,
    paths,
    saved,
    delivery: { ...delivery, event },
    sameRepository,
    baseBranch,
  };
}

export function makeRepositoryHooks(
  { store, clock, vault, gitlab: codeHost, publicHooksAddress, hooksAddress }: Ports,
  all: () => Services,
) {
  const isOwner = (
    tx: ReadTx,
    who: Caller,
    action: "trigger.text_review" | "trigger.decide_text",
  ) =>
    !who.key &&
    (who.entry === "app" || who.entry === "public_app") &&
    accessRules.can(who, action, { owner: ownerOf(tx)?.id }) === "yes";

  async function readFacts(
    kind: EventProvider,
    credentials: Row<"connections">,
    repository: string,
    delivery: RepositoryDelivery,
    fresh: boolean,
  ) {
    const token = (() => {
      try {
        return vault?.open(credentials.sealed, credentials.id, credentials.version);
      } catch {
        return undefined;
      }
    })();
    let unavailable = false;
    let limitedUntil: number | undefined;
    const retryUnavailable = () => {
      unavailable = true;
    };

    const githubFailed = async (response?: Response, words?: string) => {
      const until = response && (await githubLimitEnd(response, clock.now(), words));
      if (until !== undefined) limitedUntil = Math.max(limitedUntil ?? 0, until);
      if (!response || until !== undefined) unavailable = true;
    };
    const facts: RepositoryFacts | undefined = !token
      ? undefined
      : kind === "github"
        ? await providers.github.facts(
            credentials.address,
            token,
            repository,
            delivery,
            githubFailed,
            fresh,
          )
        : codeHost &&
          (await gitlabFacts(
            codeHost,
            credentials.address,
            token,
            repository,
            delivery,
            retryUnavailable,
            fresh,
          ));
    return { facts, token, unavailable, limitedUntil };
  }

  const hooks = {
    saveIn(
      tx: Tx,
      kind: EventProvider,
      who: Caller,
      { id: existing, pipeline: pipelineId, on, settings: raw }: Operations["trigger.save"]["in"],
    ) {
      const { name } = providers[kind];
      if (!vault) return refuse("unavailable", "The master key is unavailable.");
      const pipeline = tx.table("pipelines").get(pipelineId);
      if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, pipeline.project))
        return refuse("not_found", "There is no such pipeline.");
      const before = existing ? tx.table("triggers").get(existing) : undefined;
      if (
        existing &&
        (!before ||
          before.kind !== kind ||
          before.pipeline !== pipelineId ||
          before.removedAt !== undefined)
      )
        return refuse("not_found", `There is no such ${name} trigger.`);
      const rules =
        tx.table("pipeline_versions").get(`${pipelineId}/${pipeline.version}`)?.compiled.pipeline
          .inputs ?? {};
      const checked = repositoryTriggerSettings(tx, kind, raw, rules, before?.settings.paths);
      if (!checked.ok) return checked;
      const { settings, rotate } = checked.value;
      const triggerId = before?.id ?? id<"trigger">().parse(clock.newId());
      const credential = rotate || !before?.httpProof ? clock.secret() : undefined;
      const version = (before?.httpProof?.version ?? 0) + 1;
      const row: Row<"triggers"> = {
        id: triggerId,
        pipeline: pipelineId,
        project: pipeline.project,
        kind,
        revision: (before?.revision ?? 0) + 1,
        on: on ?? before?.on ?? true,
        settings,
        by: before?.by ?? who.actor,
        httpProof: credential
          ? { sealed: vault.seal(credential, triggerId, version), version }
          : before?.httpProof,
        recovery:
          before?.settings.repository === settings.repository &&
          before.settings.connection === settings.connection
            ? ((on === true ? recoveryAfterEnable(before, clock.now()) : before.recovery) ?? {
                since: clock.now(),
              })
            : { since: clock.now(), gap: before?.recovery?.gap },
        githubConnected:
          !credential &&
          before?.settings.repository === settings.repository &&
          before.settings.connection === settings.connection
            ? before.githubConnected
            : undefined,
        githubDelivery:
          !credential &&
          before?.settings.repository === settings.repository &&
          before.settings.connection === settings.connection
            ? before.githubDelivery
            : undefined,
        githubRevision: (before?.githubRevision ?? 0) + 1,
      };
      if (before) tx.table("triggers").replace(before, row);
      else tx.table("triggers").add(row);
      changed(tx, clock.now(), "triggers", who.actor);
      return ok({ row, credential });
    },

    async accept(
      kind: EventProvider,
      triggerId: TriggerId,
      headers: Record<string, unknown>,
      readBody: () => Record<string, unknown> | undefined,
      proofOfDelivery:
        | ((secret: string) => boolean)
        | { current: (tx: ReadTx) => boolean; failed: boolean; rejected: boolean },
    ) {
      const fetched = typeof proofOfDelivery === "function" ? undefined : proofOfDelivery;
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
        const authentic =
          typeof proofOfDelivery === "function"
            ? proofOfDelivery(secret ?? DUMMY)
            : proofOfDelivery.current(tx);
        return authentic && secret && found ? { ...found, secret } : undefined;
      });
      if (!accepted || !vault) return undefined;
      const origin = (publicHooksAddress ? publicHooksAddress() : hooksAddress)?.replace(/\/$/, "");
      const json = readBody();
      const provider = providers[kind];
      const parsed = readEvent(kind, headers, json);
      const parsedEvent = parsed.ok && parsed.value.is === "event" ? parsed.value.event : undefined;
      const {
        deliveryId,
        repository: repoName,
        test: ping,
        edit,
        details,
      } = provider.event(headers, json, parsedEvent, accepted.trigger.settings.repository);
      if (typeof deliveryId !== "string" || !/^[\w-]{1,128}$/.test(deliveryId)) return undefined;
      const event = edit && !parsedEvent?.ownTexts.length ? undefined : parsedEvent;
      const keys = event && startKeysOf(triggerId, event);
      const receipt = await repositoryReceipt(kind, triggerId, deliveryId);
      const headKey =
        !edit && event?.kind === "pr" && openActions.includes(event.action) && event.commit
          ? await fingerprint(
              JSON.stringify([triggerId, event.repository.id, event.subject?.number, event.commit]),
            )
          : undefined;
      // Distinct PR commits can share GitHub’s update timestamp.
      const objectKey = keys?.objectVersion
        ? await fingerprint(JSON.stringify([keys.objectVersion, headKey]))
        : undefined;
      const safeEvent =
        event && json
          ? JSON.stringify({
              event: await minimize(event),
              ...details,
              headKey,
              objectKey,
              ...(edit && { textEdit: true }),
            })
          : undefined;
      const saved = store.change((tx) => {
        const found = active(tx, triggerId);
        if (
          !found ||
          found.trigger.kind !== kind ||
          found.trigger.githubRevision !== accepted.trigger.githubRevision ||
          found.pipeline.version !== accepted.pipeline.version ||
          (fetched && !fetched.current(tx)) ||
          system.standby() ||
          system.locked()
        )
          return undefined;
        const at = clock.now();
        const requests = tx.table("start_requests");
        const { trigger, pipeline } = found;
        const projectUrl = record(json?.project).web_url;
        const gitlabProject =
          kind === "gitlab" && typeof projectUrl === "string" && URL.parse(projectUrl);
        const connection =
          kind === "gitlab" &&
          typeof trigger.settings.connection === "string" &&
          configured(tx, kind, trigger.settings.connection);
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
        const previous = requests.get(receipt);
        let recovery = trigger.recovery;
        let fastChecks = recovery?.fastChecks;
        const savedNotice = recovery?.fetchedOnly;
        if (!fastChecks && savedNotice?.firstAt !== undefined)
          fastChecks = {
            firstAt: savedNotice.firstAt,
            lastAt: savedNotice.lastAt ?? savedNotice.firstAt,
          };
        const throughPublicAddress =
          !fetched && connected && (ping || parsed.ok) && (!previous || recovery?.fetchedOnly);
        const hadNotice = recovery?.fetchedOnly !== undefined;
        if (throughPublicAddress && recovery)
          recovery = { ...recovery, publicAt: at, fetchedOnly: undefined, fastChecks };
        const proofVersion = trigger.httpProof?.version;
        const provesAddress =
          kind === "github" && !fetched && origin && proofVersion !== undefined && (ping || event);
        const githubDelivery = provesAddress ? { origin, proofVersion } : trigger.githubDelivery;
        const newDelivery = !Bun.deepEquals(githubDelivery, trigger.githubDelivery);
        if (
          connected &&
          (!trigger.githubConnected || newDelivery || recovery !== trigger.recovery)
        ) {
          tx.table("triggers").replace(trigger, {
            ...trigger,
            githubConnected: true,
            githubDelivery,
            recovery,
          });
          if (!trigger.githubConnected || newDelivery || hadNotice) changed(tx, at, "triggers");
        }
        const recovered = recovery?.pending?.[receipt];
        if (fetched && !recovered) return undefined;
        if (previous) {
          if (!(recovered?.restore && previous.githubRestoreRefetch && !previous.run))
            return { receipt, fetched: false };
          requests.remove(receipt);
        }
        const testing = kind === "gitlab" && (recovery?.testUntil ?? 0) > at;
        const recoveringRestore =
          recovery?.restoreAt !== undefined &&
          (!recovery.restoreCompleteAddress ||
            (publicHooksAddress &&
              recovery.restoreCompleteAddress !== publicHooksAddress() &&
              at <
                (recovery.restoreCompleteAt ?? recovery.restoreAt) +
                  (kind === "github" ? 3 : 7) * 24 * HOUR));
        const holdAfter = trigger.settings.holdAfterMinutes ?? 60;
        const old =
          recovered && typeof holdAfter === "number" && at - recovered.at > holdAfter * 60_000;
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
          const notice = recovery.fetchedOnly;
          if (fetched)
            fastChecks = {
              firstAt: fastChecks && at < fastChecks.lastAt + HOUR ? fastChecks.firstAt : at,
              lastAt: at,
            };
          const fetchedOnly =
            fetched?.failed &&
            (recovery.publicAt === undefined || recovered.at >= recovery.publicAt)
              ? {
                  since: Math.min(recovered.at, notice?.since ?? recovered.at),
                  count: (notice?.count ?? 0) + 1,
                  rejected: notice?.rejected || fetched.rejected,
                }
              : notice;
          tx.table("triggers").replace(row, {
            ...row,
            recovery: {
              ...recovery,
              pending,
              fetched: (recovery.fetched ?? 0) + 1,
              fetchedOnly,
              fastChecks,
            },
          });
        }
        let payload: string | undefined;
        let problem: string | undefined;
        if (!ping) {
          if (edit && !event) problem = `The ${provider.pull} was edited without a new commit.`;
          else if (!safeEvent)
            problem =
              parsed.ok && parsed.value.is === "ignored"
                ? parsed.value.because
                : `${provider.name} sent an invalid webhook body.`;
          else {
            try {
              const mask = bodyMask(tx, vault, [accepted.secret]);
              const containsSecret =
                maskedBody(safeEvent, mask) !== safeEvent ||
                (kind === "gitlab" && event?.texts.some((text) => mask(text.value) !== text.value));
              if (!containsSecret) payload = safeEvent;
              else problem = "The event contains a credential and cannot be saved.";
            } catch {
              problem = "Runvo could not safely save this event.";
            }
          }
        }
        const subject = parsedEvent?.subject;
        const number = subject
          ? ` · ${subject.kind === "pr" ? provider.short : "issue"} #${subject.number}`
          : "";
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
          ...(event?.subject &&
            ["pr", "issue", "comment", "label", "review"].includes(event.kind) && {
              outsideEvent: true,
            }),
          githubRevision: trigger.githubRevision,
          githubRecoveryHold: recoveryHold,
          githubRecoveredAt:
            old && !testing && !recovered.hold && !recoveringRestore ? recovered.at : undefined,
          ...((system.pausedAt(trigger.project, at) ||
            (recovered && system.pausedAt(trigger.project, recovered.at))) && { httpPaused: true }),
        });
        tx.table("trigger_events").add({ id: receipt, payload, problem });
        if (connected && payload) noteMerge(tx, at, kind, event, json);
        tx.jobs.add({
          key: `github_dispatch:${receipt}`,
          job: { do: "github_dispatch", start: receipt },
        });
        tx.jobs.add({
          key: `github_expire:${receipt}`,
          notBefore: at + KEEP,
          job: { do: "github_expire", start: receipt },
        });
        changed(tx, at, "triggers");
        return { receipt, fetched: Boolean(fetched) };
      });
      if (saved) reached("server.http_saved");
      return saved;
    },

    async arrive(
      kind: EventProvider,
      triggerId: TriggerId,
      headers: Record<string, unknown>,
      body: Uint8Array,
      verify: (secret: string) => boolean,
    ) {
      return (
        await hooks.accept(
          kind,
          triggerId,
          headers,
          () => jsonObject(utf8(body), exactJson),
          verify,
        )
      )?.receipt;
    },

    async recover(
      kind: EventProvider,
      triggerId: TriggerId,
      headers: Record<string, unknown>,
      payload: Record<string, unknown>,
      current: (tx: ReadTx) => boolean,
      failed: boolean,
      rejected: boolean,
    ) {
      return (
        (await hooks.accept(kind, triggerId, headers, () => payload, { current, failed, rejected }))
          ?.fetched ?? false
      );
    },

    async "trigger.text_review"(
      who: Caller,
      { id, refresh }: Operations["trigger.text_review"]["in"],
    ): Promise<Result<TextReview>> {
      const review = await hooks.evaluate(id, { who, refresh });
      return review && review.ok && review.value
        ? ok(review.value)
        : review && !review.ok
          ? review
          : refuse("not_found", "This event no longer waits for an answer.");
    },

    async "trigger.decide_text"(
      who: Caller,
      { id, basis }: Operations["trigger.decide_text"]["in"],
    ): Promise<Result<null>> {
      if (basis !== undefined) {
        const review = await hooks.evaluate(id, { who, basis });
        if (review && !review.ok) return review;
        if (!review) return refuse("not_found", "This event no longer waits for an answer.");
        return review.value
          ? refuse("changed_meanwhile", review.value.reason ?? "The event changed. Read it again.")
          : ok(null);
      }
      return store.change((tx) => {
        if (!isOwner(tx, who, "trigger.decide_text"))
          return refuse("not_allowed", "Answer this event in the app.");
        const row = tx.table("start_requests").get(id);
        const event = tx.table("trigger_events").get(id);
        if (!row || !event?.payload || !openTextReview(tx, row, clock.now()))
          return refuse("not_found", "This event no longer waits for an answer.");
        const delivery: RepositoryDelivery = JSON.parse(event.payload);
        if (row.state === "checking") {
          tx.table("start_requests").replace(row, {
            ...row,
            checkStopping: true,
            textReview: undefined,
            textConfirmed: undefined,
            problem: "Discarded.",
          });
          tx.jobs.add({ key: `check_start:${id}`, job: { do: "check_start", start: id } });
        } else
          tx.table("start_requests").replace(row, {
            ...row,
            state: "refused",
            reason: undefined,
            problem: "Discarded.",
            textReview: undefined,
          });
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          action: "trigger.decide_text",
          about: row.outside
            ? `Discard: ${originalOf(delivery.event)}`
            : originalOf(delivery.event),
          allowed: true,
        });
        changed(tx, clock.now(), "triggers", who.actor);
        return ok(null);
      });
    },

    async recheckTextStart(start: string): Promise<Result<{ limitedUntil?: number }>> {
      const loaded = store.read((tx) => {
        const row = tx.table("start_requests").get(start);
        const found = row?.httpTrigger && active(tx, row.httpTrigger);
        const payload = tx.table("trigger_events").get(start)?.payload;
        if (
          !row?.textConfirmed ||
          !found ||
          !payload ||
          (!row.outsideAgain && found.pipeline.version !== row.version)
        )
          return undefined;
        const saved = tx.table("pipeline_versions").get(`${row.pipeline}/${row.version}`);
        if (!saved) return undefined;
        const delivery: RepositoryDelivery = JSON.parse(payload);
        const details = compareSettings(tx, providerOfStart(start), found.trigger, delivery, saved);
        return (
          details && {
            ...details,
            expected: row.textConfirmed,
            project: found.trigger.project,
            triggerChanged: !!row.outside && row.githubRevision !== found.trigger.githubRevision,
          }
        );
      });
      if (!loaded)
        return refuse(
          "changed_meanwhile",
          "The pipeline or connection changed during the code check.",
        );
      const kind = providerOfStart(start);
      const { credentials, repository, delivery, expected } = loaded;
      const { facts, unavailable, limitedUntil } = await readFacts(
        kind,
        credentials,
        repository,
        delivery,
        true,
      );
      if (limitedUntil !== undefined) return ok({ limitedUntil });
      if (unavailable || !facts)
        return refuse(
          "unavailable",
          `Runvo could not verify the event with ${providerName(kind)}. Try again.`,
        );
      const snapshot = await textSnapshot(facts, await reviewVersions(delivery.event, facts));
      if (loaded.triggerChanged) {
        const event = {
          ...delivery.event,
          texts: facts.texts,
          branch:
            delivery.event.subject?.kind === "pr"
              ? facts.branch
              : (delivery.event.branch ?? facts.branch),
          sender: facts.sender ?? delivery.event.sender,
        };
        if (
          !matches({ ...loaded.filter, repositories: [event.repository.id] }, event, facts.branch)
        )
          return refuse("not_allowed", "The event no longer matches the trigger filters.");
        return refuse(
          "changed_meanwhile",
          "The trigger changed during the code check. Read it again.",
        );
      }
      return store.read((tx) => {
        const footer = tx.table("projects").get(loaded.project)?.footer;
        const posting = postingRules(
          { ...delivery.event, texts: facts.texts },
          { footers: footer ? [footer] : [] },
        );
        if (posting.is === "ignore") return refuse("not_allowed", posting.because);
        const connection = configured(tx, kind, credentials.name);
        return connection?.on &&
          expected.snapshot === JSON.stringify([connection.id, connection.version, snapshot])
          ? ok({})
          : refuse("changed_meanwhile", "The event changed during the code check. Read it again.");
      });
    },

    async dispatch(start: string) {
      await hooks.evaluate(start);
    },

    async evaluate(
      start: string,
      review?: { who: Caller; basis?: string; refresh?: boolean },
    ): Promise<Result<TextReview | null> | undefined> {
      const services = all();
      if (services.system.standby() || services.system.locked())
        return refuse("paused", "Runvo is unavailable right now.");
      const reviewing =
        review && (review.basis === undefined ? "trigger.text_review" : "trigger.decide_text");
      if (review && reviewing && !store.read((tx) => isOwner(tx, review.who, reviewing)))
        return refuse("not_allowed", "Open the Inbox in the app.");
      if (review && !vault) return refuse("unavailable", "The master key is unavailable.");
      const now = clock.now();
      const loaded = store.change((tx) => {
        const row = tx.table("start_requests").get(start);
        if (
          !row?.httpTrigger ||
          !row.githubEvent ||
          (review ? !openTextReview(tx, row, now) : row.state !== "pending")
        )
          return undefined;
        const found = active(tx, row.httpTrigger);
        const event = tx.table("trigger_events").get(start);
        const saved = tx
          .table("pipeline_versions")
          .get(
            `${row.pipeline}/${(review && !row.outsideAgain && found?.pipeline.version) || row.version}`,
          );
        const finish = (patch: Partial<Row<"start_requests">>) => {
          if (review)
            return refuse(
              "unavailable",
              patch.problem ?? patch.reason ?? "This event cannot start.",
            );
          tx.table("start_requests").replace(row, { ...row, ...patch });
          changed(tx, now, "triggers");
          return undefined;
        };
        const kind = providerOfStart(start);
        const provider = providers[kind];
        if (
          !found ||
          found.trigger.kind !== kind ||
          !saved ||
          (!review && !row.githubTapped && found.trigger.githubRevision !== row.githubRevision)
        )
          return finish({
            state: "refused",
            problem: `The ${provider.name} trigger or pipeline is unavailable.`,
          });
        if (!event || row.at + KEEP <= now)
          return finish({
            state: "refused",
            problem: `The ${providerName(providerOfStart(start))} event expired.`,
          });
        if (row.githubEvent === "Connection test") {
          tx.table("triggers").replace(found.trigger, { ...found.trigger, githubConnected: true });
          return finish({ state: "skipped", problem: "Connected." });
        }
        if (!event.payload)
          return finish({
            state: "skipped",
            problem: event.problem ?? "There is no event to start from.",
          });
        const delivery: RepositoryDelivery = JSON.parse(event.payload);
        if (review && row.state === "checking" && row.reason === GITHUB_LIMIT)
          return ok({
            ...reviewSummary(row, found.pipeline),
            repository: delivery.event.repository.url,
            original: originalOf(delivery.event),
            pipelineVersion: saved.version,
            texts: [],
          });
        const details = compareSettings(tx, kind, found.trigger, delivery, saved);
        if (!details)
          return finish({
            state: "held",
            reason: `Check the ${kind === "gitlab" ? "project path" : "repository"} and ${provider.name} connection.`,
            ...(kind === "gitlab" && { githubPaused: true }),
          });
        const { commentBeginsWith: _comment, branches, ...filter } = details.filter;
        const { event: incoming } = delivery;
        const related =
          !review && incoming.kind === "pr" && !delivery.textEdit
            ? tx
                .table("start_requests")
                .find({ httpTrigger: row.httpTrigger })
                .filter((other) => samePull(other.pull, incoming))
            : [];
        const checksPush =
          incoming.action === "updated" &&
          related.some(
            (other) => other.outside && (other.state === "held" || other.state === "checking"),
          );
        if (
          !checksPush &&
          !matches(
            {
              ...filter,
              repositories: [incoming.repository.id],
              ...(!incoming.needsBranch && { branches }),
            },
            incoming,
          )
        ) {
          return finish({
            state: "skipped",
            problem: "The event did not match the trigger filters.",
          });
        }
        const paused =
          !row.githubTapped &&
          (row.httpPaused ||
            services.system.pausedAt(found.trigger.project, row.at) ||
            services.system.pausedAt(found.trigger.project, now));
        if (paused && !review && !checksPush)
          return finish({ state: "held", reason: "Runvo was paused.", githubPaused: true });
        if (row.githubRecoveryHold && !row.githubTapped && !review && !checksPush)
          return finish({ state: "held", reason: row.githubRecoveryHold, githubPaused: true });
        const previous =
          review && row.outsideAgain ? tx.table("runs").get(row.outsideAgain.run) : undefined;
        return {
          ...details,
          kind,
          provider,
          row,
          paused,
          revision: found.trigger.githubRevision,
          restartInputs: previous?.facts.inputs,
          seenPushes: new Set(related.filter(({ pull }) => pull?.push).map(({ id }) => id)),
        };
      });
      if (!loaded || !vault) return undefined;
      if ("ok" in loaded) return loaded;
      const {
        row,
        kind,
        provider,
        credentials,
        repository,
        delivery,
        filter,
        paths,
        revision,
        sameRepository,
        baseBranch,
      } = loaded;
      const event = delivery.event;
      const push = event.kind === "pr" && event.action === "updated" && !delivery.textEdit;
      const prComment = event.kind === "comment" && event.subject?.kind === "pr";
      const gitlab = kind === "gitlab";
      const mergeRequest = event.subject?.kind === "pr";
      const exact = await readFacts(kind, credentials, repository, delivery, !!review);
      const textMismatch =
        !review &&
        exact.facts !== undefined &&
        exact.facts.texts.length !== event.texts.length &&
        (!mergeRequest || exact.facts.sourceRepositoryId === event.repository.id);
      const missingEditor =
        !review &&
        exact.facts?.texts.some((item) => exact.facts?.lastEditors[item.name] === undefined);
      const stale = textMismatch || missingEditor;
      const fetched =
        stale && !exact.unavailable
          ? await readFacts(kind, credentials, repository, delivery, true)
          : exact;
      const { facts, token, unavailable, limitedUntil } = fetched;
      const liveHead = ((review || stale) && mergeRequest) || prComment || (gitlab && mergeRequest);
      const branch = liveHead ? facts?.branch : (event.branch ?? facts?.branch);
      const commit = liveHead ? facts?.resolvedCommit : (event.commit ?? facts?.resolvedCommit);
      const versions = facts ? await reviewVersions(event, facts) : new Map<never, never>();
      const snapshot = review && facts ? await textSnapshot(facts, versions) : undefined;
      const verified: WebhookEvent | undefined = facts && {
        ...event,
        texts: facts.texts,
        ...((prComment || ((review || stale) && mergeRequest)) && { branch, commit }),
        ...(gitlab && {
          branch,
          commit,
          sender: facts.sender ?? event.sender,
          subject: event.subject && { ...event.subject, url: facts.subjectUrl },
        }),
      };
      const inputs = verified && inputsOf(paths, verified, facts?.branch);
      const reviewedInputs =
        review && inputs
          ? pipelineText.inputs(
              loaded.saved.compiled.pipeline,
              loaded.restartInputs ?? inputs.values,
            )
          : undefined;
      const hosts = review
        ? Object.fromEntries(
            loaded.saved.compiled.steps.flatMap(({ step }) =>
              step.type === "script" ? [[step.id, step.network ?? []]] : [],
            ),
          )
        : undefined;
      const settingsBasis =
        reviewedInputs?.ok &&
        (await fingerprint(JSON.stringify([paths, filter, reviewedInputs.value, hosts])));
      const pull = mergeRequest &&
        event.subject &&
        facts?.resolvedCommit && {
          repository: event.repository.id,
          number: event.subject.number,
          commit: facts.resolvedCommit,
          fork: facts.sourceRepositoryId !== event.repository.id,
          ...(push && { push: true as const }),
          ...(event.kind === "pr" && !delivery.textEdit && { deliveryCommit: event.commit }),
        };
      const headKey =
        (!review && !stale ? delivery.headKey : undefined) ??
        (!delivery.textEdit &&
        (gitlab || review || stale) &&
        event.kind === "pr" &&
        openActions.includes(event.action) &&
        commit
          ? await fingerprint(
              JSON.stringify([row.httpTrigger, event.repository.id, event.subject?.number, commit]),
            )
          : undefined);
      const reviewed = snapshot && JSON.stringify([credentials.id, credentials.version, snapshot]);
      const branchKey =
        branch &&
        (await fingerprint(
          JSON.stringify([
            ...(gitlab ? [kind] : []),
            credentials.address,
            event.repository.id,
            branch,
          ]),
        ));
      const dispatched = store.change((tx) => {
        const current = tx.table("start_requests").get(start);
        if (
          !current?.httpTrigger ||
          (review ? !openTextReview(tx, current, clock.now()) : current.state !== "pending")
        )
          return false;
        const found = active(tx, current.httpTrigger);
        const now = clock.now();
        const original = originalOf(event);
        const card = (reason?: string): TextReview => ({
          ...reviewSummary(current, found?.pipeline ?? { name: "Pipeline" }),
          repository: event.repository.url,
          pipelineVersion: loaded.saved.version,
          ...(current.outside && { outsideReason: current.outside.reason, hosts }),
          commit: commit ?? current.pull?.commit ?? current.commit,
          original,
          reason,
          texts: [],
        });

        const finish = (patch: Partial<Row<"start_requests">>) => {
          if (review) return ok(card(patch.problem ?? patch.reason));
          tx.table("start_requests").replace(current, {
            ...current,
            githubPaused: undefined,
            ...(push && pull && { pull }),
            ...("reason" in patch && patch.reason !== current.reason && { reasonSince: now }),
            ...patch,
          });
          changed(tx, now, "triggers");
          return true;
        };
        if (review && reviewing && !isOwner(tx, review.who, reviewing))
          return refuse("not_allowed", "Answer this event in the app.");
        if (
          review &&
          current.state === "checking" &&
          (current.textConfirmed || current.reason === GITHUB_LIMIT)
        )
          return ok(card(current.reason ?? "Runvo is checking the repository."));
        if (current.at + KEEP <= now)
          return finish({ state: "refused", problem: "This event expired." });
        if (
          !found ||
          found.trigger.kind !== kind ||
          (review && !current.outsideAgain && found.pipeline.version !== loaded.saved.version) ||
          services.system.standby() ||
          services.system.locked() ||
          found.trigger.githubRevision !== revision
        )
          return finish({
            state: "refused",
            problem: `The ${provider.name} trigger changed or is unavailable.`,
          });
        const connection = configured(tx, kind, credentials.name);
        if (
          !connection?.on ||
          connection.id !== credentials.id ||
          connection.version !== credentials.version
        )
          return finish({
            state: "held",
            reason: `The ${provider.name} connection changed.`,
            ...(gitlab && { githubPaused: true }),
          });
        const requests = tx.table("start_requests");
        if (!review && pull && push) {
          for (const other of requests.find({ httpTrigger: current.httpTrigger })) {
            const head = other.pull;
            if (
              other.id === start ||
              !other.outside ||
              head?.number !== pull.number ||
              head.repository !== pull.repository
            )
              continue;
            const olderDelivery =
              !other.outsideAgain &&
              !other.outsideApproved &&
              head.deliveryCommit &&
              head.deliveryCommit !== pull.commit;
            if (head.commit === pull.commit && !olderDelivery) continue;
            if (other.state === "held")
              requests.replace(other, {
                ...other,
                state: "refused",
                reason: undefined,
                problem: "A newer push replaced this event.",
              });
            if (other.state === "checking") {
              requests.replace(other, {
                ...other,
                checkStopping: true,
                problem: "A newer push replaced this event.",
              });
              tx.jobs.add({
                key: `check_start:${other.id}`,
                job: { do: "check_start", start: other.id },
              });
            }
          }
        }
        const retry = (reason: string) => {
          if (review)
            return finish({
              reason: unavailable ? `Runvo could not reach ${provider.name}. Try again.` : reason,
            });
          if (loaded.paused)
            return finish({ state: "held", reason: "Runvo was paused.", githubPaused: true });
          if (unavailable && !current.githubRetried && !current.githubTapped) {
            tx.jobs.add({
              key: `github_retry:${start}`,
              notBefore: now + 10_000,
              job: { do: "github_dispatch", start },
            });
            return finish({ githubRetried: true, reason });
          }
          return finish({ state: "held", reason, githubPaused: true });
        };
        if (limitedUntil !== undefined && review)
          return finish({ reason: "GitHub’s request limit is reached. Try again later." });
        if (limitedUntil !== undefined && !loaded.paused) {
          tx.jobs.add({
            key: `github_retry:${start}`,
            notBefore: limitedUntil,
            job: { do: "github_dispatch", start },
          });
          return finish({ reason: GITHUB_LIMIT });
        }
        const textNotVerified = `${provider.name} did not verify the text in this delivery.`;
        const editorNotVerified = `${provider.name} did not identify the last editor.`;
        const deliveryProblem = textMismatch ? textNotVerified : editorNotVerified;
        if (!facts || !verified || !inputs || (textMismatch && exact === fetched))
          return retry(
            stale
              ? deliveryProblem
              : `${provider.name} did not verify this ${gitlab ? "project" : "repository"}.`,
          );
        if (!review && unavailable && !current.githubRetried && !current.githubTapped)
          return retry(`Runvo could not reach ${provider.name}. Try again.`);
        if (
          !review &&
          !stale &&
          gitlab &&
          prComment &&
          facts.sourceRepositoryId === event.repository.id
        ) {
          if (!commit) return retry("GitLab did not verify the merge request’s commit.");
          if (delivery.verifiedCommit && delivery.verifiedCommit !== commit)
            return finish({
              state: "held",
              reason: "The merge request moved after this comment’s commit was verified.",
            });
          const savedEvent = tx.table("trigger_events").get(start);
          if (savedEvent && !delivery.verifiedCommit)
            tx.table("trigger_events").replace(savedEvent, {
              ...savedEvent,
              payload: JSON.stringify({ ...delivery, verifiedCommit: commit }),
            });
        }
        if (facts.identity === undefined)
          return retry(`${provider.name} did not identify the connected account.`);
        if (kind === "github" && mergeRequest && (sameRepository || baseBranch)) {
          if (!facts.sourceRepositoryId || (baseBranch && !facts.baseBranch))
            return retry("GitHub did not verify the pull request repository and target branch.");
          if (sameRepository && facts.sourceRepositoryId !== event.repository.id)
            return finish({
              state: "refused",
              problem: "Pull requests from forks are not supported by this trigger.",
            });
          if (baseBranch && facts.baseBranch !== baseBranch)
            return finish({
              state: "skipped",
              problem: "The pull request targets another branch.",
            });
        }
        if (!review && unavailable)
          return retry(`Runvo could not reach ${provider.name}. Try again.`);
        if (gitlab && mergeRequest && !branch && !(review && current.outside))
          return retry("GitLab did not verify the merge request’s branch.");
        if (
          !review &&
          !stale &&
          gitlab &&
          event.kind === "pr" &&
          facts.sourceRepositoryId === event.repository.id &&
          openActions.includes(event.action) &&
          (!commit || (event.commit && event.commit !== commit))
        )
          return retry("GitLab did not verify the merge request’s commit.");
        if (!matches({ ...filter, repositories: [event.repository.id] }, verified, facts.branch))
          return finish({
            state: "skipped",
            problem: "The event did not match the trigger filters.",
          });
        if (!review && current.githubRecoveryHold && !current.githubTapped)
          return finish({ state: "held", reason: current.githubRecoveryHold, githubPaused: true });
        if (!review && loaded.paused)
          return finish({ state: "held", reason: "Runvo was paused.", githubPaused: true });
        const { objectKey } = delivery;
        const claimed = (other: Row<"start_requests">) =>
          other.id !== start &&
          (other.state === "started" ||
            (other.state === "checking" && (other.textConfirmed || !isTextReview(other))));
        if (
          !current.outsideAgain &&
          ((headKey && requests.find({ githubHead: headKey }).some(claimed)) ||
            (objectKey && requests.find({ githubObject: objectKey }).some(claimed)))
        ) {
          return finish({
            state: "skipped",
            problem: `This ${provider.pull} commit or event already started or is being checked.`,
          });
        }
        const project = found.trigger.project;
        const footer = tx.table("projects").get(project)?.footer;
        const address = new URL(credentials.address);
        const toolIds = tx
          .table("tool_accounts")
          .find()
          .filter((account) =>
            gitlab
              ? account.id.startsWith("glab/") && (account.host ?? "gitlab.com") === address.host
              : account.id.startsWith("gh/") && (account.host ?? "github.com") === address.hostname,
          )
          .map((account) => Number(account.id.split("/").at(-1)));
        const bots = new Set(
          facts.authors.filter((answer) => answer.permission === "bot").map((answer) => answer.id),
        );
        if (event.sender.bot) bots.add(event.sender.id);
        const shared = [...new Set([...toolIds, facts.identity])];
        const starts =
          row.githubTapped && !review
            ? 0
            : branchKey
              ? tx
                  .table("start_requests")
                  .find({ githubBranch: branchKey })
                  .filter(
                    (item) =>
                      item.id !== start &&
                      !item.githubTapped &&
                      !isTextReview(item) &&
                      (item.state === "checking" ||
                        (item.state === "started" && (item.githubAdmittedAt ?? 0) > now - HOUR)),
                  ).length
              : undefined;
        const accounts = {
          shared: shared.filter((id) => !bots.has(id)),
          ignored: shared.filter((id) => bots.has(id)),
          footers: footer ? [footer] : [],
          mappedTexts: inputs.texts,
          startsInLastHour: starts,
        };
        const isShared = (item: WebhookEvent["texts"][number]) => {
          const editor = facts.lastEditors[item.name];
          return (
            accounts.shared.includes(item.authorId) ||
            (typeof editor === "number" && accounts.shared.includes(editor))
          );
        };
        const confirmed: ConfirmedTexts = {
          provider: kind,
          repositoryId: event.repository.id,
          deliveryId: event.deliveryId,
          texts: verified.texts.filter((item) => {
            const version = versions.get(item.name);
            return (
              version &&
              tx.table("confirmed_texts").get(`${project}/${version.scope}`)?.fingerprint ===
                version.fingerprint
            );
          }),
        };
        const postingAccounts = { ...accounts, lastEditors: facts.lastEditors };
        const posting = postingRules({ ...verified, branch }, postingAccounts, confirmed);
        if (posting.is === "ignore") {
          if (!review || review.basis !== undefined) {
            if (current.state === "checking") {
              requests.replace(current, {
                ...current,
                checkStopping: true,
                textReview: undefined,
                problem: posting.because,
              });
              tx.jobs.add({ key: `check_start:${start}`, job: { do: "check_start", start } });
            } else
              requests.replace(current, {
                ...current,
                state: "skipped",
                textReview: undefined,
                reason: posting.because,
              });
            changed(tx, now, "triggers");
          }
          return review ? refuse("not_allowed", posting.because) : true;
        }
        const asking =
          posting.is === "wait" &&
          posting.because === confirmPostingText &&
          (posting.texts.some(isShared) ||
            (event.kind === "label" && accounts.shared.includes(verified.sender.id)));

        const shown = asking ? posting.texts : [];
        const proposed = {
          ...confirmed,
          texts: [...confirmed.texts, ...shown.filter(isShared)],
        };
        const afterTap = { ...accounts, confirmedLabel: event.kind === "label" };
        const decision = asking
          ? postingRules(
              { ...verified, branch },
              { ...afterTap, lastEditors: facts.lastEditors },
              proposed,
            )
          : posting;
        const answer = originOf(
          { ...verified, branch },
          {
            ...facts,
            checkout: "none",
            posting: {
              accounts: asking ? afterTap : accounts,
              confirmed: asking ? proposed : confirmed,
            },
          },
        );
        const trust = trustRules.of(answer.origin);
        const workspace = loaded.saved.compiled.pipeline.workspace;
        const problem =
          (unavailable && review && `Runvo could not reach ${provider.name}. Try again.`) ||
          (mergeRequest &&
            facts.sourceRepositoryId !== event.repository.id &&
            (facts.sourceRepositoryId === undefined
              ? `${provider.name} did not verify the ${provider.pull}’s source ${gitlab ? "project" : "repository"}.`
              : `This ${provider.pull} is from a fork.`)) ||
          (facts.texts.some((item) => facts.lastEditors[item.name] === undefined) &&
            editorNotVerified) ||
          (gitlab &&
            facts.authors.some((author) => author.permission === "unknown") &&
            "GitLab did not verify an author’s project access.") ||
          ((answer.needsCommit || (review && mergeRequest && !commit)) &&
            `${provider.name} did not verify the ${provider.pull}’s commit.`) ||
          (trust.trust !== "trusted" && trust.because) ||
          (facts.confidential &&
            inputs.texts.length > 0 &&
            "Confidential text cannot be mapped to pipeline inputs.") ||
          (workspace &&
            !answer.commit &&
            workspace.ref.includes("${{") &&
            "This event needs a fixed workspace ref.") ||
          ((review
            ? services.system.pausedAt(project, now)
            : !row.githubTapped && (loaded.paused || services.system.pausedAt(project, now))) &&
            "Runvo was paused.") ||
          (decision.is === "wait" && decision.because) ||
          undefined;
        const fork =
          mergeRequest &&
          facts.sourceRepositoryId !== undefined &&
          facts.sourceRepositoryId !== event.repository.id;
        const trustedRepo = isTrustedRepo(
          tx.table("settings").get(trustedReposKey(project))?.value,
          event.repository.url,
          { ...current, githubRepositoryId: event.repository.id },
        );
        const outsideReason =
          current.outside?.reason ??
          (!unavailable &&
            (fork
              ? `This ${provider.pull} is from a fork.`
              : trust.trust !== "trusted"
                ? trust.because
                : workspace && !trustedRepo
                  ? "The repository isn't on the project's trusted list."
                  : undefined));
        if (!review && current.outsideEvent && outsideReason && (fork || facts.texts.length > 0)) {
          if (
            pull &&
            event.kind === "pr" &&
            event.commit &&
            !delivery.textEdit &&
            requests.find({ httpTrigger: current.httpTrigger }).some((other) => {
              const head = other.pull;
              return (
                other.id !== start &&
                head?.push &&
                samePull(head, event) &&
                head.commit !== event.commit &&
                (head.commit === pull.commit || !loaded.seenPushes.has(other.id))
              );
            })
          ) {
            return finish({ state: "refused", problem: "A newer push replaced this event." });
          }
          const reason = missingEditor ? editorNotVerified : outsideReason;
          return finish({
            state: "held",
            reason,
            pull: pull || undefined,
            ...outsideHold(tx, current, now, reason),
          });
        }
        if (!review && stale && !asking) return retry(deliveryProblem);
        if (
          !review &&
          delivery.textEdit &&
          (!asking ||
            !Object.values(paths).some((path) => path === "pr.title" || path === "pr.body"))
        )
          return finish({
            state: "skipped",
            problem: `The ${provider.pull} was edited without a new commit.`,
          });
        if (review && reviewedInputs && outsideReason && current.outsideEvent) {
          const target = current.outsideAgain;
          const parent = target && tx.table("runs").get(target.run);
          const validated = reviewedInputs;
          const config = validated.ok
            ? resolveWorkspace(loaded.saved.compiled, validated.value)
            : undefined;
          const ref = answer.commit ?? (config?.ok ? config.value?.ref : undefined);
          const checkKey = JSON.stringify([
            loaded.saved.version,
            revision,
            credentials.id,
            credentials.version,
            event.repository.url,
            ref,
          ]);
          const values = validated.ok ? validated.value : undefined;
          const checkedCommit =
            (!mergeRequest && target?.commit) ||
            (ref && isCommitSha(ref)
              ? ref
              : current.textCheck?.key === checkKey
                ? current.textCheck?.commit
                : undefined);
          const exactCommit = mergeRequest ? answer.commit : (checkedCommit ?? target?.commit);
          const pullRef =
            mergeRequest && event.subject
              ? `refs/${gitlab ? "merge-requests" : "pull"}/${event.subject.number}/head`
              : undefined;
          const allowed = policyRules.check(loaded.saved.compiled, {
            project,
            trust: "untrusted",
            images: Object.keys(loaded.saved.images),
          });
          const blocked = allowed.ok ? undefined : allowed.problems[0]?.text;
          const repo = parseRepoUrl(event.repository.url);
          const listed =
            repo.ok &&
            isTrustedRepo(
              tx.table("settings").get(trustedReposKey(project))?.value,
              repo.value.url,
              { ...current, githubRepositoryId: event.repository.id },
            );
          const connectionName =
            workspace?.connection === "public" ? undefined : workspace?.connection;
          const checkout =
            connectionName && repo.ok
              ? services.connections.forCheckout(tx, connectionName, new URL(repo.value.url).origin)
              : undefined;
          const checkoutPin = checkout?.ok ? checkout.value : undefined;
          const complete =
            facts.texts.some(({ name }) => name === "title") &&
            (event.kind !== "comment" || facts.texts.some(({ name }) => name === "comment"));
          let reason =
            (unavailable && `Runvo could not reach ${provider.name}. Try again.`) ||
            (!complete && textNotVerified) ||
            (mergeRequest &&
              (!answer.commit || facts.sourceRepositoryId === undefined) &&
              `${provider.name} did not verify the ${provider.pull} commit and source.`) ||
            (gitlab &&
              mergeRequest &&
              !branch &&
              "GitLab did not verify the merge request’s branch.") ||
            (facts.confidential &&
              (target || inputs.texts.length > 0) &&
              "Confidential text cannot be mapped to pipeline inputs.") ||
            (!validated.ok && validated.problems[0]?.text) ||
            (config && !config.ok && config.problems[0]?.text) ||
            (workspace &&
              (!repo.ok || (config?.ok && config.value?.repo !== repo.value.url)) &&
              `The workspace repository must match the ${provider.name} trigger repository.`) ||
            (workspace &&
              fork &&
              !listed &&
              "The repository isn't on the project's trusted list.") ||
            (checkout && !checkout.ok && checkout.problems[0]?.text) ||
            (target &&
              (!parent ||
                (target.commit !== exactCommit && (mergeRequest || exactCommit !== undefined))) &&
              "The original commit is no longer the current commit.") ||
            (target &&
              parent?.facts.basis !== target.basis &&
              "The run changed. Request a restart again.") ||
            undefined;
          const identify = (id: number) => `${facts.names.get(id) ?? "Account"} (#${id})`;
          let texts = facts.texts.map((item) => {
            const editor = facts.lastEditors[item.name];
            return {
              name: item.name,
              value: item.value,
              author: identify(item.authorId),
              editor: editor === null ? null : editor === undefined ? "Unknown" : identify(editor),
            };
          });
          let showInputs = !(facts.confidential && (target || inputs.texts.length > 0));
          try {
            const mask = bodyMask(tx, vault, token ? [token] : []);
            if (
              mask(original) !== original ||
              texts.some(({ value, author, editor }) =>
                [value, author, editor ?? ""].some((text) => mask(text) !== text),
              ) ||
              Object.values(values ?? {}).some((value) => mask(String(value)) !== String(value))
            ) {
              reason = "This event contains a credential.";
              texts = [];
              showInputs = false;
            }
          } catch {
            reason = "Runvo could not safely read this event.";
            texts = [];
            showInputs = false;
          }
          const outside = current.outside ?? { reason: outsideReason };
          if (!current.outside) {
            requests.replace(current, {
              ...current,
              ...outsideHold(tx, current, now, outsideReason),
              reason: outsideReason,
              pull: pull || undefined,
            });
            changed(tx, now, "triggers");
            return ok({
              ...card("Read this outside event again."),
              outside: true as const,
              fork,
              texts,
            });
          }
          if (!blocked && !reason && workspace && !exactCommit && ref && repo.ok) {
            reason = "Runvo is checking the repository.";
            if (
              current.state !== "checking" &&
              (current.textCheck?.key !== checkKey || review.refresh)
            ) {
              requests.replace(current, {
                ...current,
                state: "checking",
                untapped: undefined,
                version: loaded.saved.version,
                reason,
                reasonSince: now,
                problem: undefined,
                repo: repo.value.url,
                ref,
                githubRepositoryId: event.repository.id,
                githubRevision: revision,
                connection: connectionName,
                connectionId: checkoutPin?.id,
                connectionVersion: checkoutPin?.version,
                textCheck: { key: checkKey },
                checkRound: (current.checkRound ?? 0) + 1,
                commit: undefined,
                checkStep: undefined,
                checkTry: undefined,
                checkExecution: undefined,
                checkAdmitted: undefined,
              });
              tx.jobs.add({ key: `check_start:${start}`, job: { do: "check_start", start } });
              changed(tx, now, "triggers");
            } else if (current.state !== "checking")
              reason = current.reason ?? "The commit could not be checked.";
          }
          const basis =
            !reason &&
            !blocked &&
            reviewed &&
            settingsBasis &&
            JSON.stringify([
              start,
              loaded.saved.version,
              revision,
              reviewed,
              settingsBasis,
              exactCommit,
              ref,
              checkoutPin?.id,
              checkoutPin?.version,
            ]);
          if (!basis || review.basis !== basis || !values) {
            return ok({
              ...card(
                reason ??
                  (review.basis !== undefined && basis
                    ? "The event changed. Read it again."
                    : outside.reason),
              ),
              outside: true as const,
              fork,
              blocked,
              commit: exactCommit,
              texts,
              ...(showInputs && { inputs: values }),
              hosts,
              ...(basis && { basis }),
            });
          }
          const audit = () =>
            tx.table("audit").add({
              id: clock.newId(),
              at: now,
              by: review.who.actor,
              entry: review.who.entry,
              action: "trigger.decide_text",
              about: `Run it: ${original}`,
              allowed: true,
            });
          if (target && (target.button || target.step) && parent) {
            const result = services.runs.repeatOutside(tx, parent, target, review.who.actor);
            if (!result.ok) return result;
            requests.replace(current, {
              ...current,
              state: "started",
              run: parent.id,
              textReview: undefined,
            });
            audit();
            changed(tx, now, "triggers");
            return true;
          }
          const admitted = {
            ...current,
            state: "pending" as const,
            version: loaded.saved.version,
            ...(target && !target.step && !target.button && { restartOf: target.run }),
            outsideApproved: true as const,
            githubTapped: true as const,
            githubRevision: revision,
            githubHead: headKey,
            githubObject: objectKey,
            githubPaused: undefined,
            reason: undefined,
            problem: undefined,
            origin: {
              ...answer.origin,
              ...(trust.trust === "trusted" && {
                code: { repositoryListed: listed, sameRepository: !fork, onBranch: false },
              }),
            },
            pull: pull || undefined,
            pullRef: workspace ? pullRef : undefined,
            textCheck: undefined,
            connection: undefined,
            connectionId: undefined,
            connectionVersion: undefined,
            checkRound: (current.checkRound ?? 0) + 1,
            checkStep: undefined,
            checkTry: undefined,
            checkPublished: undefined,
            checkExecution: undefined,
            checkAdmitted: undefined,
            checkoutFile: undefined,
            commit: workspace ? undefined : exactCommit,
            textConfirmed: workspace
              ? {
                  snapshot: reviewed,
                  texts: [],
                  ref: exactCommit && ref ? { key: checkKey, commit: exactCommit } : undefined,
                }
              : undefined,
          };
          requests.replace(current, admitted);
          const result = startRun(
            tx,
            clock,
            services,
            {
              ...admitted,
              inputs: values,
              tapped: true,
              ...(workspace && {
                eventCheckout: {
                  repo: event.repository.url,
                  commit:
                    pullRef || (!target && ref && !isCommitSha(ref)) ? undefined : exactCommit,
                  repositoryId: event.repository.id,
                },
              }),
            },
            admitted.version,
            target ? undefined : admitted.version,
          );
          if (!result.ok) {
            const latest = requests.get(start);
            if (latest?.state === "pending") requests.replace(latest, current);
            return result;
          }
          audit();
          changed(tx, now, "triggers");
          return true;
        }
        const candidate = asking || !!review;
        let reason = problem;
        let display = shown;
        const validated = candidate
          ? pipelineText.inputs(loaded.saved.compiled.pipeline, inputs.values)
          : undefined;
        if (!reason && validated && !validated.ok)
          reason = validated.problems[0]?.text ?? "Check the pipeline inputs.";
        if (review && !reason && !shown.length)
          reason = "No shared-account text needs confirmation for this event.";
        try {
          const mask = bodyMask(tx, vault, token ? [token] : []);
          if (
            candidate &&
            (mask(original) !== original || shown.some(({ value }) => mask(value) !== value))
          ) {
            reason = "This event contains a credential.";
            display = [];
          } else if (
            Object.values(inputs.values).some((value) => mask(String(value)) !== String(value))
          ) {
            reason = "A mapped input contains a credential.";
          }
        } catch {
          reason = "Runvo could not safely read this event.";
          display = [];
        }
        let checkedCommit: string | undefined;
        let checkedRef: { key: string; commit: string } | undefined;
        if (validated?.ok && !reason && workspace) {
          const config = resolveWorkspace(loaded.saved.compiled, validated.value);
          const repo = parseRepoUrl(event.repository.url);
          if (!config.ok) reason = config.problems[0]?.text ?? "Check the workspace.";
          else if (!config.value || !repo.ok || config.value.repo !== repo.value.url)
            reason = `The workspace repository must match the ${provider.name} trigger repository.`;
          else if (
            !isTrustedRepo(
              tx.table("settings").get(trustedReposKey(project))?.value,
              repo.value.url,
              { ...current, githubRepositoryId: event.repository.id },
            )
          ) {
            reason = "The repository isn't on the project's trusted list.";
          } else {
            const connectionName =
              workspace.connection === "public" ? undefined : workspace.connection;
            const checkout = connectionName
              ? services.connections.forCheckout(tx, connectionName, new URL(repo.value.url).origin)
              : undefined;
            if (checkout && !checkout.ok)
              reason = checkout.problems[0]?.text ?? "The workspace connection is unavailable.";
            else {
              const ref = answer.commit ?? config.value.ref;
              const mutable = !isCommitSha(ref);
              const key = JSON.stringify([
                loaded.saved.version,
                revision,
                repo.value.url,
                ref,
                checkout?.value.id,
                checkout?.value.version,
              ]);
              if (current.state === "checking") reason = "Runvo is checking the repository.";
              else if (
                current.textCheck?.key === key &&
                !(review?.refresh && (!current.textCheck.commit || mutable))
              ) {
                checkedCommit = current.textCheck.commit;
                if (mutable && checkedCommit) checkedRef = { key, commit: checkedCommit };
                if (!checkedCommit)
                  reason = current.reason ?? current.problem ?? "The commit could not be checked.";
              } else {
                tx.table("start_requests").replace(current, {
                  ...current,
                  state: "checking",
                  version: loaded.saved.version,
                  reason: "Runvo is checking the repository.",
                  reasonSince: now,
                  problem: undefined,
                  httpPaused: undefined,
                  githubPaused: undefined,
                  inputs: {},
                  origin: answer.origin,
                  repo: repo.value.url,
                  ref,
                  githubRepositoryId: event.repository.id,
                  githubRevision: revision,
                  connection: connectionName,
                  connectionId: checkout?.value.id,
                  connectionVersion: checkout?.value.version,
                  textReview: true,
                  textCheck: { key },
                  pull: pull || undefined,
                  commit: undefined,
                  checkStep: undefined,
                  checkExecution: undefined,
                  checkTry: undefined,
                  checkAdmitted: undefined,
                  checkStopping: undefined,
                  checkRound: (current.checkRound ?? 0) + 1,
                });
                tx.jobs.add({ key: `check_start:${start}`, job: { do: "check_start", start } });
                changed(tx, now, "triggers");
                if (!review) return true;
                reason = "Runvo is checking the repository.";
              }
            }
          }
        }
        if (candidate && !review)
          return finish({ state: "held", textReview: true, reason: reason ?? reviewNeeded });
        if (!candidate && reason) {
          if (
            unavailable ||
            reason === editorNotVerified ||
            reason === "GitLab did not verify an author’s project access." ||
            (mergeRequest && facts.sourceRepositoryId === undefined)
          )
            return retry(reason);
          const release =
            reason === "Runvo was paused." ||
            (posting.is === "wait" &&
              postingRules(
                { ...verified, branch },
                { ...postingAccounts, startsInLastHour: 0 },
                confirmed,
              ).is === "continue");
          return finish({ state: "held", reason, ...(release && { githubPaused: true }) });
        }
        const basis = JSON.stringify([
          start,
          loaded.saved.version,
          revision,
          credentials.id,
          credentials.version,
          snapshot,
          checkedCommit,
          shown.map((item) => item.name),
        ]);
        if (review && (reason || review.basis !== basis)) {
          const identify = (id: number) => `${facts.names.get(id) ?? "Account"} (#${id})`;
          return ok({
            ...card(
              reason ??
                (review.basis !== undefined ? "The event changed. Read it again." : undefined),
            ),
            ...(reason === "Runvo is checking the repository." && { checking: true as const }),
            commit: checkedCommit ?? commit,
            texts: display.map((item) => {
              const editor = facts.lastEditors[item.name];
              return {
                name: item.name,
                value: item.value,
                author: identify(item.authorId),
                editor:
                  editor === null ? null : editor === undefined ? "Unknown" : identify(editor),
              };
            }),
            ...(!reason && { basis }),
          });
        }
        const confirmations = shown.filter(isShared).flatMap((item) => {
          const version = versions.get(item.name);
          return version
            ? [{ id: `${project}/${version.scope}`, project, fingerprint: version.fingerprint }]
            : [];
        });
        const admitted = {
          ...current,
          state: "pending" as const,
          version: loaded.saved.version,
          textReview: review && workspace ? (true as const) : undefined,
          textCheck: undefined,
          ...(review &&
            reviewed && {
              githubTapped: true as const,
              textConfirmed: workspace
                ? { snapshot: reviewed, texts: confirmations, ref: checkedRef }
                : undefined,
              checkRound: (current.checkRound ?? 0) + 1,
            }),
          githubRevision: revision,
          githubHead: headKey,
          pull: pull || undefined,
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
            tapped: !!review || !!row.githubTapped,
            ...(workspace && {
              eventCheckout: {
                repo: event.repository.url,
                commit: checkedRef ? undefined : (checkedCommit ?? answer.commit),
                repositoryId: event.repository.id,
              },
            }),
          },
          admitted.version,
          review ? admitted.version : undefined,
        );
        if (review && !result.ok) {
          const latest = requests.get(start);
          if (latest?.state === "pending") requests.replace(latest, current);
          return result;
        }
        if (review) {
          if (result.ok && result.value.run) saveTextConfirmations(tx, confirmations);
          tx.table("audit").add({
            id: clock.newId(),
            at: now,
            by: review.who.actor,
            entry: review.who.entry,
            action: "trigger.decide_text",
            about: original,
            allowed: true,
          });
        }
        if (!result.ok && tx.table("start_requests").get(start)?.state === "pending") {
          tx.table("start_requests").replace(admitted, {
            ...admitted,
            state: "refused",
            problem: result.problems[0]?.text,
          });
        }
        changed(tx, now, "triggers");
        return true;
      });
      if (dispatched === true) {
        reached("server.start_saved");
        return ok(null);
      }
      return dispatched || undefined;
    },

    expire(start: string) {
      store.change((tx) => {
        const row = tx.table("start_requests").get(start);
        if (!row?.githubEvent || row.at + KEEP > clock.now()) return;
        tx.table("trigger_events").remove(start);
        tx.table("start_requests").replace(row, {
          ...row,
          inputs: {},
          textReview: undefined,
          githubPaused: undefined,
          ...(["pending", "held"].includes(row.state) && {
            state: "refused",
            reason: undefined,
            problem: `The ${providerName(providerOfStart(start))} event expired.`,
          }),
          ...(row.state === "checking" && { checkStopping: true }),
        });
        if (row.state === "checking")
          tx.jobs.add({ key: `check_start:${start}`, job: { do: "check_start", start } });
        changed(tx, clock.now(), "triggers");
      });
    },
  };
  return hooks;
}
