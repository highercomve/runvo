import type { ProviderId } from "../types/events";

export function providerId(value: unknown): value is ProviderId {
  return typeof value === "number" ? Number.isSafeInteger(value) && value > 0 : typeof value === "string" && /^[1-9]\d{15,24}$/.test(value) && !Number.isSafeInteger(Number(value));
}

/** Keep the original digits of JSON numbers that JavaScript cannot represent exactly. */
export function exactJson(text: string): unknown {
  return JSON.parse(text, (_key, value, context?: { source?: string }) => {
    if (typeof value !== "number" || !context?.source) return value;
    const digits =
      context.source
        .split(/[eE]/)[0]
        ?.replace(/\D/g, "")
        .replace(/^0+|0+$/g, "") ?? "";
    return !Number.isFinite(value) || (value === 0 && digits.length > 0) || (Number.isInteger(value) && !Number.isSafeInteger(value)) || (digits.length > 15 && String(value) !== context.source)
      ? context.source
      : value;
  });
}
