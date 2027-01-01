import type { Operations } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { Problem, Result } from "@runvo/core";
import { box } from "./box";
import { scheduleAt, type TimerApi } from "./time";

export async function withWaitingConfirmation<T>(
  send: (confirmed?: boolean) => Promise<Result<T>>,
  confirm: (() => boolean) | undefined,
  closed: () => boolean,
): Promise<Result<T> | undefined> {
  const result = await send(confirm ? false : undefined);
  if (closed()) return;
  if (confirm && !result.ok && result.problems[0]?.code === "matching_start")
    return confirm() ? send(true) : undefined;
  return result;
}

export function openWaitingStarts(
  client: Client,
  target: Omit<Operations["start.waiting"]["in"], "recent">,
  timers: TimerApi,
) {
  const view = client.watch("start.waiting", { ...target, recent: true });
  const pending = new Set<string>();
  let failed: { id: string; problems: Problem[] } | undefined;
  let closed = false;
  let cancelExpiry = () => {};
  let snapshot: Operations["start.waiting"]["out"] | undefined;
  let serverOffset = 0;
  const state = box(read());

  function read() {
    const loaded = view.now();
    const value = loaded.is === "ready" ? loaded.value : undefined;
    // Keep the clock offset from when this response arrived, including while offline.
    if (value !== snapshot) {
      snapshot = value;
      serverOffset = value?.serverTime === undefined ? 0 : value.serverTime - timers.now();
    }
    const recent = (value?.recent ?? []).filter(
      (start) => start.expiresAt > timers.now() + serverOffset,
    );
    const items = value?.items ?? [];
    return {
      items,
      recent,
      pending: [...pending],
      // Once the start has ended in another way, nobody has to try again.
      problems: failed && items.some(({ id }) => id === failed?.id) ? failed.problems : [],
    };
  }

  function update() {
    if (closed) return;
    const next = read();
    state.set(next);
    cancelExpiry();
    const expiresAt = next.recent.length
      ? Math.min(...next.recent.map((start) => start.expiresAt)) - serverOffset
      : undefined;
    cancelExpiry = scheduleAt(expiresAt, update, timers);
  }

  const unsubscribe = view.changed(update);
  update();
  return {
    now: state.now,
    changed: state.changed,
    async stop(id: string) {
      if (closed || pending.has(id)) return;
      pending.add(id);
      failed = undefined;
      update();
      try {
        const result = await client.call("start.stop", { id });
        if (!result.ok) failed = { id, problems: result.problems };
      } finally {
        pending.delete(id);
        update();
      }
    },
    close() {
      closed = true;
      cancelExpiry();
      unsubscribe();
      view.close();
    },
  };
}
