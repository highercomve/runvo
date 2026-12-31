import { pathOf } from "@runvo/api";
import type { PushMessage } from "@runvo/core";
import { headersOf } from "./calls";
import type { Platform } from "./interfaces";

export type DesktopNotice = PushMessage;
const cursor = (value: unknown): value is string =>
  typeof value === "string" && /^\d{16}$/.test(value);

function notice(value: unknown): value is DesktopNotice {
  return (
    typeof value === "object" &&
    value !== null &&
    "title" in value &&
    typeof value.title === "string" &&
    "body" in value &&
    typeof value.body === "string" &&
    "path" in value &&
    typeof value.path === "string" &&
    "tag" in value &&
    cursor(value.tag)
  );
}

/** This key grants no session or live topics. */
export async function readDesktopNotifications(
  request: Platform["request"],
  key: string,
  after?: string,
  seen?: string[],
  quiet?: string[],
) {
  const path = `${pathOf("notification.desktop_read")}?input=${encodeURIComponent(JSON.stringify({ after, seen, quiet }))}`;
  const reply = await request(path, { method: "GET", headers: headersOf({ key }) });
  if (reply.status === 401) return { state: "unknown" } as const;
  if (reply.status === 403) return { state: "revoked" } as const;
  if (reply.status === 200) {
    const result: unknown = JSON.parse(reply.body);
    const value =
      result &&
      typeof result === "object" &&
      "ok" in result &&
      result.ok === true &&
      "value" in result &&
      result.value;
    if (
      value &&
      typeof value === "object" &&
      "through" in value &&
      cursor(value.through) &&
      "messages" in value &&
      Array.isArray(value.messages) &&
      value.messages.every(notice)
    ) {
      const checkpoint = "checkpoint" in value ? value.checkpoint : value.through;
      if (cursor(checkpoint) && checkpoint <= value.through)
        return {
          state: "ready",
          through: value.through,
          checkpoint,
          messages: value.messages,
        } as const;
    }
  }
  throw new Error("Couldn't read desktop notifications.");
}
