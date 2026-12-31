import type { Clock } from "@runvo/ports";

/**
 * Time stands still until a test moves it. Ids are valid UUIDv7 and count up, so tests can compare
 * them.
 */
export function fakeClock(
  start = Date.UTC(2027, 0, 1),
): Clock & { pass(milliseconds: number): void } {
  let now = start;
  let made = 0;
  let timers: { at: number; work: () => void }[] = [];
  return {
    now: () => now,
    newId() {
      const count = (++made).toString(16).padStart(12, "0");
      const time = now.toString(16).padStart(12, "0");
      return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${count}`;
    },
    secret: () => new Bun.CryptoHasher("sha256").update(`fake ${++made}`).digest("hex"),
    after(milliseconds, work) {
      const timer = { at: now + milliseconds, work };
      timers.push(timer);
      return () => {
        timers = timers.filter((t) => t !== timer);
      };
    },
    pass(milliseconds) {
      const end = now + milliseconds;
      for (;;) {
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((t) => t !== next);
        now = Math.max(now, next.at);
        next.work();
      }
      now = end;
    },
  };
}
