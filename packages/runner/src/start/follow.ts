import type { ExecutionId } from "@runvo/core";
import { reached } from "@runvo/core";
import type { ContainerFacts, Disk, StepFiles } from "../interfaces";
import type { agentFiles } from "./agent-files";
import { LogProblem, type RunnerContainers, sameWitness } from "./containers";
import { type Entry, fenced, isWhole, type Outcome, type RunnerJournal, written } from "./journal";

export const pause = (milliseconds: number): Promise<void> =>
  new Promise((done) => setTimeout(done, milliseconds).unref());

/**
 * Reasons of the runner itself. Once noted they count, whatever the script did in its last moment.
 */
const NO_HEARTBEAT = "The agent stopped reporting that it was alive.";
const OWN_REASONS = ["timeout", "log_limit", "disk", NO_HEARTBEAT];
const BEGINNING = 5000;
const LOG_TRIES = 20;

const RESTARTED =
  "Docker or the computer may have been restarted while this ran, so lines may be missing.";

const LOG_PROBLEM = "Docker reported a problem with the log, so lines may be missing.";
const LOG_EMPTY = "The log has no opening line, so lines may be missing.";
const DISK_FULL = "The disk was full while this ran, so lines may be missing.";

/** What is known from earlier looks. After a crash it is found out again. */
type Seen = {
  createdSince?: number;
  killAt?: number;
  signalled?: boolean;
  wrote?: Promise<boolean>;
  tooMuch?: boolean;
  beginningAt?: number;
  heartbeat?: number;
  heartbeatAt?: number;
  startRemoved?: boolean;
  logTries: number;
};

export type FollowParts = {
  journal: RunnerJournal;
  containers: RunnerContainers;
  files: StepFiles;
  syncToolLogins?(row: Entry): Promise<void>;
  removeScratch(execution: ExecutionId): Promise<void>;
  disk: Pick<Disk, "free">;
  graceSeconds: number;
  createdSeconds: number;
  agents?: ReturnType<typeof agentFiles>;
};

/**
 * Goes with an execution whose `start` was sent until it is over: the table "Journal, Docker,
 * Action" of CONTRACTS 1. While Docker can't be reached nothing is decided.
 */
export function makeFollow({
  journal,
  containers,
  files,
  disk,
  graceSeconds,
  createdSeconds,
  agents,
  removeScratch,
  syncToolLogins,
}: FollowParts): (execution: ExecutionId) => Promise<void> {
  const following = new Set<ExecutionId>();

  async function finish(row: Entry, outcome: Outcome, signInEndedAt?: number): Promise<void> {
    let last: Outcome = outcome;
    // The flush below covers the whole volume, and what is deleted before it never reaches the
    // disk.
    await files.remove({ execution: row.execution, privateOnly: true }).catch(() => {});
    for (let tries = 1; ; tries++) {
      try {
        await files.sync(row.execution);
        await syncToolLogins?.(row);
        break;
      } catch {
        if (tries < 3) await pause(1000);
        else {
          last =
            outcome.ending?.known && outcome.ending.success
              ? {
                  ending: { known: false },
                  why: "Its files couldn't be saved safely.",
                  log: outcome.log,
                  spool: outcome.spool,
                  result: "lost",
                  filesUnsafe: true,
                }
              : { ...outcome, result: "lost", filesUnsafe: true };
          break;
        }
      }
    }
    // Read again: a Stop may have been noted meanwhile, and it stays noted.
    const current = journal.row(row.execution) ?? row;
    const signIn = current.signIn
      ? last.ending?.known && last.ending.success
        ? { signedInAt: signInEndedAt ?? Date.now() }
        : { discardLogin: true as const }
      : {};
    journal.write({ ...current, outcome: written(last), ...signIn });
    await removeScratch(row.execution).catch(() => {});
  }

  /** It ends by what it was fenced for, or nobody knows how. */
  const forced = (row: Entry): Outcome["ending"] =>
    row.doubt
      ? { known: false }
      : { known: true, success: false, endedBeforeSignal: false, reason: row.reason };

  /** Its container is gone or never got going. */
  function without(row: Entry, why: string): Outcome {
    if (row.refused)
      return { ending: forced(row), why: row.reason, log: "complete", result: "none" };
    if (row.state !== "fenced_started" || row.doubt)
      return { ending: { known: false }, why, log: "lost", result: "lost" };
    return {
      ending: forced(row),
      why: "It may have run for a moment.",
      log: "lost",
      result: "none",
    };
  }

  /** The first reason stays. */
  function noteGap(execution: ExecutionId, logGap: string): void {
    const row = journal.row(execution);
    if (row && row.outcome === undefined && row.logGap === undefined)
      journal.write({ ...row, logGap });
  }

  /** Reads along, whoever else reads or doesn't. If that breaks off, the next look begins again. */
  function measure(row: Entry, id: string, seen: Seen): Promise<boolean> {
    if (seen.wrote) return seen.wrote;
    const wrote = containers.wroteMoreThan(
      id,
      (row.logMb ?? Number.POSITIVE_INFINITY) * 1024 * 1024,
    );
    seen.wrote = wrote;
    wrote.then(
      (tooMuch) => {
        seen.tooMuch = tooMuch;
      },
      (error) => {
        seen.wrote = undefined;
        if (error instanceof LogProblem) noteGap(row.execution, LOG_PROBLEM);
      },
    );
    return wrote;
  }

  async function hasBeginning(execution: ExecutionId, id: string): Promise<boolean> {
    const first = await containers.beginning(id);
    return first === undefined || isWhole(journal, execution, first.at);
  }

  /**
   * The whole log once it has ended. Docker answers, so if it still can't be read after many tries,
   * it never will be.
   */
  async function checkLog(
    row: Entry,
    id: string,
    seen: Seen,
  ): Promise<{ log: "complete" | "lost"; tooMuch: boolean }> {
    try {
      const tooMuch = await measure(row, id, seen);
      const first = await containers.beginning(id);
      if (first === undefined) {
        noteGap(row.execution, LOG_EMPTY);
        return { log: "lost", tooMuch };
      }
      const whole = isWhole(journal, row.execution, first.at);
      return { log: whole ? "complete" : "lost", tooMuch: tooMuch || !whole };
    } catch (error) {
      if (++seen.logTries < LOG_TRIES) throw error;
      noteGap(row.execution, LOG_PROBLEM);
      return { log: "lost", tooMuch: false };
    }
  }

  async function agentEnded(row: Entry, why: string, witness: string | undefined): Promise<void> {
    let complete = agents !== undefined;
    let terminal: "finished" | "checkpointed" | "checkpoint_failed" | undefined;
    try {
      if (agents)
        for await (const event of agents.spool(row.execution, 0)) {
          if (
            event.is === "finished" ||
            event.is === "checkpointed" ||
            event.is === "checkpoint_failed"
          )
            terminal = event.is;
          else if (terminal) throw new Error("The agent record continued after its ending.");
        }
    } catch {
      complete = false;
    }
    const proven = sameWitness(row.witness, witness);
    const runnerReason =
      row.signalled || OWN_REASONS.includes(row.reason ?? "") ? row.reason : undefined;
    await finish(
      row,
      row.explainerDiskMb !== undefined && runnerReason && proven && !terminal
        ? {
            ending: forced(row),
            log: "lost",
            result: "none",
            spool: complete ? "complete" : "lost",
          }
        : terminal && complete && proven
          ? {
              ending: {
                known: true,
                success: terminal === "finished" && runnerReason === undefined,
                endedBeforeSignal: !row.signalled,
                ...(runnerReason
                  ? { reason: runnerReason }
                  : terminal !== "finished"
                    ? { reason: terminal }
                    : {}),
              },
              log: "complete",
              result: terminal === "finished" ? "complete" : "none",
              spool: "complete",
            }
          : {
              ending: { known: false },
              why: proven ? why : RESTARTED,
              log: "lost",
              result: "lost",
              spool: complete ? "complete" : "lost",
            },
    );
  }

  async function ended(
    row: Entry,
    { id, exit, endedAt, oom }: ContainerFacts,
    witness: string | undefined,
    seen: Seen,
  ): Promise<void> {
    if (row.agent)
      return agentEnded(
        row,
        oom
          ? "It ran out of memory."
          : (row.reason ??
              (exit === 137 ? "It was killed." : `Its container ended with exit code ${exit}.`)),
        witness,
      );
    if (row.imageCheck) {
      const success = exit === 0 && row.state === "start_sent";
      const completed = { ...row, ...(row.state === "start_sent" && { imageCheckExit: exit }) };
      journal.write({
        ...completed,
        outcome: written({
          ending: { known: true, success, endedBeforeSignal: !row.signalled },
          log: "complete",
          result: "none",
        }),
      });
      return;
    }
    if (row.signIn) {
      const timedOut =
        exit === 124 || (endedAt !== undefined && endedAt > (row.sentAt ?? 0) + 900_000);
      const finishedBeforeRestart =
        row.signInRestartedAt === undefined ||
        (endedAt !== undefined && endedAt <= row.signInRestartedAt);
      const success =
        exit === 0 && !row.signalled && !row.discardLogin && !timedOut && finishedBeforeRestart;
      return finish(
        row,
        {
          ending: {
            known: true,
            success,
            endedBeforeSignal: !row.signalled,
            ...(!success && {
              reason: row.reason ?? (timedOut ? "timeout" : "Sign-in did not finish."),
            }),
          },
          log: "complete",
          result: "none",
        },
        endedAt,
      );
    }
    const { log, tooMuch } = await checkLog(row, id, seen);
    const failed = (reason: string | undefined): Outcome => ({
      ending: { known: true, success: false, endedBeforeSignal: true, reason },
      log,
      result: "none",
    });
    const proven = sameWitness(row.witness, witness);
    if (!proven) noteGap(row.execution, RESTARTED);
    if (row.signalled || seen.signalled)
      return finish(row, { ending: forced(row), log, result: "none" });
    if (row.state === "fenced_started" && OWN_REASONS.includes(row.reason ?? ""))
      return finish(row, failed(row.reason));
    if (!proven)
      return finish(row, {
        ending: { known: false },
        why: "Docker or the computer may have been restarted while it ran.",
        log,
        result: "lost",
      });
    if (
      row.seconds !== undefined &&
      row.sentAt !== undefined &&
      endedAt !== undefined &&
      endedAt > row.sentAt + row.seconds * 1000
    )
      return finish(row, failed("timeout"));
    if (row.cliQuestion && exit === 124) return finish(row, failed("timeout"));
    if (tooMuch) return finish(row, failed("log_limit"));
    if (exit !== 0) return finish(row, failed(oom ? "It ran out of memory." : `exit code ${exit}`));
    return finish(row, {
      ending: { known: true, success: true, endedBeforeSignal: true },
      log,
      result: "complete",
    });
  }

  /** One look. Answers whether it is over. */
  async function look(execution: ExecutionId, seen: Seen): Promise<boolean> {
    const id = journal.row(execution)?.containerId;
    if (id === undefined) return true;
    const before = await containers.witness();
    const facts = await containers.look(id);
    const witness = await containers.witness();
    // Docker was restarted during this look, so nobody knows on which side of it the answer lies.
    if (before !== witness && !sameWitness(before, witness)) return false;
    let whole = true;
    const current = journal.row(execution);
    if (
      !current?.agent &&
      !current?.signIn &&
      !current?.imageCheck &&
      facts.state === "running" &&
      performance.now() > (seen.beginningAt ?? 0)
    ) {
      whole = await hasBeginning(execution, id);
      seen.beginningAt = performance.now() + BEGINNING;
      const { mb, inodesPercent } = await disk.free();
      if (mb < 1 || inodesPercent < 0.01) noteGap(execution, DISK_FULL);
    }
    const row = journal.row(execution);
    if (!row || row.outcome !== undefined) return true;
    if (facts.state !== "created") seen.createdSince = undefined;
    switch (facts.state) {
      case "missing":
        if (row.agent) await agentEnded(row, "Its container has disappeared.", witness);
        else await finish(row, without(row, "Its container has disappeared."));
        return true;
      case "exited":
        await ended(row, facts, witness, seen);
        return true;
      case "created":
        seen.createdSince ??= performance.now();
        if (row.state === "fenced_started") {
          await containers.remove(id, execution);
          if (row.agent && !row.refused)
            await agentEnded(row, "Docker never said whether it started.", witness);
          else await finish(row, without(row, "Docker never said whether it started."));
          return true;
        }
        if (performance.now() - seen.createdSince > createdSeconds * 1000)
          journal.write({ ...fenced(row, "It didn't start."), doubt: true });
        return false;
      case "running":
        if (!row.ran || (witness !== undefined && witness !== row.witness)) {
          try {
            journal.write({ ...row, ran: true, witness: witness ?? row.witness });
          } catch {
            // A saved Stop must still reach the container on a full disk.
            if (row.state !== "fenced_started") throw new Error("The journal can't be written.");
          }
        }
        if (!row.signIn && !row.imageCheck) void measure(row, id, seen).catch(() => {});
        if (row.agent && agents) {
          const now = performance.now();
          seen.heartbeatAt ??= now;
          const heartbeat = await agents.alive(execution).catch(() => undefined);
          if (heartbeat !== undefined && heartbeat !== seen.heartbeat) {
            seen.heartbeat = heartbeat;
            seen.heartbeatAt = now;
          }
          if (seen.heartbeat !== undefined && !seen.startRemoved) {
            seen.startRemoved = await agents.removeStart(execution).then(
              () => true,
              () => false,
            );
          }
        }
        // biome-ignore format: tests/crash look for this exact text
        if (row.state === "fenced_started") await end(execution, id, seen);
        else if (row.seconds !== undefined && Date.now() - (row.sentAt ?? 0) > row.seconds * 1000) journal.write(fenced({ ...row, ran: true }, "timeout"));
        else if (row.agent && agents) {
          const now = performance.now();
          const dead = now - (seen.heartbeatAt ?? now) > 300_000;
          const full = seen.tooMuch || (await agents.spoolBytes(execution)) > Math.min(row.logMb ?? 200, 200) * 1024 * 1024;
          const latest = journal.row(execution);
          if ((dead || full) && latest?.state === "start_sent") journal.write(fenced(latest, full ? "log_limit" : NO_HEARTBEAT));
        } else if (seen.tooMuch || !whole) journal.write(fenced({ ...row, ran: true }, "log_limit"));
        return false;
    }
  }

  async function end(execution: ExecutionId, id: string, seen: Seen): Promise<void> {
    const row = journal.row(execution);
    if (!row) return;
    // Noted before the signal, since a crash may come between them. If the first one reaches
    // nothing, the script had ended by itself.
    let noted = false;
    if (!row.signalled) {
      try {
        journal.write({ ...row, signalled: true });
        noted = true;
      } catch {
        // The fence is already saved: send the signal anyway on a full disk.
      }
    }
    if (row.reason === "disk" || row.signIn || row.cliQuestion || row.imageCheck) {
      if (await containers.signal(id, "kill")) seen.signalled = true;
      reached("runner.signal_sent");
      return;
    }
    if (seen.killAt === undefined) {
      const delivered = await containers.signal(id, "term");
      seen.killAt = performance.now() + graceSeconds * 1000;
      if (delivered) seen.signalled = true;
      reached("runner.signal_sent");
      if (!delivered && noted) {
        try {
          const now = journal.row(execution);
          if (now) journal.write({ ...now, signalled: false });
        } catch {
          // Best effort when the journal is unwritable.
        }
      }
    } else if (performance.now() > seen.killAt) {
      if (await containers.signal(id, "kill")) seen.signalled = true;
    }
  }

  return async (execution) => {
    if (following.has(execution)) return;
    following.add(execution);
    const seen: Seen = { logTries: 0 };
    // An error is a Docker that can't be reached or a disk that is full: look again.
    while (!(await look(execution, seen).catch(() => false))) await pause(250);
    following.delete(execution);
  };
}
