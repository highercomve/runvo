import { ok, reached, refuse } from "@runvo/core";
import type { Make, Starts } from "../interfaces";
import { savedInputsOf } from "../pipelines";
import { checkStart } from "./check";
import { byOwner, startRun } from "./request";

export const makeStarts: Make<Starts> = (ports, all) => ({
  request: (tx, start) => startRun(tx, ports.clock, all(), start),
  check: (start) => checkStart(ports, all(), start),

  async "start.now"(who, { pipeline, inputs, saved, version }, request) {
    const startKey = `page:${request}`;
    const started = ports.store.change((tx) => {
      const before = tx.table("start_requests").get(startKey);
      if (before?.run) return ok({ run: before.run });
      if (before?.state === "checking") return ok({ checking: before.id });
      if (before?.state === "refused") return refuse("unavailable", before.problem ?? "This start was refused.");
      if (before?.state === "skipped") return refuse("not_allowed", before.problem ?? "Skipped because another run with the same key is already running or waiting.");
      let resolvedInputs = inputs;
      if (saved !== undefined) {
        const stored = savedInputsOf(tx, pipeline).find((entry) => entry.name === saved)?.values;
        if (!stored) return refuse("not_found", `There is no saved input set "${saved}".`);
        const merged = Object.create(null) as Record<string, (typeof inputs)[string]>;
        for (const [key, value] of Object.entries(stored)) merged[key] = value;
        for (const [key, value] of Object.entries(inputs)) merged[key] = value;
        resolvedInputs = merged;
      }
      return startRun(tx, ports.clock, all(), { pipeline, inputs: resolvedInputs, startKey, ...byOwner(who) }, undefined, version);
    });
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
