import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type {
  AgentEvent,
  AgentHistory,
  Attempt,
  ExecutionId,
  LogLine,
  RunEvent,
} from "@runvo/core";
import type { MaskStream, Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { isCall, NO_MORE_KEY } from "../agents/line";
import { explainerMask, HIDE_ALL, maskFor, maskRunText } from "../connections";
import type { Services } from "../interfaces";
import { apply, type ExecutionFacts, logEnded, mark } from "./change";
import { type LastLine, lastWords, noteLine } from "./words";

const LOOK_AGAIN = 500;
const TRY_AGAIN = 1000;
const READ_TRIES = 5;
/** So many lines or characters are read ahead and saved together. */
const BATCH = 5000;
const BATCH_SIZE = 4_000_000;
/** Masking stops for a moment after so many characters, so that others get their turn. */
const MASK_CHUNK = 250_000;
/**
 * A line in which a secret may have begun waits for the next one, but no longer than this and with
 * no more lines behind it.
 */
const HOLD = 1000;
const HELD_LINES = 2000;
export const CLEANED = "The runner has cleaned up a step that the database still wants.";
export const GAP = "Some lines may be missing: the runner was interrupted while this step ran.";

/**
 * `over`: the program ends, nothing may be saved any more. `connection` counts them; `ready`: on
 * this one the runner knows every Stop, so steps may start.
 */
export type Life = { over: boolean; connection: number; ready: boolean };

/** How far a log was read and masked. The lines in `waiting` aren't saved yet. */
type Copy = {
  next: number;
  streams: Record<LogLine["stream"], MaskStream>;
  waiting: LogLine[];
  since: number;
  last: LastLine;
};

const attemptOf = (tx: ReadTx, { run, attempt }: Row<"executions">): Attempt | undefined =>
  tx
    .table("runs")
    .get(run)
    ?.facts.attempts.find((entry) => entry.id === attempt);

// These messages are from the runner, before the step's program could start.
const availabilityProblems = [
  /^disk$|^The image .* can't be fetched:|^This CLI image isn't available\./i,
  /timed? ?out|timeout|volumes? .*is in use|(?:scratch volumes|workspace) (?:are|is) still in use|address already in use|port is already allocated/i,
  /no space left on device|disk quota exceeded|out of memory|cannot allocate memory/i,
  /connection (refused|reset)|ECONN(REFUSED|RESET)|unable to connect|network is unreachable|no route to host/i,
  /network \S+ not found|failed to set up container networking|Docker could not create the network|No execution network subnets available/i,
  /temporary failure in name resolution|runner (?:gave up on it|was restarted) before it could start/i,
];

// The runner can know what it did even if nobody knows how the agent itself ended.
const memoryLimit = "It ran out of memory.";
const RUNNER_ENDS = ["log_limit", "disk", memoryLimit];

const isUnavailable = (reason: string) =>
  availabilityProblems.some((problem) => problem.test(reason));

/** Docker refused the start itself, for a reason that lies with the computer. */
const refusedStart = ({ state, final, ending }: ExecutionFacts) =>
  state === "over" &&
  final &&
  ending?.known &&
  !ending.success &&
  isUnavailable(ending.reason ?? "");

function runnerAgentEnding(reason: string, refused = false) {
  return {
    state: "failed" as const,
    reason: reason === "disk" ? "The disk is full." : reason,
    ...((refused || reason === "disk" || reason === memoryLimit) && {
      couldntCheck: true as const,
    }),
  };
}

/** What the agent did in the conversation that can't be loaded, as it was kept: masked. */
function historyOf(
  tx: ReadTx,
  run: Row<"runs">["id"],
  step: string,
  session: string | undefined,
): AgentHistory {
  const history: AgentHistory = { items: [], missing: false };
  for (const { id: attempt, step: its, agent } of tx.table("runs").get(run)?.facts.attempts ?? []) {
    if (its !== step || agent?.session !== session) continue;
    const kept = tx.table("activities").find({ attempt }).reverse();
    const wasRemoved =
      kept.length === 0 &&
      tx
        .table("executions")
        .find({ attempt })
        .some(({ activity }) => activity?.items);
    history.missing ||= wasRemoved || kept.some(({ key }) => key === NO_MORE_KEY);
    for (const { activity } of kept) {
      const { kind, title, status, result } = activity;
      const text =
        typeof result === "string"
          ? result
          : result === undefined
            ? undefined
            : JSON.stringify(result);
      if (kind === "message") history.items.push({ text: text ?? title });
      else if (isCall(activity))
        history.items.push({
          call: `- ${title}${status === "done" ? "" : status === "failed" ? " (failed)" : " (no result)"}`,
          ...(text && { text }),
        });
    }
  }
  return history;
}

/**
 * What the end of its container means for an agent step. What the agent itself said is in the
 * spool, and counts first.
 */
function gone(
  tx: ReadTx,
  { step, agent }: Attempt,
  row: Row<"executions">,
  facts: ExecutionFacts,
  read: boolean,
): Extract<AgentEvent, { is: "gone" }> {
  const { ending } = facts;
  const ours = row.stopReason !== undefined || agent?.ending !== undefined || agent?.interrupting;
  const byRunner = ending?.known && !ending.success && !ending.endedBeforeSignal && !ours;
  const noted =
    ending?.known === false &&
    !agent?.ending &&
    facts.why !== undefined &&
    RUNNER_ENDS.includes(facts.why)
      ? facts.why
      : undefined;
  // Files that may have been cut short are no result, whatever the agent said.
  const unclear = agent?.result && (!ending?.known || facts.result === "lost");
  // A failed save or load needs the record.
  const wantsHistory =
    agent?.command?.saveFailed || (agent?.box === "starting" && agent.session !== undefined);
  return {
    is: "gone",
    spool: read ? "read" : "unreadable",
    ...(unclear && { ending: { state: "lost", reason: "The step's result is unclear." } }),
    ...(byRunner && {
      ending: runnerAgentEnding(
        ending.reason ?? "The runner stopped this step.",
        refusedStart(facts),
      ),
    }),
    ...(noted && { ending: runnerAgentEnding(noted) }),
    ...(facts.filesUnsafe && { filesUnsafe: true }),
    ...(wantsHistory && { history: historyOf(tx, row.run, step, agent.session) }),
  };
}

/** Watches executions until they are over and their whole log is saved. */
export function makeFollow(
  { store, logs, backend, clock, vault }: Ports,
  life: Life,
  all: () => Services,
) {
  const system = () => all().system;
  const followed = new Map<ExecutionId, Promise<void>>();
  const failures = new Map<string, number>();
  const pause = (milliseconds: number) =>
    new Promise<void>((done) => void clock.after(milliseconds, done));

  async function failureLog(row: Row<"executions">, exitCode: string) {
    const details = store.read((tx) => {
      const run = tx.table("runs").get(row.run);
      if (
        !run?.facts.compiled.steps.some(
          ({ step, recheck }) =>
            (step.id === row.step && recheck) ||
            (step.type === "script" &&
              step.env?.RUNVO_FAILURE_CHECKS?.split(/\s+/).includes(row.step)),
        )
      )
        return;
      const used = maskFor(tx, vault, row.run);
      if (used === HIDE_ALL) return;
      const known = explainerMask(tx, vault);
      return {
        lines: tx.table("executions").get(row.id)?.position ?? 0,
        hide: (text: string) => known(used.text(text)),
      };
    });
    if (!details) return;
    const digest = createHash("sha256").update(exitCode).update("\0");
    if (!details.lines) return digest.digest("hex");
    let compared = false;
    // Long logs may report the cause at the start and summarize it at the end.
    const sample = async (from: number, to: number, newest: boolean) => {
      let chars = 0;
      while (from < to && chars < 64_000) {
        const count = Math.min(16, to - from);
        const lines = await logs.read(row.id, newest ? to - count : from, count);
        if (lines.length !== count) throw new Error("The saved check log is incomplete.");
        if (newest) to -= count;
        else from += count;
        for (const { text, stream } of newest ? lines.reverse() : lines) {
          if (chars >= 64_000) return;
          const stable = stripVTControlCharacters(details.hide(text))
            .trim()
            .replace(
              /\b\d{4}([-/])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g,
              "<date>",
            )
            .replace(
              /(?<![\w:])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:[.,]\d+)?(?: ?[AP]M)?| ?[AP]M)\b/gi,
              "<time>",
            )
            .replace(
              /(?<![\w.:/-])(?:\d+\s*h\s*)?(?:\d+\s*m\s*)?\d+(?:\.\d+)?\s*(?:hours?|hrs?|minutes?|mins?|seconds?|secs?|milliseconds?|microseconds?|nanoseconds?|ms|[µμu]s|ns|s)\b/gi,
              "<duration>",
            );
          chars += stable.length;
          if (/[^*\s]/.test(stable)) {
            digest.update(JSON.stringify([stream, stable])).update("\n");
            compared = true;
          }
        }
      }
    };
    await sample(0, Math.min(512, details.lines), false);
    digest.update("\0");
    await sample(Math.max(0, details.lines - 512), details.lines, true);
    if (compared) return digest.digest("hex");
  }

  function change(work: (tx: Tx) => void) {
    if (life.over) throw new Error("the program ends");
    store.change(work);
  }

  /**
   * Reads something of an ended execution. False if it can't be read although the runner is there.
   */
  async function readWhole(
    what: string,
    ended: boolean,
    read: () => Promise<boolean>,
  ): Promise<boolean> {
    const { connection } = life;
    try {
      const whole = await read();
      failures.delete(what);
      return whole;
    } catch (error) {
      if (!ended || life.over || life.connection !== connection) throw error;
      const tries = (failures.get(what) ?? 0) + 1;
      failures.set(what, tries);
      if (tries < READ_TRIES) throw error;
      failures.delete(what);
      return false;
    }
  }

  /** Cuts off what the database doesn't know. If the database is the older one, the app locks. */
  async function openLog({ id, position }: Row<"executions">): Promise<boolean> {
    if (position === 0) await logs.create(id);
    const same = await logs.compare(id, position);
    // biome-ignore format: tests/crash look for this exact text
    if (!same.ok) await system().lock(same.problems[0]?.text ?? "The database and a log don't belong together.");
    return same.ok;
  }

  async function saveLines(id: ExecutionId, lines: LogLine[], from: number) {
    const to = from + lines.length;
    await logs.append(id, lines);
    change((tx) => {
      mark(tx, id, { position: to });
      tx.events.add({ at: clock.now(), about: { execution: id }, is: "log", data: { from, to } });
    });
    await logs.confirm(id, to);
  }

  /**
   * Begins a copy. It reads from the first line on, since one may have begun long before the saved
   * position.
   */
  function beginCopy({ run }: Row<"executions">): Copy {
    const mask = store.read((tx) => maskFor(tx, vault, run));
    return {
      next: 0,
      streams: { out: mask.stream(), err: mask.stream() },
      waiting: [],
      since: clock.now(),
      last: { open: { out: "", err: "" }, text: "" },
    };
  }

  /**
   * Saves the lines as fast as they come. `over`: no more can come, so nothing has to wait. False
   * if some are missing.
   */
  async function copyLog(id: ExecutionId, copy: Copy, over: boolean): Promise<boolean> {
    const { streams, waiting } = copy;
    let saved = store.read((tx) => tx.table("executions").get(id)?.position ?? 0);
    let lines: LogLine[] = [];
    let size = 0;
    let ended = false;
    let left = false;
    let problem: unknown;
    let wake = () => {};
    let room = () => {};
    const read = async () => {
      for await (const line of backend.read_log(id, copy.next)) {
        lines.push(line);
        wake();
        size += line.text.length;
        if (lines.length >= BATCH || size >= BATCH_SIZE)
          await new Promise<void>((done) => (room = done));
        if (life.over || left) return;
      }
    };

    /** Saves every line from the first one on that is known to show no secret. */
    const save = async () => {
      const ready: LogLine[] = [];
      let count = 0;
      for (const { lineEnd, ...line } of waiting) {
        const text = streams[line.stream].take();
        if (text === undefined) break;
        count++;
        noteLine(copy.last, line.stream, text, lineEnd);
        if (line.position >= saved) ready.push({ ...line, text });
      }
      if (!count) return;
      waiting.splice(0, count);
      copy.since = clock.now();
      if (!ready.length) return;
      await saveLines(id, ready, saved);
      saved += ready.length;
    };

    const waitNoLonger = async () => {
      const first = waiting[0];
      if (!first || (waiting.length <= HELD_LINES && clock.now() - copy.since < HOLD)) return;
      streams[first.stream].hide();
      await save();
    };
    void read()
      .catch((error: unknown) => (problem = error ?? new Error("the log can't be read")))
      .finally(() => {
        ended = true;
        wake();
      });
    try {
      while (lines.length || !ended) {
        if (!lines.length) {
          let stopWaiting = () => {};
          await new Promise<void>((done) => {
            wake = done;
            if (waiting.length)
              stopWaiting = clock.after(Math.max(0, copy.since + HOLD - clock.now()), done);
          });
          stopWaiting();
        }
        const batch = lines;
        lines = [];
        size = 0;
        room();
        if (batch.some((line, i) => line.position !== copy.next + i)) return false;
        let masked = 0;
        if (!waiting.length) copy.since = clock.now();
        for (const line of batch) {
          streams[line.stream].add(line.text, line.lineEnd);
          waiting.push(line);
          copy.next++;
          masked += line.text.length;
          if (masked < MASK_CHUNK) continue;
          masked = 0;
          await new Promise<void>((done) => setImmediate(done));
        }
        await save();
        await waitNoLonger();
      }
      if (problem) throw problem;
      if (over) {
        streams.out.end();
        streams.err.end();
        await save();
      } else await waitNoLonger();
      return true;
    } finally {
      left = true;
      room();
    }
  }

  /**
   * The runner has forgotten a step that it had started. It must never start any more, and nobody
   * knows how it ended.
   */
  async function forgotten(execution: ExecutionId): Promise<ExecutionFacts> {
    await backend.stop(execution, "unknown to the runner");
    return {
      execution,
      state: "over",
      ending: { known: false },
      log: "lost",
      result: "lost",
      spool: "lost",
    };
  }

  /** One look at an execution. True when there is nothing more to see. */
  async function look(id: ExecutionId, copy: Copy): Promise<boolean> {
    const row = store.read((tx) => tx.table("executions").get(id));
    if (!row || row.logOver) return true;
    const attempt = row.attempt as Extract<RunEvent, { is: "ended" }>["attempt"];
    const never: ExecutionFacts = {
      execution: id,
      state: "never_started",
      log: "complete",
      result: "none",
      spool: "complete",
    };
    const facts = (await backend.inspect(id)) ?? (row.facts ? await forgotten(id) : never);
    const mask = store.read((tx) => maskFor(tx, vault, row.run));
    if (facts.why) facts.why = mask.text(facts.why);
    if (facts.logGap) facts.logGap = mask.text(facts.logGap);
    const exitCode =
      facts.ending?.known && !facts.ending.success
        ? /^exit code (\d+)$/.exec(facts.ending.reason ?? "")?.[1]
        : undefined;
    if (facts.ending?.known && facts.ending.reason)
      facts.ending.reason = mask.text(facts.ending.reason);
    const tell = (event: RunEvent, fields: Partial<Row<"executions">> = {}) =>
      change((tx) => {
        mark(tx, id, { facts, ...fields });
        apply(tx, clock, row.run, event);
        if (fields.logOver) logEnded(tx, clock, row);
      });
    // Only we ask for a clean-up, and only after the log is saved: this database is an old copy.
    if (facts.cleaned) await system().lock(CLEANED);
    if (
      facts.state === "never_started" &&
      facts.why &&
      !row.stopReason &&
      (facts.couldntCheck || isUnavailable(facts.why))
    ) {
      tell(
        {
          is: "refused",
          attempt,
          reason: facts.why === "disk" ? "The disk is full." : facts.why,
          again: !facts.final,
          couldntCheck: true,
          ...(row.launchVersion !== undefined && { launchVersion: row.launchVersion }),
        },
        { logOver: true, end: clock.now() },
      );
      return true;
    }
    if (facts.state === "never_started" && row.agent) {
      const again = !facts.final || row.stopReason !== undefined;
      tell(
        {
          is: "refused",
          attempt,
          reason: facts.why ?? "This step can't start.",
          again,
          ...(row.launchVersion !== undefined && { launchVersion: row.launchVersion }),
        },
        { logOver: true, end: clock.now(), notStarted: facts.why },
      );
      return true;
    }
    if (facts.state === "never_started") {
      if (facts.final)
        tell(
          { is: "refused", attempt, reason: facts.why ?? "This step can't start.", again: false },
          { logOver: true, end: clock.now() },
        );
      else
        tell(
          { is: "never_started", attempt },
          { logOver: true, end: clock.now(), notStarted: facts.why },
        );
      return true;
    }
    if (facts.state === "possibly_started") return false;
    if (facts.state === "running" && row.facts?.state !== "running")
      tell({ is: "started", attempt }, { observedRunning: true });
    const ending = facts.state === "over" ? facts.ending : undefined;
    // Files that may have been cut short are no success, whatever the script said.
    const powerCut = Boolean(ending?.known && ending.success && facts.result === "lost");
    const filesUnsafe = facts.filesUnsafe ? true : undefined;
    // The step shows that its result is being collected while the rest of the log is still read.
    if (!row.agent && ending?.known && ending.success && !powerCut)
      tell({ is: "ended", attempt, ending, ...(filesUnsafe && { filesUnsafe }) });
    const readable = !facts.cleaned && (facts.log !== "lost" || facts.logGap !== undefined);
    const logEnds = ending !== undefined && typeof facts.log !== "number";
    if (row.agent && !ending) void all().agents.follow(id);
    const whole =
      readable && (await readWhole(`log ${id}`, logEnds, () => copyLog(id, copy, logEnds)));
    if (!ending || typeof facts.log === "number") return false;
    const missing = facts.logGap ?? (whole ? undefined : GAP);
    const over = { logOver: true, end: clock.now(), ...(missing && { logMissing: missing }) };
    if (row.agent) {
      // Also of a damaged one everything is read that still can be.
      const read =
        !facts.cleaned &&
        (await readWhole(`spool ${id}`, true, async () => {
          await all().agents.drain(id);
          return facts.spool !== "lost";
        }));
      change((tx) => {
        mark(tx, id, { facts, ...over });
        const now = attemptOf(tx, row);
        const event = now && gone(tx, now, tx.table("executions").get(id) ?? row, facts, read);
        if (event && row.launchVersion !== undefined)
          apply(tx, clock, row.run, {
            is: "agent",
            attempt: now.id,
            launchVersion: row.launchVersion,
            event,
          });
        logEnded(tx, clock, row);
      });
      return true;
    }
    // Only what the script itself ended has words: the reasons of Runvo say more.
    const words =
      exitCode && !missing
        ? store.read((tx) => lastWords(copy.last, maskRunText(tx, vault, row.run)))
        : undefined;
    const digest =
      exitCode && !missing ? await failureLog(row, exitCode).catch(() => undefined) : undefined;
    tell(
      {
        is: "ended",
        attempt,
        ending: powerCut ? { known: false } : ending,
        powerCut,
        ...(refusedStart(facts) && { couldntCheck: true as const }),
        ...(filesUnsafe && { filesUnsafe }),
        ...(words && { words }),
        ...(digest && { failureLog: digest }),
      },
      over,
    );
    return true;
  }

  async function watch(id: ExecutionId) {
    let copy: Copy | undefined;
    while (!life.over) {
      try {
        const row = store.read((tx) => tx.table("executions").get(id));
        if (!row || row.logOver) return;
        if (!copy) {
          if (!(await openLog(row))) return;
          copy = beginCopy(row);
        }
        if (await look(id, copy)) return;
        await pause(LOOK_AGAIN);
      } catch {
        // The connection broke, or a line was written but not saved: compared again before going
        // on.
        copy = undefined;
        await pause(TRY_AGAIN);
      }
    }
  }

  /** Answers when the execution is over and its log is saved. Following twice is the same. */
  function follow(id: ExecutionId): Promise<void> {
    const found = followed.get(id) ?? watch(id).finally(() => followed.delete(id));
    followed.set(id, found);
    return found;
  }
  return { follow, openLog, follows: (id: ExecutionId) => followed.has(id) };
}
