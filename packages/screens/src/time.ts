const MAX_TIMER_STEP_MS = 2_000_000_000;

export type TimerApi = {
  now(): number;
  later(ms: number, work: () => void): () => void;
};

/**
 * Schedules `onDue` for `until`, stepping in chunks under the 24.8-day `setTimeout` limit.
 * Returns a cancel function.
 */
export function scheduleAt(
  until: number | undefined,
  onDue: () => void,
  timers: TimerApi,
): () => void {
  if (until === undefined) return () => {};
  let cancelStep = () => {};
  let cancelled = false;
  const arm = () => {
    if (cancelled) return;
    const remaining = until - timers.now();
    if (remaining <= 0) {
      onDue();
      return;
    }
    cancelStep = timers.later(Math.min(remaining, MAX_TIMER_STEP_MS), arm);
  };
  arm();
  return () => {
    cancelled = true;
    cancelStep();
  };
}
