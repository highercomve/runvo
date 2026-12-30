import type { ProviderId } from "../types/events";

export function providerId(value: unknown): value is ProviderId {
  return typeof value === "number"
    ? Number.isSafeInteger(value) && value > 0
    : typeof value === "string" &&
        /^[1-9]\d{15,24}$/.test(value) &&
        !Number.isSafeInteger(Number(value));
}

/** Keep the original digits of JSON numbers that JavaScript cannot represent exactly. */
export function exactJson(text: string, numberStrings?: WeakMap<object, Set<string>>): unknown {
  return JSON.parse(text, function (this: object, key, value, context?: { source?: string }) {
    if (typeof value !== "number" || !context?.source) return value;
    const digits =
      context.source
        .split(/[eE]/)[0]
        ?.replace(/\D/g, "")
        .replace(/^0+|0+$/g, "") ?? "";
    const needsString =
      !Number.isFinite(value) ||
      (value === 0 && digits.length > 0) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
      (digits.length > 15 && String(value) !== context.source);
    if (!needsString) return value;
    if (numberStrings) {
      const keys = numberStrings.get(this) ?? new Set<string>();
      keys.add(key);
      numberStrings.set(this, keys);
    }
    return context.source;
  });
}
