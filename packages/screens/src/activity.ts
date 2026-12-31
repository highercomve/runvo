import type * as c from "@runvo/core";
import { ok, refuse } from "@runvo/core";
import { box } from "./box";
import type { ActivityScreen, OpenScreen } from "./interfaces";

const KNOWN_KINDS = new Set<string>([
  "message",
  "thinking",
  "tool_call",
  "mcp_call",
  "command",
  "file_edit",
  "search",
  "subagent",
  "permission",
  "question",
  "memory",
  "plan",
  "usage",
  "error",
  "unknown",
]);

/** Normalizes any activity kind so an unknown kind from a newer CLI never breaks the page. */
export function safeActivityKind(kind: unknown): c.ActivityKind {
  return typeof kind === "string" && KNOWN_KINDS.has(kind) ? (kind as c.ActivityKind) : "unknown";
}

function asSearchText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function matchesQuery(activity: c.Activity, needle: string): boolean {
  if (!needle) return true;
  if (activity.title.toLowerCase().includes(needle)) return true;
  if (String(activity.kind).toLowerCase().includes(needle)) return true;
  if (activity.input !== undefined && asSearchText(activity.input).toLowerCase().includes(needle))
    return true;
  if (activity.result !== undefined && asSearchText(activity.result).toLowerCase().includes(needle))
    return true;
  return false;
}

/**
 * Flattens activities into tree order nested by `parent`, guarding against cycles and missing
 * parents.
 */
export function buildTree(list: c.Activity[]): { activity: c.Activity; depth: number }[] {
  const byId = new Map<string, c.Activity>();
  const children = new Map<string, c.Activity[]>();
  const roots: c.Activity[] = [];

  for (const item of list) byId.set(item.id, item);
  for (const item of list) {
    if (item.parent && item.parent !== item.id && byId.has(item.parent)) {
      const bucket = children.get(item.parent);
      if (bucket) bucket.push(item);
      else children.set(item.parent, [item]);
    } else {
      roots.push(item);
    }
  }

  const out: { activity: c.Activity; depth: number }[] = [];
  const visited = new Set<string>();
  const stack: { item: c.Activity; depth: number }[] = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    const r = roots[i];
    if (r) stack.push({ item: r, depth: 0 });
  }
  while (stack.length > 0) {
    const next = stack.pop();
    if (!next || visited.has(next.item.id)) continue;
    visited.add(next.item.id);
    out.push({ activity: next.item, depth: next.depth });
    const kids = children.get(next.item.id);
    if (kids) {
      const kidDepth = Math.min(next.depth + 1, 8);
      for (let i = kids.length - 1; i >= 0; i--) {
        const kid = kids[i];
        if (kid && !visited.has(kid.id)) stack.push({ item: kid, depth: kidDepth });
      }
    }
  }
  // Safety net: include anything in a cycle that wasn't reached from roots.
  for (const item of list) {
    if (!visited.has(item.id)) out.push({ activity: item, depth: 0 });
  }
  return out;
}

export const openActivity: OpenScreen<c.AttemptId, ActivityScreen> = (client, _device, attempt) => {
  const byId = new Map<string, c.Activity>();
  /** How many bytes of an activity aren't here. */
  const held = new Map<string, number>();
  /** The ones whose missing part has the words that are searched for. */
  let found = new Set<string>();
  /** Counts what makes the server's answer old. */
  let wanted = 0;
  let searching = false;
  const order: string[] = [];
  const opened = new Set<string>();
  let only: c.ActivityKind[] | undefined;
  let errorsOnly = false;
  let query = "";
  let follow = true;
  let loading = true;
  let problems: c.Problem[] = [];
  let closed = false;
  let reloadSeq = 0;

  const upsert = ({ held: bytes, ...raw }: c.Activity & { held?: number }) => {
    if (bytes) held.set(raw.id, bytes);
    else held.delete(raw.id);
    const item: c.Activity = {
      ...raw,
      kind: safeActivityKind(raw.kind),
      title: typeof raw.title === "string" ? raw.title : "",
      status:
        raw.status === "running" || raw.status === "done" || raw.status === "failed"
          ? raw.status
          : "done",
    };
    if (!byId.has(item.id)) order.push(item.id);
    byId.set(item.id, item);
  };

  const compute = () => {
    const all: c.Activity[] = [];
    for (const id of order) {
      const item = byId.get(id);
      if (item) all.push(item);
    }
    const onlySet = only && only.length > 0 ? new Set(only) : undefined;
    const needle = query.trim().toLowerCase();
    const filtering = Boolean(onlySet || errorsOnly || needle);

    let ordered: { activity: c.Activity; depth: number }[];
    if (!filtering) {
      ordered = buildTree(all);
    } else {
      const tree = buildTree(all);
      ordered = tree.filter(({ activity }) => {
        if (onlySet && !onlySet.has(safeActivityKind(activity.kind))) return false;
        if (
          errorsOnly &&
          activity.status !== "failed" &&
          safeActivityKind(activity.kind) !== "error"
        )
          return false;
        if (needle && !found.has(activity.id) && !matchesQuery(activity, needle)) return false;
        return true;
      });
    }

    return {
      items: ordered.map(({ activity, depth }) => ({
        activity,
        depth,
        open: opened.has(activity.id),
        ...(held.has(activity.id) && { held: held.get(activity.id) }),
      })),
      filtering,
      ...(only !== undefined && { only }),
      errorsOnly,
      follow,
      query,
      total: order.length,
      loading,
      problems,
    };
  };

  const state = box(compute());
  const update = () => {
    if (!closed) state.set(compute());
  };

  /** Every page of it, or nothing once `stopped`. */
  async function load(
    more: { words?: string },
    stopped: () => boolean,
  ): Promise<c.Result<(c.Activity & { held?: number })[]> | undefined> {
    const items: (c.Activity & { held?: number })[] = [];
    let next: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 200; page++) {
      const result = await client.call("run.activity", {
        attempt,
        ...more,
        ...(next !== undefined && { next }),
      });
      if (stopped()) return undefined;
      if (!result.ok) return result;
      items.push(...result.value.items);
      next = result.value.next;
      if (!next || seen.has(next)) break;
      seen.add(next);
    }
    return ok(items);
  }

  /**
   * What isn't here can only be searched by the server. It is asked once at a time, however fast
   * somebody types.
   */
  async function searchHeld() {
    wanted++;
    if (searching) return;
    searching = true;
    try {
      for (let asked = 0; asked !== wanted && !closed; ) {
        asked = wanted;
        const words = query.trim().slice(0, 200);
        if (!words || !held.size) continue;
        const result = await load({ words }, () => closed);
        if (!result || asked !== wanted) continue;
        if (result.ok) found = new Set(result.value.map(({ id }) => id));
        else problems = result.problems;
        update();
      }
    } finally {
      searching = false;
    }
  }

  const loadAll = async (reset: boolean) => {
    const seq = ++reloadSeq;
    loading = true;
    problems = [];
    update();
    try {
      const fresh = await load({}, () => closed || seq !== reloadSeq);
      if (!fresh) return;
      if (!fresh.ok) {
        problems = fresh.problems;
        return;
      }
      if (reset) {
        byId.clear();
        held.clear();
        order.length = 0;
      }
      for (const item of fresh.value) upsert(item);
      void searchHeld();
    } finally {
      if (seq === reloadSeq) {
        loading = false;
        update();
      }
    }
  };

  void loadAll(false);

  const stopLive = client.live.follow([{ activity: attempt }], (event) => {
    if (event.is === "start_over") {
      void loadAll(true);
      return;
    }
    if (event.is === "activity" && event.attempt === attempt) {
      upsert({ ...event.activity, held: event.held });
      if (event.held) void searchHeld();
      update();
    }
  });

  return {
    now: state.now,
    changed: state.changed,
    show(nextOnly) {
      only = nextOnly && nextOnly.length > 0 ? nextOnly : undefined;
      update();
    },
    errorsOnly(on) {
      errorsOnly = on;
      update();
    },
    toggle(id) {
      if (opened.has(id)) opened.delete(id);
      else opened.add(id);
      update();
    },
    search(words) {
      query = words;
      found = new Set();
      void searchHeld();
      update();
    },
    async whole(id) {
      const result = await client.call("run.activity", { attempt, one: id });
      if (!result.ok) return result;
      const [activity] = result.value.items;
      return activity ? ok(activity) : refuse("not_found", "This is no longer there.");
    },
    setFollow(on) {
      follow = on;
      update();
    },
    close() {
      closed = true;
      stopLive();
    },
  };
};
