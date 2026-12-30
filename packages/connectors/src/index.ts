import type { WebhookHistory } from "@runvo/ports";
import { gitlabHeaders } from "./gitlab";

export { gitlabCodeHost } from "./gitlab";
export { telegramConnect } from "./telegram";

export const webhookHistory: WebhookHistory = (provider, url, token, method) =>
  fetch(url, {
    method,
    headers:
      provider === "github"
        ? { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` }
        : gitlabHeaders(token),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
