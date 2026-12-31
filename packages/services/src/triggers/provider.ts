import type { EventProvider, WebhookEvent } from "@runvo/core";
import { responseObject } from "@runvo/ports";

export const MINUTE = 60_000;

export async function repositoryReceipt(kind: EventProvider, id: string, delivery: string) {
  return `${kind}:${id}:${await fingerprint(JSON.stringify(["delivery", id, delivery]))}`;
}

export async function minimize(event: WebhookEvent) {
  return { ...event, deliveryId: await fingerprint(event.deliveryId), texts: await Promise.all(event.texts.map(async (item) => ({ ...item, value: await fingerprint(item.value) }))) };
}

export function numericId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

export async function fingerprint(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function providerOfStart(start: string): EventProvider {
  return start.startsWith("gitlab:") ? "gitlab" : "github";
}

export function providerName(kind: EventProvider) {
  return kind === "gitlab" ? "GitLab" : "GitHub";
}

export function timeOf(value: unknown) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

/** When a provider lets us ask again, if its answer says so. */
export function retryTime(headers: Headers, now: number) {
  const retry = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-remaining") === "0" ? headers.get("x-ratelimit-reset") : headers.get("ratelimit-remaining") === "0" ? headers.get("ratelimit-reset") : null;
  if (retry === null && reset === null) return undefined;
  const after = retry === null ? 0 : /^\d+$/.test(retry) ? now + Number(retry) * 1000 : timeOf(retry);
  const end = reset === null ? 0 : Number(reset) * 1000;
  return Math.max(now + 1000, after ?? now + MINUTE, Number.isFinite(end) && (end || reset === null) ? end : now + MINUTE);
}

export const GITHUB_LIMIT = "GitHub’s request limit is reached. Runvo tries again by itself.";

/** When GitHub answers again, if this answer says that a request limit is reached. It reads the body only of a 403 that says nothing else. */
export async function githubLimitEnd(response: Response, now: number) {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const { headers } = response;
  const until = retryTime(headers, now);
  if (until !== undefined) return until;
  if (response.status === 403) {
    const { message } = await responseObject(new Response(response.body)).catch(() => ({ message: undefined }));
    return typeof message === "string" && /rate limit|abuse detection/i.test(message) ? now + MINUTE : undefined;
  }
  const reset = headers.has("x-ratelimit-remaining") ? 0 : Number(headers.get("x-ratelimit-reset")) * 1000;
  return reset > now ? reset : now + MINUTE;
}
