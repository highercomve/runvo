import type { Watched } from "./interfaces";

export function box<T>(first: T): Watched<T> & { set(value: T): void } {
  let value = first;
  const listeners = new Set<() => void>();
  return {
    now: () => value,
    changed(tell) {
      listeners.add(tell);
      return () => void listeners.delete(tell);
    },
    set(next) {
      if (Object.is(next, value)) return;
      value = next;
      for (const tell of [...listeners]) safely(tell);
    },
  };
}

/** Runs somebody else's handler: its bug must not stop whoever calls it. */
export function safely(work: () => void) {
  try {
    work();
  } catch {
    // Nowhere to tell: the client has no log.
  }
}
