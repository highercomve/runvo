import type * as c from "@runvo/core";
import { box } from "./box";
import type { LogScreen, OpenScreen } from "./interfaces";

const PAGE = 500;
const MAX_LINES = 20_000;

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

function mergeLines(existing: c.LogLine[], incoming: c.LogLine[], cap: boolean): c.LogLine[] {
  const byPosition = new Map<number, c.LogLine>();
  for (const line of existing) byPosition.set(line.position, line);
  for (const line of incoming) byPosition.set(line.position, line);
  const sorted = [...byPosition.values()].sort((a, b) => a.position - b.position);
  if (cap && sorted.length > MAX_LINES) {
    return sorted.slice(sorted.length - MAX_LINES);
  }
  return sorted;
}

export const openLog: OpenScreen<c.ExecutionId, LogScreen> = (client, _device, execution) => {
  let lines: c.LogLine[] = [];
  let follow = true;
  let over = false;
  let missing: string | undefined;
  let query = "";
  let closed = false;
  let catchingUp = false;

  const state = box({ lines, follow, over, ...(missing !== undefined && { missing }), found: [] as number[] });
  const update = () => {
    if (closed) return;
    state.set({
      lines,
      follow,
      over,
      ...(missing !== undefined && { missing }),
      found: findMatches(lines, query),
    });
  };

  const load = async (from: number) => {
    const result = await client.call("run.log", { execution, from });
    if (closed) return;
    if (!result.ok) {
      missing = result.problems.map((p) => p.text).join(" ");
      update();
      return;
    }
    lines = mergeLines(lines, result.value.lines, from < 0 && follow);
    over = result.value.over;
    missing = result.value.missing;
    update();
  };

  const catchUp = async (fromPos: number, stopAt?: number) => {
    if (catchingUp || closed) return;
    catchingUp = true;
    try {
      let cursor = fromPos;
      for (let page = 0; page < 40 && !closed; page++) {
        const result = await client.call("run.log", { execution, from: cursor });
        if (closed) return;
        if (!result.ok) {
          missing = result.problems.map((p) => p.text).join(" ");
          update();
          return;
        }
        lines = mergeLines(lines, result.value.lines, follow);
        over = result.value.over;
        missing = result.value.missing;
        update();
        const next = result.value.next;
        if (result.value.lines.length === 0 || next <= cursor || (stopAt !== undefined && next >= stopAt) || result.value.over) {
          break;
        }
        cursor = next;
      }
    } finally {
      catchingUp = false;
    }
  };

  void load(-PAGE);

  const stopLive = client.live.follow([{ log: execution }], (event) => {
    if (event.is === "start_over") {
      if (lines.length === 0) {
        void load(-PAGE);
      } else {
        const last = lines.at(-1)?.position;
        void catchUp(last !== undefined ? last + 1 : 0);
      }
      return;
    }
    if (event.is === "log" && event.execution === execution && event.lines.length > 0) {
      const sortedIncoming = [...event.lines].sort((a, b) => a.position - b.position);
      const firstIncoming = sortedIncoming[0]?.position;
      const lastLoaded = lines.at(-1)?.position;
      const hasGap = lastLoaded !== undefined && firstIncoming !== undefined && firstIncoming > lastLoaded + 1;
      lines = mergeLines(lines, sortedIncoming, follow);
      update();
      if (hasGap && firstIncoming !== undefined && lastLoaded !== undefined) {
        void catchUp(lastLoaded + 1, firstIncoming);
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
      update();
    },
    close() {
      closed = true;
      stopLive();
    },
  };
};
