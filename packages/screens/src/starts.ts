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
  let problems: Problem[] = [];
  let closed = false;
  let cancelExpiry = () => {};
  const state = box(read());

  function read() {
    const loaded = view.now();
    const recent =
      loaded.is === "ready"
        ? (loaded.value?.recent ?? []).filter((start) => start.expiresAt > timers.now())
        : [];
    return {
      items: loaded.is === "ready" ? (loaded.value?.items ?? []) : [],
      recent,
      pending: [...pending],
      problems,
    };
  }

  function update() {
    if (closed) return;
    const next = read();
    state.set(next);
    cancelExpiry();
    const expiresAt = next.recent.length
      ? Math.min(...next.recent.map((start) => start.expiresAt))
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
      problems = [];
      update();
      try {
        const result = await client.call("start.stop", { id });
        if (!result.ok) problems = result.problems;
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
