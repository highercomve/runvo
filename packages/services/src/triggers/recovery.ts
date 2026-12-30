import { ok, refuse, type TriggerId } from "@runvo/core";
import type { Ports, ReadTx, Row } from "@runvo/ports";
import type { Services } from "../interfaces";
import { changed } from "../system";
import { numericId, record, repositoryReceipt } from "./provider";
import {
  CHECK_EVERY,
  CheckStopped,
  DAY,
  deliveryOf,
  githubMessage,
  gitlabMessage,
  gitlabTests,
  hookScopes,
  MINUTE,
  recoveryProvider,
  TEST_WINDOW,
} from "./recovery-provider";
import { active, configured, type makeRepositoryHooks, repositoryHook } from "./repository";

type Recovery = NonNullable<Row<"triggers">["recovery"]>;
type Pending = NonNullable<Recovery["pending"]>[string];

function withGap(state: Recovery, from: number, to: number): Recovery {
  from = Math.max(from, state.gapAcknowledgedTo ?? from);
  if (from >= to) return state;
  return {
    ...state,
    gap: { from: Math.min(from, state.gap?.from ?? from), to: Math.max(to, state.gap?.to ?? to) },
  };
}

const permissions = {
  github:
    "GitHub refused the webhook check, or doesn’t know this repository. Give the connection’s token Read and write access to this repository’s Webhooks, then save the connection again.",
  gitlab:
    "GitLab refused the webhook check. Give the connection’s token the api scope and access to manage this hook, then save the connection again.",
};

export function makeRecovery(
  { store, clock, vault, repositoryRecovery, webhookHistory, publicHooksAddress }: Ports,
  all: () => Services,
  recover: ReturnType<typeof makeRepositoryHooks>["recover"],
) {
  const checked = new Map<
    TriggerId,
    {
      at: number;
      since: number;
      key: string;
      address: string;
      generation: number;
      revision?: number;
    }
  >();
  const notDue = Symbol();
  const attempted = new Map<
    TriggerId,
    { at: number; key: string; generation: number; revision?: number }
  >();
  const rates = new Map<string, number>();
  const gitlabPosts = new Map<string, number[]>();
  const inFlight = new Map<TriggerId, { manual: boolean; work: Promise<string | undefined> }>();
  const queue: (() => void)[] = [];
  let slots = 0;
  let generation = 0;
  let previousAddress: string | undefined;

  function rateFor(host: string) {
    const stored =
      rates.get(host) ??
      store.read((tx) => tx.table("settings").get(`webhook_rate:${host}`)?.value);
    const until = typeof stored === "number" ? stored : 0;
    rates.set(host, until);
    return until;
  }

  function defer(host: string, until: number) {
    if (until <= rateFor(host)) return;
    rates.set(host, until);
    store.change((tx) => {
      const table = tx.table("settings");
      const id = `webhook_rate:${host}`;
      const row = table.get(id);
      if (row) table.replace(row, { id, value: until });
      else table.add({ id, value: until });
    });
  }

  function address() {
    const current = repositoryRecovery && webhookHistory ? publicHooksAddress?.() : undefined;
    if (current !== previousAddress) generation++;
    previousAddress = current;
    return current;
  }

  function target(tx: ReadTx, id: TriggerId) {
    const found = active(tx, id);
    if (!found || !found.trigger.httpProof || !repositoryHook(found.trigger.kind)) return undefined;
    const { trigger } = found;
    const kind = found.trigger.kind;
    const { repository, connection } = trigger.settings;
    if (typeof repository !== "string" || typeof connection !== "string") return undefined;
    const credentials = configured(tx, kind, connection);
    if (!credentials?.on) return undefined;
    return {
      trigger,
      kind,
      repository,
      credentials,
      key: `${credentials.id}/${credentials.version}`,
    };
  }

  function available() {
    const { system } = all();
    return vault && system.liveClaimed() && !system.locked() && !system.standby();
  }

  function paused(trigger: Row<"triggers">) {
    return all().system.pausedAt(trigger.project, clock.now());
  }

  function status(row: Row<"triggers">) {
    const remembered = checked.get(row.id);
    const recovery = row.recovery;
    const missing = Object.values(recovery?.pending ?? {}).reduce<Pending | undefined>(
      (first, item) => (!first || item.at < first.at ? item : first),
      undefined,
    );
    const notice = recovery?.fetchedOnly;
    return {
      lastAt:
        remembered?.revision === row.githubRevision
          ? (remembered?.at ?? recovery?.lastAt)
          : recovery?.lastAt,
      fetched: recovery?.fetched ?? 0,
      problem:
        [
          recovery?.problem,
          recovery?.hookProblem,
          recovery?.resendRefused &&
            recovery.resendRefused.until > clock.now() &&
            permissions.github,
        ]
          .filter(Boolean)
          .join(" ") || undefined,
      missing: missing && { since: missing.at, oversized: missing.oversized },
      fetchedOnly: notice && {
        since: notice.since,
        count: notice.count,
        rejected: notice.rejected,
      },
      gap: recovery?.gap,
    };
  }

  async function scan(id: TriggerId, manual: boolean) {
    const origin = address();
    const found = store.read((tx) => target(tx, id));
    if (
      !vault ||
      !webhookHistory ||
      !origin ||
      !found ||
      !available() ||
      (manual && paused(found.trigger))
    )
      return "Webhook checks need a live, unpaused Runvo with a public address.";
    const { kind, trigger, credentials, repository, key } = found;
    const now = clock.now();
    const prior = checked.get(id);
    const attempt = attempted.get(id);
    if (
      !manual &&
      attempt?.generation === generation &&
      attempt.key === key &&
      attempt.revision === trigger.githubRevision &&
      now < attempt.at + CHECK_EVERY
    )
      return notDue;
    const deferred = (at: number) =>
      `The webhook check can try again after ${new Date(at).toISOString()}.`;
    if (rateFor(credentials.address) > now) return deferred(rateFor(credentials.address));
    const retention = (kind === "github" ? 3 : 7) * DAY;
    const initial = trigger.recovery ?? { since: now - retention };
    if (initial.refused?.connection === key && now < initial.refused.until)
      return deferred(initial.refused.until);
    const sameHook =
      initial.address === origin &&
      initial.repository === repository &&
      initial.providerAddress === credentials.address;
    const waitingForAddress =
      initial.restoreCompleteAddress &&
      now < (initial.restoreCompleteAt ?? initial.restoreAt ?? now) + retention;
    const restoring =
      initial.restoreAt !== undefined &&
      (!initial.restoreCompleteAddress ||
        (waitingForAddress && initial.restoreCompleteAddress !== origin));
    const since = restoring
      ? (initial.restoreAt ?? initial.since)
      : sameHook && prior?.address === origin && prior.revision === trigger.githubRevision
        ? prior.since
        : initial.since;
    const enabledSecond =
      initial.enabledSince === undefined
        ? -Infinity
        : Math.floor(initial.enabledSince / 1000) * 1000;
    const pendingFrom = Object.values(initial.pending ?? {}).reduce(
      (oldest, item) => (item.retryAt <= now ? Math.min(oldest, item.at) : oldest),
      since,
    );
    const from = Math.max(
      pendingFrom - (restoring || initial.lastAt === undefined ? 0 : MINUTE),
      now - retention,
      enabledSecond,
    );
    const goodSince = initial.goodSince ?? since;
    const until = Math.floor(now / 1000) * 1000;
    const hookAddress = `${origin}/hooks/${id}`;
    const addressGeneration = generation;
    const scopes = hookScopes(kind, credentials.address, repository);

    function current(tx: ReadTx) {
      const item = target(tx, id);
      return item?.key === key &&
        item.trigger.githubRevision === trigger.githubRevision &&
        available() &&
        (!manual || !paused(item.trigger)) &&
        address() === origin &&
        generation === addressGeneration
        ? item.trigger
        : undefined;
    }

    let baseline: Recovery = {
      ...initial,
      since,
      address: origin,
      providerAddress: credentials.address,
      repository,
      hook: sameHook ? initial.hook : undefined,
      fetchedOnly: sameHook ? initial.fetchedOnly : undefined,
      fastChecks: sameHook ? initial.fastChecks : undefined,
    };
    function update(transform: (state: Recovery) => Recovery, announce = true) {
      return store.change((tx) => {
        const row = current(tx);
        if (!row) throw new CheckStopped("paused");
        const saved = row.recovery;
        const state =
          saved &&
          saved.address === origin &&
          saved.providerAddress === credentials.address &&
          saved.repository === repository
            ? saved
            : { ...baseline, pending: saved?.pending, fetched: saved?.fetched, gap: saved?.gap };
        const next = transform(state);
        if (next === state) return state;
        tx.table("triggers").replace(row, { ...row, recovery: next });
        if (announce) changed(tx, clock.now(), "triggers");
        return next;
      });
    }
    let again = CHECK_EVERY;
    let fetched = false;
    const reportGap = (start: number, end: number) =>
      update((state) => {
        if (state.gap && state.gap.from <= start && state.gap.to >= end) return state;
        return withGap(state, start, end);
      });
    const loadPending = () => store.read((tx) => current(tx)?.recovery?.pending);
    const remember = (receipt: string, pending: Pending) =>
      update(
        (state) => ({ ...state, pending: { ...state.pending, [receipt]: pending } }),
        !loadPending()?.[receipt],
      );
    function forget(receipt: string, gap?: number) {
      update((state) => {
        if (!state.pending?.[receipt]) return state;
        const pending = { ...state.pending };
        delete pending[receipt];
        const next = { ...state, pending };
        return gap === undefined ? next : withGap(next, gap, gap + 1000);
      }, gap !== undefined);
    }

    try {
      // Report the interval even if the provider refuses to answer.
      if (now - retention > since) baseline = reportGap(since, now - retention);
      for (const [receipt, item] of Object.entries(initial.pending ?? {})) {
        if (item.at < enabledSecond || (kind === "gitlab" && item.at < now - retention))
          forget(receipt, item.at < enabledSecond ? undefined : item.at);
      }
      if (
        kind === "gitlab" &&
        initial.lastAt !== undefined &&
        (!prior || prior.generation !== generation) &&
        (initial.enabledSince === undefined || initial.enabledSince < initial.lastAt)
      ) {
        baseline = reportGap(since, now);
      }
      const token = vault.open(credentials.sealed, credentials.id, credentials.version);
      const api = recoveryProvider(
        webhookHistory,
        kind,
        token,
        () => {
          if (!store.read(current)) throw new CheckStopped("paused");
          if (rateFor(credentials.address) > clock.now()) throw new CheckStopped("rate");
        },
        clock.now,
        (at) => defer(credentials.address, at),
      );

      if (
        restoring &&
        !initial.restoreOriginalRead &&
        typeof initial.restoreOriginalAddress === "string" &&
        initial.restoreOriginalAddress !== origin
      ) {
        const originalUrl = `${initial.restoreOriginalAddress}/hooks/${id}`;
        // An old hook still points at the original installation. Read its history
        // without asking the provider to send credentials or payloads there.
        const original = await discover(originalUrl);
        if (original.path) {
          const history = kind === "github" ? "deliveries" : "events";
          try {
            for await (const page of api.pages(`${original.path}/${history}`)) {
              if (page.some((item) => (deliveryOf(kind, item).at ?? now) < from)) break;
            }
          } catch (error) {
            if (!(error instanceof CheckStopped && error.why === "missing")) throw error;
          }
        }
        baseline = update((state) => ({
          ...state,
          restoreOriginalRead: true,
          restoreOriginalHook: original.hook ?? state.restoreOriginalHook,
        }));
      }

      let hook = baseline.hook;
      let path = hook && scopes[hook.scope] && `${scopes[hook.scope]}/${hook.id}`;
      let hookInfo: Record<string, unknown> = {};
      let verifiedHook = kind === "gitlab";
      // GitLab's events response has neither alert_status nor the logging settings.
      // Read hook details separately so an empty events page cannot hide a disabled hook.
      if (path && kind === "gitlab") {
        const answer = await api.request(path);
        hookInfo = record(answer.data);
        if (answer.status === 404 || (answer.status === 200 && hookInfo.url !== hookAddress))
          path = undefined;
        else if (answer.status !== 200) throw new CheckStopped("unavailable");
      }
      async function discover(url: string) {
        let denied = false;
        for (const [scope, base] of scopes.entries()) {
          try {
            for await (const page of api.pages(base)) {
              const match = page
                .map(record)
                .find((item) => (kind === "github" ? record(item.config).url : item.url) === url);
              if (match && numericId(match.id))
                return {
                  hook: { scope, id: match.id },
                  path: `${base}/${match.id}`,
                  info: match,
                  denied,
                };
            }
          } catch (error) {
            if (
              !(error instanceof CheckStopped) ||
              (error.why !== "missing" &&
                !(kind === "gitlab" && error.why === "refused" && error.status === 403))
            )
              throw error;
            // GitHub answers "not found" when the token may not see the webhooks.
            if (scope === 0 || initial.hook?.scope === scope)
              denied ||= error.why === "refused" || kind === "github";
          }
        }
        return { denied };
      }

      if (!path) {
        const match = await discover(hookAddress);
        const { denied } = match;
        hook = match.hook;
        path = match.path;
        hookInfo = match.info ?? {};
        if (!path) {
          if (kind === "gitlab" && initial.hook && !denied && initial.goodSince === undefined) {
            reportGap(goodSince, now);
            update((state) => ({ ...state, goodSince }));
          }
          throw new CheckStopped(denied ? "refused" : "missing");
        }
        verifiedHook = true;
        baseline = update((state) => ({ ...state, hook }), false);
      }
      if (
        restoring &&
        baseline.restoreOriginalRead &&
        (kind === "gitlab" ||
          hook?.id !== baseline.restoreOriginalHook?.id ||
          hook?.scope !== baseline.restoreOriginalHook?.scope)
      ) {
        reportGap(since, now);
      }
      const disabled =
        kind === "gitlab" &&
        typeof hookInfo.alert_status === "string" &&
        hookInfo.alert_status !== "executable";
      const logOff = kind === "gitlab" && hookInfo.log_failed_deliveries === false;
      const blind = disabled || logOff;
      if (
        (blind && initial.goodSince === undefined) ||
        (!blind && initial.goodSince !== undefined) ||
        (restoring && kind === "gitlab" && hookInfo.log_successful_deliveries === false)
      ) {
        reportGap(goodSince, now);
      }
      let hookProblem = logOff
        ? "GitLab has “log failed deliveries” off. Turn it on to let Runvo recover failed messages."
        : undefined;
      if (disabled)
        hookProblem = [
          hookProblem,
          "GitLab disabled this webhook. Check its URL and secret if it stays off.",
        ]
          .filter(Boolean)
          .join(" ");
      const hookPath = path;
      const events = kind === "github" ? `${hookPath}/deliveries` : `${hookPath}/events`;
      let foundDelivery = false;
      const gitlabHistory = new Map<string, { key: string; entry: unknown }>();
      const gitlabPost = (operation: "test" | "resend") => {
        if (kind !== "gitlab") return;
        const scope = `${scopes[hook?.scope ?? 0]}/${operation}`;
        const at = clock.now();
        const recent = (gitlabPosts.get(scope) ?? []).filter((sent) => sent > at - MINUTE);
        const oldest = recent[0];
        if (recent.length >= 5 && oldest !== undefined) {
          defer(credentials.address, oldest + MINUTE);
          throw new CheckStopped("rate");
        }
        gitlabPosts.set(scope, [...recent, at]);
      };

      let testFrom = initial.testFrom;
      let testUntil = initial.testUntil;
      if (disabled && !paused(trigger) && (testFrom ?? -CHECK_EVERY) + CHECK_EVERY <= now) {
        for (const event of gitlabTests(hookInfo)) {
          if (paused(trigger)) break;
          gitlabPost("test");
          testFrom = clock.now();
          testUntil = testFrom + TEST_WINDOW;
          update((state) => ({ ...state, testFrom, testUntil }), false);
          const tested = await api.request(`${path}/test/${event}`, "POST");
          if (tested.status === 404) throw new CheckStopped("refused");
          if (tested.status === 422) continue;
          if (tested.status < 200 || tested.status >= 300) throw new CheckStopped("unavailable");
          // What was missed comes after the test, so that the two can't be confused.
          again = testUntil - now + 1000;
          return;
        }
      }

      const pending = loadPending() ?? {};
      const take = async (
        receipt: string,
        item: Pending,
        alternatives: { id: string; at: number; event?: string }[],
      ) => {
        const previous = store.read((tx) => tx.table("start_requests").get(receipt));
        if (previous && !(item.restore && previous.githubRestoreRefetch && !previous.run)) {
          if (loadPending()?.[receipt]) forget(receipt);
          return;
        }
        if (item.retryAt > now || !hook) return;
        if (!verifiedHook) {
          const saved = await api.request(hookPath);
          if (record(record(saved.data).config).url !== hookAddress) {
            update((state) => ({ ...state, hook: undefined }));
            throw new CheckStopped("missing");
          }
          verifiedHook = true;
        }
        const saved = loadPending()?.[receipt];
        if (saved) {
          if (
            saved.id !== item.id ||
            saved.at !== item.at ||
            saved.attemptAt !== item.attemptAt ||
            saved.original !== item.original ||
            saved.hold !== item.hold
          )
            remember(receipt, item);
        } else {
          const arrived = store.read((tx) => tx.table("start_requests").get(receipt));
          if (arrived && !(item.restore && arrived.githubRestoreRefetch && !arrived.run)) return;
          remember(receipt, item);
        }
        foundDelivery = true;
        const postpone = (pending = item, noLaterThan = Infinity) => {
          if (!loadPending()?.[receipt]) return;
          const fetchFailures = (pending.fetchFailures ?? 0) + 1;
          const retryAt =
            clock.now() + Math.min(60 * MINUTE, CHECK_EVERY * 2 ** (fetchFailures - 1));
          remember(receipt, { ...pending, fetchFailures, retryAt: Math.min(retryAt, noLaterThan) });
        };
        let message: ReturnType<typeof githubMessage | typeof gitlabMessage>;
        let unreadable = false;
        let oversized = false;
        let resendId: string | undefined;
        if (kind === "github") {
          for (const attempt of [item, ...alternatives.filter((other) => other.id !== item.id)]) {
            try {
              const detail = await api.request(`${events}/${attempt.id}`, "GET", true);
              if (detail.status !== 404 && (detail.status < 200 || detail.status >= 300))
                throw new CheckStopped("unavailable");
              message = githubMessage(detail.data, attempt.id, attempt.event, hook.id, hookAddress);
              if (
                message === "mismatch" ||
                (message &&
                  message !== "oversized" &&
                  (await repositoryReceipt(kind, id, message.key)) !== receipt)
              ) {
                unreadable = true;
                message = undefined;
              } else if (message === "oversized") {
                oversized = true;
              } else if (message) {
                break;
              } else {
                resendId ??= attempt.id;
              }
            } catch (error) {
              if (
                !(error instanceof CheckStopped) ||
                (error.why !== "unavailable" && error.why !== "refused")
              )
                throw error;
              unreadable = true;
            }
          }
        } else {
          const history = gitlabHistory.get(item.id);
          message = history && gitlabMessage(history.entry, history.key, hookAddress);
          oversized = message === "oversized";
          if (!message || oversized || message === "mismatch") {
            if (item.at >= since && !blind) reportGap(goodSince, now);
            reportGap(item.at, item.at + 1000);
          }
          if (message === "mismatch") {
            postpone();
            return;
          }
          resendId = item.id;
        }
        if (message && typeof message !== "string") {
          if (
            await recover(
              kind,
              id,
              message.headers,
              message.body,
              (tx) => current(tx) !== undefined,
              !item.restore || message.failed,
              message.rejected,
            )
          )
            fetched = true;
          return;
        }
        if (unreadable || oversized || !resendId) {
          postpone({ ...item, oversized: item.oversized || oversized });
          return;
        }
        if (!loadPending()?.[receipt]) return;
        if (paused(trigger)) {
          if (kind === "github") postpone();
          return;
        }
        const resendRefused = store.read(current)?.recovery?.resendRefused;
        if ((item.attempts ?? 0) >= 3) {
          postpone();
          return;
        }
        if (
          kind === "github" &&
          resendRefused?.connection === key &&
          resendRefused.until > clock.now()
        ) {
          postpone(item, resendRefused.until);
          return;
        }
        gitlabPost("resend");
        const sending = { ...item, attempts: (item.attempts ?? 0) + 1 };
        if (kind === "github") postpone(sending);
        else remember(receipt, { ...sending, retryAt: clock.now() + CHECK_EVERY });
        const endpoint =
          kind === "github" ? `${events}/${resendId}/attempts` : `${events}/${resendId}/resend`;
        let answer: Awaited<ReturnType<typeof api.request>>;
        try {
          answer = await api.request(endpoint, "POST");
          if (kind === "github" && answer.status === 404) throw new CheckStopped("refused");
        } catch (error) {
          if (error instanceof CheckStopped) {
            if (kind === "github" && error.why === "unavailable") return;
            if (error.why === "rate" || error.why === "refused") {
              if (kind === "github" && error.why === "refused") {
                update((state) => ({
                  ...state,
                  resendRefused: { connection: key, until: clock.now() + DAY },
                }));
                postpone();
                return;
              }
              if (kind === "github") postpone();
              else if (loadPending()?.[receipt]) remember(receipt, item);
            }
          }
          throw error;
        }
        if (kind === "github") return;
        if ([400, 404, 422].includes(answer.status)) {
          forget(receipt, item.at);
        } else if (answer.status < 200 || answer.status >= 300) {
          throw new CheckStopped("unavailable");
        }
      };
      const candidates = new Map<string, Pending>();
      const attempts = new Map<string, { id: string; at: number; event?: string }[]>();
      const originals = new Map<string, number>();
      const needOriginal = new Set<string>();
      const keys = new Map<string, string>();
      try {
        for await (const page of api.pages(events)) {
          let older = false;
          for (const item of page) {
            const delivery = deliveryOf(kind, item);
            const at = delivery.at;
            older ||= at !== undefined && at < from;
            if (at === undefined || !delivery.key || !delivery.id || delivery.missing) {
              if (
                kind === "gitlab" &&
                delivery.failed &&
                (at === undefined || at >= since) &&
                !blind
              )
                reportGap(goodSince, now);
              if ((at === undefined || at >= from) && (delivery.failed || restoring))
                reportGap(at ?? since, at === undefined ? now : at + 1000);
              continue;
            }
            if (kind === "github" && !delivery.retried) {
              originals.set(delivery.key, Math.min(at, originals.get(delivery.key) ?? at));
              needOriginal.delete(delivery.key);
            }
            if (at < from) continue;
            if (kind === "github") {
              const history = attempts.get(delivery.key) ?? [];
              history.push({ at, id: delivery.id, event: delivery.event });
              attempts.set(delivery.key, history);
            }
            if (!delivery.failed && !restoring && kind !== "github") continue;
            const receipt = await repositoryReceipt(kind, id, delivery.key);
            const queued = candidates.get(receipt) ?? pending[receipt];
            if (!delivery.failed && !restoring && queued?.destination !== events) continue;
            keys.set(receipt, delivery.key);
            if (delivery.retried && (queued?.retryAt ?? now) <= now && !originals.has(delivery.key))
              needOriginal.add(delivery.key);
            if (kind === "gitlab")
              gitlabHistory.set(delivery.id, { key: delivery.key, entry: item });
            const during = (start?: number, end?: number) =>
              (start ?? Infinity) <= at && at <= (end ?? -Infinity);
            candidates.set(
              receipt,
              queued?.destination === events
                ? {
                    ...queued,
                    at: Math.min(at, queued.at),
                    event: queued.event ?? delivery.event,
                    oversized: queued.oversized || delivery.oversized,
                  }
                : {
                    at,
                    id: delivery.id,
                    event: delivery.event,
                    retryAt: now,
                    destination: events,
                    oversized: delivery.oversized,
                    hold:
                      restoring ||
                      during(initial.testFrom, initial.testUntil) ||
                      during(testFrom, testUntil)
                        ? true
                        : undefined,
                    restore: restoring ? true : undefined,
                  },
            );
          }
          if (older && needOriginal.size === 0) break;
        }
      } catch (error) {
        if (error instanceof CheckStopped && error.why === "missing") {
          if (kind === "gitlab") reportGap(since, now);
          update((state) => ({ ...state, hook: undefined }));
        }
        throw error;
      }
      const deliveries = Object.entries({ ...pending, ...Object.fromEntries(candidates) }).map(
        ([receipt, item]) => {
          const deliveryKey = keys.get(receipt) ?? "";
          const originalAt = originals.get(deliveryKey);
          const at = Math.min(item.at, originalAt ?? item.at);
          const original = item.original || originalAt !== undefined;
          const alternatives = attempts.get(deliveryKey) ?? [];
          const latest = alternatives.reduce<(typeof alternatives)[number] | undefined>(
            (last, attempt) => (!last || attempt.at > last.at ? attempt : last),
            undefined,
          );
          if (latest && latest.at > (item.attemptAt ?? item.at))
            item = { ...item, id: latest.id, event: latest.event, attemptAt: latest.at };
          const hold =
            item.hold ||
            at < enabledSecond + 1000 ||
            (!original &&
              needOriginal.has(deliveryKey) &&
              (initial.enabledSince !== undefined ||
                trigger.settings.holdAfterMinutes !== "never"));
          return {
            receipt,
            item: {
              ...item,
              at,
              attemptAt: item.attemptAt ?? item.at,
              original: original || undefined,
              hold: hold || undefined,
            },
            alternatives,
          };
        },
      );
      deliveries.sort((a, b) => a.item.at - b.item.at);
      for (const { receipt, item, alternatives } of deliveries) {
        if (item.at < enabledSecond || (item.attemptAt ?? item.at) < now - retention) {
          if (pending[receipt]) forget(receipt, item.at < enabledSecond ? undefined : item.at);
        } else if (item.destination === events) {
          await take(receipt, item, alternatives);
        }
      }
      if (!store.read(current))
        return "The webhook check stopped when the trigger or public address changed.";
      const durable = store.read((tx) => tx.table("triggers").get(id)?.recovery);
      if (
        durable?.lastAt === undefined ||
        now - durable.lastAt >= 60 * MINUTE ||
        durable.problem ||
        durable.refused ||
        restoring ||
        foundDelivery ||
        hookProblem !== durable.hookProblem ||
        (blind ? goodSince : undefined) !== durable.goodSince ||
        (initial.restoreAt !== undefined && !restoring && !waitingForAddress)
      ) {
        update(
          (state) => ({
            ...state,
            since: until,
            goodSince: blind ? goodSince : undefined,
            hookProblem,
            lastAt: now,
            problem: undefined,
            refused: undefined,
            restoreAt:
              restoring && !state.restoreCompleteAddress && !state.restoreOriginalRead
                ? state.restoreAt
                : waitingForAddress && !restoring
                  ? state.restoreAt
                  : undefined,
            restoreCompleteAddress: restoring
              ? state.restoreCompleteAddress
                ? undefined
                : origin
              : state.restoreCompleteAddress,
            restoreCompleteAt: restoring ? now : state.restoreCompleteAt,
          }),
          durable?.lastAt === undefined || Boolean(durable.problem || restoring),
        );
      }
      checked.set(id, {
        at: now,
        since: until,
        key,
        address: origin,
        generation: addressGeneration,
        revision: trigger.githubRevision,
      });
    } catch (error) {
      if (!(error instanceof CheckStopped)) throw error;
      if (error.why === "paused")
        return "The webhook check stopped when the trigger or public address changed.";
      if (error.why === "rate") return deferred(rateFor(credentials.address));
      const problem =
        error.why === "refused"
          ? permissions[kind]
          : error.why === "missing"
            ? "Runvo could not find this webhook or its delivery history. Check the webhook URL and the connection’s access."
            : "The provider’s webhook check could not finish. Runvo will try again.";
      if (!store.read(current)) return;
      update((state) => {
        if (state.problem === problem && error.why !== "refused") return state;
        const refused = error.why === "refused" ? { connection: key, until: now + DAY } : undefined;
        return { ...state, problem, refused };
      }, trigger.recovery?.problem !== problem);
    } finally {
      const finishedAt = clock.now();
      if (fetched) {
        const window = store.read(current)?.recovery?.fastChecks;
        if (window && finishedAt + 2 * MINUTE <= window.firstAt + 60 * MINUTE) again = 2 * MINUTE;
      }
      if (fetched || rateFor(credentials.address) <= finishedAt)
        attempted.set(id, {
          at: (fetched ? finishedAt : now) + again - CHECK_EVERY,
          key,
          generation: addressGeneration,
          revision: trigger.githubRevision,
        });
    }
  }

  function enqueue(id: TriggerId, manual = false) {
    const running = inFlight.get(id);
    if (running) {
      if (manual) running.manual = true;
      return running.work;
    }
    const result = Promise.withResolvers<string | undefined>();
    const entry = { manual, work: result.promise };
    inFlight.set(id, entry);
    const start = () => {
      slots++;
      const startedManual = entry.manual;
      void scan(id, startedManual)
        .then((message) => (message === notDue && entry.manual ? scan(id, true) : message))
        .catch(() => "The webhook check could not finish.")
        .then((message) => {
          slots--;
          inFlight.delete(id);
          result.resolve(message === notDue ? undefined : message);
          queue.shift()?.();
        });
    };
    if (slots < 2) start();
    else queue.push(start);
    return entry.work;
  }

  return {
    status,
    async tick() {
      if (!address() || all().system.locked() || all().system.standby()) return;
      const ids = store.read((tx) =>
        (["github", "gitlab"] as const).flatMap((kind) =>
          tx
            .table("triggers")
            .find({ kind, on: true })
            .filter((row) => row.removedAt === undefined)
            .map((row) => row.id),
        ),
      );
      await Promise.all(ids.map((id) => enqueue(id)));
    },
    async check(id: TriggerId) {
      const found = store.read((tx) => target(tx, id));
      if (!found) return refuse("unavailable", "Switch on this trigger and its connection first.");
      if (!address() || !available() || paused(found.trigger))
        return refuse(
          "unavailable",
          "Webhook checks need a live, unpaused Runvo with a public address.",
        );
      const deferred = await enqueue(id, true);
      return deferred ? refuse("unavailable", deferred) : ok(null);
    },
    acknowledge(id: TriggerId, from: number, to: number) {
      return store.change((tx) => {
        const row = tx.table("triggers").get(id);
        if (
          !row?.recovery?.gap ||
          row.removedAt !== undefined ||
          row.recovery.gap.from !== from ||
          row.recovery.gap.to !== to
        )
          return refuse(
            "changed_meanwhile",
            "The gap changed. Read the current dates before acknowledging it.",
          );
        tx.table("triggers").replace(row, {
          ...row,
          recovery: { ...row.recovery, gap: undefined, gapAcknowledgedTo: to },
        });
        changed(tx, clock.now(), "triggers");
        return ok(null);
      });
    },
  };
}
