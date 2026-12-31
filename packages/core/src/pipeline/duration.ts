import { ok, type Problem, type Result } from "../types";

const DURATION_UNITS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const MAX_DURATION_MS = 365 * 86_400_000;

/**
 * Parses durations like "30s", "5m", "2h", "7d", "1h30m" into milliseconds. Refuses zero, unsafe
 * numbers, or > 365 days.
 */
export function parseDuration(text: string): number | undefined {
  if (!text) return undefined;
  const match = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text);
  if (!match) return undefined;
  const units = ["d", "h", "m", "s"] as const;
  let total = 0;
  for (let i = 0; i < units.length; i++) {
    const raw = match[i + 1];
    const unit = units[i];
    if (raw === undefined || unit === undefined) continue;
    const count = Number(raw);
    if (!Number.isSafeInteger(count)) return undefined;
    const part = count * (DURATION_UNITS[unit] ?? 0);
    if (!Number.isSafeInteger(part)) return undefined;
    total += part;
    if (!Number.isSafeInteger(total)) return undefined;
  }
  return total > 0 && total <= MAX_DURATION_MS ? total : undefined;
}

/** Counts UTF-8 bytes without TextEncoder or Buffer so core stays portable across runtimes. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export const MAX_ENV_VALUE_BYTES = 100 * 1024;
export const MAX_ENV_TOTAL_BYTES = 1024 * 1024;
export const MAX_RUN_BYTES = 100 * 1024;

/**
 * Checks filled environment variables: at most 100 KB per value and 1 MB together (name and value
 * counted).
 */
export function envFits(env: Record<string, string>): Result<null> {
  const problems: Problem[] = [];
  let totalBytes = 0;
  for (const [key, val] of Object.entries(env)) {
    const valueBytes = utf8Length(val);
    const keyBytes = utf8Length(key);
    totalBytes += keyBytes + 1 + valueBytes;
    if (valueBytes > MAX_ENV_VALUE_BYTES) {
      problems.push({
        code: "invalid",
        text: `Environment variable "${key}" is larger than 100 KB`,
        at: { field: `env.${key}` },
      });
    }
  }
  if (totalBytes > MAX_ENV_TOTAL_BYTES) {
    problems.push({
      code: "invalid",
      text: "Environment variables together are larger than 1 MB",
      at: { field: "env" },
    });
  }
  return problems.length > 0 ? { ok: false, problems } : ok(null);
}
