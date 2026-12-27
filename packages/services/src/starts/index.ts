import { ok, reached, refuse } from "@runvo/core";
import type { Make, Starts } from "../interfaces";
import { byOwner, startRun } from "./request";

export const makeStarts: Make<Starts> = ({ store, clock }, all) => ({
  request: (tx, start) => startRun(tx, clock, all(), start),
  // Every start is decided at once until code is checked out, so none ever waits for this job.
  async check() {},

  async "start.now"(who, { pipeline, inputs, saved }, request) {
    if (saved !== undefined) return refuse("unavailable", "Saved inputs aren't available yet.");
    const started = store.change((tx) => startRun(tx, clock, all(), { pipeline, inputs, startKey: `page:${request}`, ...byOwner(who) }));
    if (started.ok) reached("server.start_saved");
    return started;
  },
  // Only triggers can be held, and there are none yet.
  "start.held": async () => ok({ items: [] }),
  "start.release": async () => refuse("unavailable", "There is nothing to release yet."),
});
