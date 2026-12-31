import type { StepView } from "@runvo/api";
import type * as c from "@runvo/core";
import { box } from "./box";
import type { LogScreen, OpenScreen } from "./interfaces";

const PAGE = 500;
const MAX_LINES = 20_000;

export function logLineTone(
  stream: c.LogLine["stream"],
  step: Pick<StepView, "state" | "begin">,
  isMatch: boolean,
): "normal" | "error" | "match" {
  if (isMatch) return "match";
  // A new attempt without an execution can still show the previous attempt's log.
  return stream === "err" && step.state === "failed" && step.begin !== undefined
    ? "error"
    : "normal";
}

function findMatches(lines: c.LogLine[], query: string): number[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const found: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line?.text.toLowerCase().includes(needle)) found.push(i);
  }
  return found;
}

function mergeLines(
  existing: c.LogLine[],
  incoming: c.LogLine[],
  trimFrom: "head" | "tail" | "none",
): c.LogLine[] {
  const byPosition = new Map<number, c.LogLine>();
  for (const line of existing) byPosition.set(line.position, line);
  for (const line of incoming) byPosition.set(line.position, line);
  const sorted = [...byPosition.values()].sort((a, b) => a.position - b.position);
  if (sorted.length > MAX_LINES && trimFrom !== "none") {
    return trimFrom === "head"
      ? sorted.slice(sorted.length - MAX_LINES)
      : sorted.slice(0, MAX_LINES);
  }
  return sorted;
}

export const openLog: OpenScreen<c.ExecutionId, LogScreen> = (client, _device, execution) => {
  let lines: c.LogLine[] = [];
  let lastPosition: number | undefined;
  let follow = true;
  let over = false;
  let loadedTail = false;
  let ended = false;
  let missing: string | undefined;
  let query = "";
  let found: number[] = [];
  let matchIndex = -1;
  let closed = false;
  let catchingUp = false;
  const pendingGaps: { from: number; stopAt?: number }[] = [];

  const updateMatches = (resetIndex: boolean) => {
    found = findMatches(lines, query);
    if (found.length === 0) matchIndex = -1;
    else if (resetIndex || matchIndex < 0) matchIndex = 0;
    else if (matchIndex >= found.length) matchIndex = found.length - 1;
  };

  const state = box({
    lines,
    follow,
    over,
    ...(missing !== undefined && { missing }),
    found,
    matchIndex,
    loadedTail,
  });
  const update = () => {
    if (closed) return;
    state.set({
      lines,
      follow,
      over,
      ...(missing !== undefined && { missing }),
      found,
      matchIndex,
      loadedTail,
    });
  };

  const applyLines = (incoming: c.LogLine[], trimFrom: "head" | "tail" | "none") => {
    for (const line of incoming) {
      if (lastPosition === undefined || line.position > lastPosition) lastPosition = line.position;
    }
    lines = mergeLines(lines, incoming, trimFrom);
    updateMatches(false);
  };

  const load = async (from: number) => {
    const result = await client.call("run.log", { execution, from });
    if (closed) return;
    if (!result.ok) {
      missing = result.problems.map((p) => p.text).join(" ");
      update();
      return;
    }
    missing = result.value.missing;
    if (from < 0) loadedTail = true;
    applyLines(result.value.lines, follow ? "head" : "tail");
    over = result.value.over;
    update();
  };

  const enqueueGap = (from: number, stopAt?: number) => {
    const exists = pendingGaps.some((g) => g.from === from && g.stopAt === stopAt);
    if (!exists) pendingGaps.push({ from, ...(stopAt !== undefined && { stopAt }) });
    void drainGaps();
  };

  const drainGaps = async () => {
    if (catchingUp || closed) return;
    catchingUp = true;
    try {
      while (pendingGaps.length > 0 && !closed) {
        const gap = pendingGaps.shift();
        if (!gap) break;
        let cursor = gap.from;
        for (let page = 0; page < 40 && !closed; page++) {
          const result = await client.call("run.log", { execution, from: cursor });
          if (closed) return;
          if (!result.ok) {
            missing = result.problems.map((p) => p.text).join(" ");
            // Put the unfinished range back so start_over or the next event retries it.
            pendingGaps.unshift({
              from: cursor,
              ...(gap.stopAt !== undefined && { stopAt: gap.stopAt }),
            });
            update();
            return;
          }
          missing = result.value.missing;
          applyLines(result.value.lines, follow ? "head" : "tail");
          over = result.value.over;
          update();
          const next = result.value.next;
          if (
            result.value.lines.length === 0 ||
            next <= cursor ||
            (gap.stopAt !== undefined && next >= gap.stopAt) ||
            result.value.over
          ) {
            break;
          }
          cursor = next;
        }
      }
    } finally {
      catchingUp = false;
    }
  };

  void load(-PAGE);

  const stopLive = client.live.follow([{ log: execution }], (event) => {
    if (event.is === "start_over") {
      if (lastPosition === undefined) {
        void load(-PAGE);
      } else {
        enqueueGap(lastPosition + 1);
      }
      return;
    }
    if (event.is === "log" && event.execution === execution && event.lines.length > 0) {
      const sortedIncoming = [...event.lines].sort((a, b) => a.position - b.position);
      const firstIncoming = sortedIncoming[0]?.position;
      const prevLast = lastPosition;
      const hasGap =
        prevLast !== undefined && firstIncoming !== undefined && firstIncoming > prevLast + 1;
      applyLines(sortedIncoming, follow ? "head" : "tail");
      update();
      if (hasGap && prevLast !== undefined && firstIncoming !== undefined) {
        enqueueGap(prevLast + 1, firstIncoming);
      }
    }
  });

  return {
    now: state.now,
    changed: state.changed,
    follow(on) {
      follow = on;
      update();
    },
    earlier() {
      const first = lines[0]?.position;
      if (first === undefined) {
        void load(-PAGE);
        return;
      }
      if (first <= 0) return;
      void load(Math.max(0, first - PAGE));
    },
    search(words) {
      query = words;
      updateMatches(true);
      if (words.trim() && found.length > 0) follow = false;
      update();
    },
    nextMatch() {
      if (found.length === 0) return;
      follow = false;
      matchIndex = (matchIndex + 1) % found.length;
      update();
    },
    prevMatch() {
      if (found.length === 0) return;
      follow = false;
      matchIndex = (matchIndex - 1 + found.length) % found.length;
      update();
    },
    setEnded(isEnded) {
      if (isEnded && !ended) {
        ended = true;
        if (lastPosition !== undefined) enqueueGap(lastPosition + 1);
        else void load(-PAGE);
      } else {
        ended = isEnded;
      }
    },
    close() {
      closed = true;
      stopLive();
    },
  };
};
