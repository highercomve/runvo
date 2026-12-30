import type { EventProvider, WebhookEvent } from "@runvo/core";

export async function repositoryReceipt(kind: EventProvider, id: string, delivery: string) {
  return `${kind}:${id}:${await fingerprint(JSON.stringify(["delivery", id, delivery]))}`;
}

export async function minimize(event: WebhookEvent) {
  return {
    ...event,
    deliveryId: await fingerprint(event.deliveryId),
    texts: await Promise.all(
      event.texts.map(async (item) => ({ ...item, value: await fingerprint(item.value) })),
    ),
  };
}

export function numericId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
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
