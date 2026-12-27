import { ok, reached, refuse } from "@runvo/core";
import type { Make, Starts } from "../interfaces";
import { checkStart } from "./check";
import { byOwner, startRun } from "./request";

export const makeStarts: Make<Starts> = (ports, all) => ({
  request: (tx, start) => startRun(tx, ports.clock, all(), start),
  check: (start) => checkStart(ports, all(), start),

  async "start.now"(who, { pipeline, inputs, saved, version }, request) {
    if (saved !== undefined) return refuse("unavailable", "Saved inputs aren't available yet.");
    const started = ports.store.change((tx) => startRun(tx, ports.clock, all(), { pipeline, inputs, startKey: `page:${request}`, ...byOwner(who) }, undefined, version));
    if (started.ok) reached("server.start_saved");
    return started;
  },
  async "start.get"(_who, { id }) {
    const row = ports.store.read((tx) => tx.table("start_requests").get(id));
    if (!row) return refuse("not_found", "There is no such start request.");
    const state = row.state === "held" ? "checking" : row.state === "skipped" ? "refused" : row.state;
    return ok({
      state,
      ...(row.problem && { problem: row.problem }),
      ...(state === "checking" && row.reason && { reason: row.reason }),
      ...(row.run && { run: row.run }),
    });
  },
  // Only triggers can be held, and there are none yet.
  "start.held": async () => ok({ items: [] }),
  "start.release": async () => refuse("unavailable", "There is nothing to release yet."),
});
