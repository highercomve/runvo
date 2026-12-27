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
      for (const tell of [...listeners]) tell();
    },
  };
}
