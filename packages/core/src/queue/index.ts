import type { QueueRules } from "../types";

export const queueRules: QueueRules = {
  arrive(mode, holder, waiting, arriving) {
    const busy = holder !== undefined || waiting.length > 0;
    if (mode === "skip") return busy ? { hold: false, replace: [], skip: true } : { hold: true, replace: [], skip: false };
    if (mode === "cancel_previous") {
      const replace = [...(holder !== undefined && holder !== arriving ? [holder] : []), ...waiting.filter((run) => run !== arriving)];
      return { hold: holder === undefined || holder === arriving, replace, skip: false };
    }
    return { hold: !busy, replace: [], skip: false };
  },
};
