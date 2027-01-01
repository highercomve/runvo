import type { Operations, WaitingStart } from "@runvo/api";
import { type Caller, ok, reached, refuse } from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import type { Make, Starts } from "../interfaces";
import { telegramChange } from "../notifications/telegram/decisions";
import { allowsPipeline, allowsProject } from "../people";
import { savedInputsOf } from "../pipelines";
import { formatStartedBy } from "../triggers";
import { discardOrStart } from "../triggers/http";
import { canReadOutside, isTextReview } from "../triggers/text-review";
import { checkStart, stopCheckingStart } from "./check";
import { byOwner, startKeyOf, startRun } from "./request";

const RECENT_MS = 5 * 60_000;

function requestedAt(row: Row<"start_requests">) {
  if (!row.outsideAgain) return row.at;
  if (row.outsideAgain.requestedAt !== undefined) return row.outsideAgain.requestedAt;
  // Older restart reviews kept the event time. The review's UUID was made at the restart.
  const stamp = /:([\da-f]{8})-([\da-f]{4})-7[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/i.exec(row.id);
  return stamp ? Number.parseInt(`${stamp[1]}${stamp[2]}`, 16) : row.at;
}

function restartedRun(row: Row<"start_requests">) {
  const again = row.outsideAgain;
  return (
    row.restartOf ??
    (row.outsideApproved && again && !again.step && !again.button ? again.run : undefined)
  );
}

function visible(tx: ReadTx, who: Caller, row: Row<"start_requests">) {
  const restartOf = restartedRun(row);
  return (
    canReadOutside(who) ||
    (!row.outside &&
      !isTextReview(row) &&
      !row.outsideEvent &&
      !row.origin.text.length &&
      (!restartOf || tx.table("runs").get(restartOf)?.trust === "trusted") &&
      (!row.run || tx.table("runs").get(row.run)?.trust === "trusted"))
  );
}

export const makeStarts: Make<Starts> = (ports, all) => ({
  request: (tx, start) => startRun(tx, ports.clock, all(), start),
  check: (start) => checkStart(ports, all(), start),

  async "start.now"(who, { pipeline, inputs, saved, version, confirmWaiting }, request) {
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
          { pipeline, inputs: resolvedInputs, startKey, confirmWaiting, ...byOwner(who) },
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
  async "start.waiting"(who, { project, pipeline, restartOf, recent }) {
    return ok(
      ports.store.read((tx): Operations["start.waiting"]["out"] => {
        const table = tx.table("start_requests");
        const scope = pipeline ?? (restartOf && tx.table("runs").get(restartOf)?.pipeline);
        if (restartOf && !scope) return { items: [], ...(recent && { recent: [] }) };
        const find = (state: Row<"start_requests">["state"]) =>
          table.find({ state, pipeline: scope });
        const now = ports.clock.now();
        const items: WaitingStart[] = [];
        const finished: NonNullable<Operations["start.waiting"]["out"]["recent"]> = [];
        const checking = [...find("checking"), ...find("pending")].sort(
          (a, b) => requestedAt(b) - requestedAt(a) || a.id.localeCompare(b.id),
        );
        const rows = recent
          ? [
              ...checking,
              ...[...find("started"), ...find("refused"), ...find("skipped")]
                .filter(
                  (row) => row.checkEndedAt !== undefined && row.checkEndedAt + RECENT_MS > now,
                )
                .sort((a, b) => (b.checkEndedAt ?? b.at) - (a.checkEndedAt ?? a.at)),
            ]
          : checking;
        for (const row of rows) {
          const pipe = tx.table("pipelines").get(row.pipeline);
          const previous = restartedRun(row);
          if (
            !pipe ||
            row.githubEvent === "Connection test" ||
            row.textCheck ||
            (restartOf && previous !== restartOf) ||
            (project && pipe.project !== project) ||
            !allowsProject(who, pipe.project) ||
            !allowsPipeline(who, pipe.id) ||
            !visible(tx, who, row)
          )
            continue;
          const at = requestedAt(row);
          const common = {
            id: row.id,
            name: pipe.name,
            project: pipe.project,
            pipeline: pipe.id,
            at,
          };
          if (row.state === "checking" || row.state === "pending") {
            const restartAt = previous ? tx.table("runs").get(previous)?.begin : undefined;
            items.push({
              ...common,
              startedBy: row.keyName ? `Key ${row.keyName}` : formatStartedBy(tx, row.by, at),
              ...(previous && { restartOf: previous }),
              ...(restartAt !== undefined && { restartAt }),
              reason: row.reason ?? "Checking the code.",
              since: row.reasonSince ?? at,
              ...(row.checkStopping && { stopping: true }),
            });
          } else if (row.checkEndedAt !== undefined) {
            const outcome = { ...common, expiresAt: row.checkEndedAt + RECENT_MS };
            if (row.run) finished.push({ ...outcome, run: row.run });
            else if (row.stoppedBy) finished.push({ ...outcome, stoppedBy: row.stoppedBy });
            else if (row.problem) finished.push({ ...outcome, problem: row.problem });
          }
        }
        return {
          items,
          ...(recent && { recent: finished }),
          ...(finished.length > 0 && { serverTime: now }),
        };
      }),
    );
  },

  async "start.stop"(who, { id }) {
    return ports.store.change((tx) => {
      const row = tx.table("start_requests").get(id);
      if (!row || row.textCheck) return refuse("not_found", "There is no such start request.");
      if (row.checkStopping) return ok(null);
      if (row.state !== "checking" && row.state !== "pending")
        return refuse("changed_meanwhile", "This start is no longer waiting.");
      const name = formatStartedBy(tx, who.actor, ports.clock.now());
      stopCheckingStart(tx, ports.clock, row, `Stopped by ${name}.`, {
        stoppedBy: name,
        endNow: true,
      });
      return ok(null);
    });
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
      ...(row.stoppedBy && { stoppedBy: row.stoppedBy }),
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
