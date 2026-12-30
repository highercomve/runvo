import { ok, reached, refuse } from "@runvo/core";
import type { Make, Starts } from "../interfaces";
import { telegramChange } from "../notifications/telegram/decisions";
import { savedInputsOf } from "../pipelines";
import { discardOrStart } from "../triggers/http";
import { isTextReview } from "../triggers/text-review";
import { checkStart } from "./check";
import { byOwner, startKeyOf, startRun } from "./request";

export const makeStarts: Make<Starts> = (ports, all) => ({
  request: (tx, start) => startRun(tx, ports.clock, all(), start),
  check: (start) => checkStart(ports, all(), start),

  async "start.now"(who, { pipeline, inputs, saved, version }, request) {
    const startKey = startKeyOf("page", who, request);
    const started = telegramChange(
      ports.store,
      ports.clock,
      who,
      request,
      "start.now",
      pipeline,
      (tx) => {
        let resolvedInputs = inputs;
        const existed = tx.table("start_requests").get(startKey);
        // A repeated request gets its first answer, also when the set has gone meanwhile.
        if (saved !== undefined && !existed) {
          const stored = savedInputsOf(tx, pipeline).find((entry) => entry.name === saved)?.values;
          if (!stored) return refuse("not_found", `There is no saved input set "${saved}".`);
          const merged = Object.create(null) as Record<string, (typeof inputs)[string]>;
          for (const [key, value] of Object.entries(stored)) merged[key] = value;
          for (const [key, value] of Object.entries(inputs)) merged[key] = value;
          resolvedInputs = merged;
        }
        const result = startRun(
          tx,
          ports.clock,
          all(),
          { pipeline, inputs: resolvedInputs, startKey, ...byOwner(who) },
          undefined,
          version,
        );
        if (
          who.key?.may === "use_everything" &&
          !result.ok &&
          result.problems[0]?.code === "changed_meanwhile"
        ) {
          const latest = tx.table("pipelines").get(pipeline)?.version;
          if (latest !== undefined)
            return refuse(
              "changed_meanwhile",
              `This pipeline is now version ${latest}. Load it again.`,
            );
        }
        if (result.ok && !existed)
          tx.table("audit").add({
            id: ports.clock.newId(),
            at: ports.clock.now(),
            by: who.actor,
            entry: who.entry,
            action: "start.now",
            about: pipeline,
            allowed: true,
            ...(who.key && { key: who.key.name }),
          });
        return result;
      },
    );
    if (started.ok) reached("server.start_saved");
    return started;
  },
  async "start.get"(who, { id }) {
    const { row, pipeline } = ports.store.read((tx) => {
      const row = tx.table("start_requests").get(id);
      return { row, pipeline: row && tx.table("pipelines").get(row.pipeline) };
    });
    if (!row) return refuse("not_found", "There is no such start request.");
    const state =
      row.state === "held" || row.state === "pending"
        ? "checking"
        : row.state === "skipped"
          ? "refused"
          : row.state;
    if (
      who.entry === "main_agent" &&
      (row.origin.starter !== "owner" || row.origin.text.length || row.outside)
    )
      return ok({ state, run: row.run, reason: "Runvo hides text from events by strangers." });
    return ok({
      state,
      ...(row.problem && { problem: row.problem }),
      ...(state === "refused" &&
        pipeline && { target: { project: pipeline.project, pipeline: pipeline.id } }),
      ...(state === "checking" && row.reason && { reason: row.reason }),
      ...(row.run && { run: row.run }),
    });
  },
  async "start.held"(who, { project, next, recovered }) {
    return ok(
      ports.store.read((tx) => {
        const rows = tx
          .table("start_requests")
          .find({ state: "held" })
          .filter(
            (row) =>
              (row.httpTrigger || row.runTrigger) &&
              (who.key?.may !== "use_everything" || (!row.outside && !isTextReview(row))) &&
              (!recovered || (row.githubRecoveryHold && !row.githubTapped && !isTextReview(row))) &&
              (!next || row.id < next) &&
              (!project || tx.table("pipelines").get(row.pipeline)?.project === project),
          );
        const items = rows.slice(0, 50).flatMap((row) => {
          const trigger = row.httpTrigger ?? row.runTrigger;
          if (!trigger) return [];
          const canStart =
            recovered &&
            row.githubPaused === true &&
            tx.table("triggers").get(trigger)?.on === true;
          return [
            {
              id: row.id,
              trigger,
              at: row.at,
              about:
                who.entry === "main_agent"
                  ? "Runvo hides text from events by strangers."
                  : (row.reason ?? "Held."),
              ...(recovered && {
                event: who.entry === "main_agent" ? undefined : row.githubEvent,
                canStart: !!canStart,
                recoveredAt: row.githubRecoveredAt,
              }),
            },
          ];
        });
        return { items, ...(rows.length > 50 && { next: items.at(-1)?.id }) };
      }),
    );
  },
  async "start.release"(who, input) {
    return discardOrStart(ports, all(), who, input);
  },
});
