import type { Watched } from "@runvo/client";

/** Small reactive value for screen state. */
export function box<T>(initial: T): Watched<T> & { set(next: T): void } {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    now: () => value,
    changed(tell) {
      listeners.add(tell);
      return () => {
        listeners.delete(tell);
      };
    },
    set(next) {
      value = next;
      for (const tell of [...listeners]) tell();
    },
  };
}
