import type { EventProvider } from "@runvo/core";
import type { WebhookHistory } from "@runvo/ports";
import { githubApi } from "./github-provider";
import { numericId, record } from "./provider";

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const CHECK_EVERY = 10 * MINUTE;
export const TEST_WINDOW = MINUTE;

export class CheckStopped extends Error {
  constructor(
    readonly why: "paused" | "rate" | "refused" | "missing" | "unavailable",
    readonly status?: number,
  ) {
    super("The webhook check could not finish.");
  }
}

export function timeOf(value: unknown) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

function header(headers: unknown, key: string) {
  return Object.entries(record(headers)).find(([name]) => name.toLowerCase() === key)?.[1];
}

export function deliveryOf(kind: EventProvider, value: unknown) {
  const item = record(value);
  const headers = item.request_headers;
  const key = kind === "github" ? item.guid : (header(headers, "webhook-id") ?? header(headers, "idempotency-key"));
  const at = timeOf(kind === "github" ? item.delivered_at : (item.created_at ?? header(item.response_headers, "date")));
  const status = Number(kind === "github" ? item.status_code : item.response_status);
  const body = record(item.request_data);
  return {
    at,
    id: numericId(item.id) ? item.id : undefined,
    key: typeof key === "string" && /^[\w-]{1,128}$/.test(key) ? key : undefined,
    failed: !(status >= 200 && status < 300),
    oversized: status === 413,
    retried: kind === "github" && item.redelivery === true,
    missing: kind === "gitlab" && (body.oversize === true || body.non_object === true || (item.response_status === "internal error" && !Object.keys(body).length)),
  };
}

export function hookScopes(kind: EventProvider, address: string, repository: string) {
  if (kind === "github") return [`${githubApi(address)}/repos/${repository}/hooks`];
  const path = repository.split("/");
  return [
    `${address}/api/v4/projects/${encodeURIComponent(repository)}/hooks`,
    ...path.slice(1).map((_, i) => `${address}/api/v4/groups/${encodeURIComponent(path.slice(0, path.length - i - 1).join("/"))}/hooks`),
  ];
}

function retryTime(headers: Headers, now: number) {
  const retry = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-remaining") === "0" ? headers.get("x-ratelimit-reset") : headers.get("ratelimit-remaining") === "0" ? headers.get("ratelimit-reset") : null;
  if (retry === null && reset === null) return undefined;
  const after = retry === null ? 0 : /^\d+$/.test(retry) ? now + Number(retry) * 1000 : timeOf(retry);
  const end = reset === null ? 0 : Number(reset) * 1000;
  return Math.max(now + 1000, after ?? now + MINUTE, Number.isFinite(end) && (end || reset === null) ? end : now + MINUTE);
}

export function recoveryProvider(send: WebhookHistory, kind: EventProvider, token: string, before: () => number, limit: (until: number) => void) {
  async function request(url: string, method: "GET" | "POST" = "GET") {
    const now = before();
    try {
      const response = await send(kind, url, token, method);
      const until = retryTime(response.headers, now);
      if (until !== undefined) limit(until);
      const status = response.status;
      if (status === 429 || (status === 403 && until !== undefined)) {
        if (until === undefined) limit(now + MINUTE);
        await response.body?.cancel();
        throw new CheckStopped("rate");
      }
      if (status === 403 && kind === "github") {
        const message = record(await response.json().catch(() => undefined)).message;
        if (typeof message === "string" && /secondary rate limit|abuse detection/i.test(message)) {
          limit(now + MINUTE);
          throw new CheckStopped("rate");
        }
        throw new CheckStopped("refused");
      }
      if (!response.ok || method === "POST") {
        await response.body?.cancel();
        if (status === 401 || status === 403) throw new CheckStopped("refused", status);
        if (status >= 500) throw new CheckStopped("unavailable");
        return { status, headers: response.headers, data: undefined };
      }
      const data: unknown = await response.json();
      return { status, headers: response.headers, data };
    } catch (error) {
      if (error instanceof CheckStopped) throw error;
      throw new CheckStopped("unavailable");
    }
  }

  async function* pages(path: string) {
    const first = new URL(path);
    first.searchParams.set("per_page", kind === "github" ? "100" : "20");
    let url: URL | undefined = first;
    const seen = new Set<string>();
    while (url) {
      if (seen.has(url.href)) throw new CheckStopped("unavailable");
      seen.add(url.href);
      const answer = await request(url.href);
      if (!Array.isArray(answer.data)) throw new CheckStopped(answer.status === 404 ? "missing" : "unavailable");
      yield answer.data as unknown[];
      const next = answer.headers.get("link")?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
      const page = kind === "gitlab" ? answer.headers.get("x-next-page") : null;
      if (page && /^\d+$/.test(page)) {
        url = new URL(first);
        url.searchParams.set("page", page);
      } else if (next) {
        const found: URL | null = URL.parse(next, url);
        if (!found || found.origin !== first.origin || found.pathname !== first.pathname || found.username || found.password) throw new CheckStopped("unavailable");
        url = found;
      } else {
        url = undefined;
      }
    }
  }

  return { request, pages };
}

export function gitlabTests(hook: Record<string, unknown>) {
  return [
    "push_events",
    "issues_events",
    "merge_requests_events",
    "note_events",
    "tag_push_events",
    "confidential_issues_events",
    "job_events",
    "pipeline_events",
    "wiki_page_events",
    "releases_events",
    "milestone_events",
    "emoji_events",
    "resource_access_token_events",
  ].filter((name) => hook[name] === true);
}
