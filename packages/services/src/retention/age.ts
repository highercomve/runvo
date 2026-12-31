import type { Row } from "@runvo/ports";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const RESTART_DAYS = 14;

export const textRetentionEnded = (run: Row<"runs">, now: number) =>
  (run.facts.endedAt ?? run.end ?? run.begin) + RESTART_DAYS * DAY_MS <= now;
