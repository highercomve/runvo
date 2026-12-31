import type { QueueRules, RunId } from "../types";

export const queueRules: QueueRules = {
  arrive(mode, holder, waiting, arriving) {
    const busy = holder !== undefined || waiting.length > 0;
    // biome-ignore format: tests/models look for this exact text
    if (mode === "skip") return busy ? { hold: false, replace: [], skip: true } : { hold: true, replace: [], skip: false };
    if (mode === "cancel_previous") {
      // biome-ignore format: tests/models look for this exact text
      const replace = [...(holder !== undefined && holder !== arriving ? [holder] : []), ...waiting.filter((run) => run !== arriving)];
      return { hold: holder === undefined || holder === arriving, replace, skip: false };
    }
    return { hold: !busy, replace: [], skip: false };
  },
};

export function release(
  holder: RunId | undefined,
  waiting: RunId[],
  done: RunId,
): { holder: RunId | undefined; waiting: RunId[] } {
  const rest = waiting.filter((run) => run !== done);
  if (holder !== undefined && holder !== done) return { holder, waiting: rest };
  const [next, ...remaining] = rest;
  return { holder: next, waiting: remaining };
}
