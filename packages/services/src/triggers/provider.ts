import type { EventProvider, WebhookEvent } from "@runvo/core";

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

export async function responseObject(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return {};
  }
  const reader = response.body.getReader();
  let bytes = 0;
  let body = "";
  const decode = new TextDecoder("utf-8", { fatal: true });
  for (;;) {
    const piece = await reader.read();
    if (piece.done) return record(JSON.parse(body + decode.decode()));
    bytes += piece.value.length;
    if (bytes > 2 * 1024 * 1024) {
      await reader.cancel();
      return {};
    }
    body += decode.decode(piece.value, { stream: true });
  }
}

export function providerOfStart(start: string): EventProvider {
  return start.startsWith("gitlab:") ? "gitlab" : "github";
}

export function providerName(kind: EventProvider) {
  return kind === "gitlab" ? "GitLab" : "GitHub";
}
