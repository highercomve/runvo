import type { SentActivity } from "@runvo/api";
import type { Activity } from "@runvo/core";

/** More than this of a call is sent only once it is opened. */
const LARGE = 20_000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");

/** What a line about the call needs: names and numbers, but no long text. */
function brief(value: unknown): unknown {
  if (typeof value === "string") return value.length > 300 ? undefined : value;
  if (Array.isArray(value)) return value.map(brief);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, brief(item)]));
  return value;
}

export function lighten(activity: Activity): SentActivity {
  const held = bytes(activity.input) + bytes(activity.result);
  if (held <= LARGE) return { activity };
  const { input, result, ...rest } = activity;
  const kept = brief(input);
  const why =
    activity.status === "failed" && typeof result === "string" ? result.slice(0, 300) : undefined;
  return {
    activity: {
      ...rest,
      ...(bytes(kept) <= LARGE && { input: kept }),
      ...(why && { result: why }),
    },
    held,
  };
}
