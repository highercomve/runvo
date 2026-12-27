import type { Clock } from "@runvo/ports";

export const realClock: Clock = {
  now: () => Date.now(),
  newId: () => Bun.randomUUIDv7(),
  secret: () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
  after(milliseconds, work) {
    const timer = setTimeout(work, milliseconds);
    return () => clearTimeout(timer);
  },
};
