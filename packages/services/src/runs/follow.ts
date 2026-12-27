import type { ExecutionId, LogLine, RunEvent } from "@runvo/core";
import type { MaskStream, Ports, Row, Tx } from "@runvo/ports";
import { maskFor, NOTHING_TO_HIDE } from "../connections";
import type { System } from "../interfaces";
import { apply, type ExecutionFacts, logEnded, mark } from "./change";

const LOOK_AGAIN = 500;
const TRY_AGAIN = 1000;
const LOG_TRIES = 5;
/** So many lines or characters are read ahead and saved together. */
const BATCH = 5000;
const BATCH_SIZE = 4_000_000;
/** Masking stops for a moment after so many characters, so that others get their turn. */
const MASK_CHUNK = 250_000;
/** A line in which a secret may have begun waits for the next one, but no longer than this and with no more lines behind it. */
const HOLD = 1000;
const HELD_LINES = 2000;
export const CLEANED = "The runner has cleaned up a step that the database still wants.";
export const GAP = "Some lines may be missing: the runner was interrupted while this step ran.";

/** `over`: the program ends, nothing may be saved any more. `connection` counts them; `ready`: on this one the runner knows every Stop, so steps may start. */
export type Life = { over: boolean; connection: number; ready: boolean };

/** How far a log was read and masked. The lines in `waiting` aren't saved yet. */
type Copy = { next: number; streams: Record<LogLine["stream"], MaskStream>; waiting: LogLine[]; since: number };

/** Watches executions until they are over and their whole log is saved. */
export function makeFollow({ store, logs, backend, clock, vault }: Ports, life: Life, system: () => System) {
  const followed = new Map<ExecutionId, Promise<void>>();
  const logFailures = new Map<ExecutionId, number>();
  const pause = (milliseconds: number) => new Promise<void>((done) => void clock.after(milliseconds, done));

  function change(work: (tx: Tx) => void) {
    if (life.over) throw new Error("the program ends");
    store.change(work);
  }

  /** Cuts off what the database doesn't know. If the database is the older one, the app locks. */
  async function openLog({ id, position }: Row<"executions">): Promise<boolean> {
    if (position === 0) await logs.create(id);
    const same = await logs.compare(id, position);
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

  /** Begins a copy. With secrets it reads from the first line on, since one may have begun long before the saved position. */
  function beginCopy({ run, position }: Row<"executions">): Copy {
    const mask = store.read((tx) => maskFor(tx, vault, run));
    return { next: mask === NOTHING_TO_HIDE ? position : 0, streams: { out: mask.stream(), err: mask.stream() }, waiting: [], since: clock.now() };
  }

  /** Saves the lines as fast as they come. `over`: no more can come, so nothing has to wait. False if some are missing. */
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
        if (lines.length >= BATCH || size >= BATCH_SIZE) await new Promise<void>((done) => (room = done));
        if (life.over || left) return;
      }
    };
    /** Saves every line from the first one on that is known to show no secret. */
    const save = async () => {
      const ready: LogLine[] = [];
      let count = 0;
      for (const line of waiting) {
        const text = streams[line.stream].take();
        if (text === undefined) break;
        count++;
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
            if (waiting.length) stopWaiting = clock.after(Math.max(0, copy.since + HOLD - clock.now()), done);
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
          streams[line.stream].add(line.text);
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

  /** The runner has forgotten a step that it had started. It must never start any more, and nobody knows how it ended. */
  async function forgotten(execution: ExecutionId): Promise<ExecutionFacts> {
    await backend.stop(execution, "unknown to the runner");
    return { execution, state: "over", ending: { known: false }, log: "lost", result: "lost", spool: "lost" };
  }

  /** One look at an execution. True when there is nothing more to see. */
  async function look(id: ExecutionId, copy: Copy): Promise<boolean> {
    const row = store.read((tx) => tx.table("executions").get(id));
    if (!row || row.logOver) return true;
    const attempt = row.attempt as Extract<RunEvent, { is: "ended" }>["attempt"];
    const never: ExecutionFacts = { execution: id, state: "never_started", log: "complete", result: "none", spool: "complete" };
    const facts = (await backend.inspect(id)) ?? (row.facts ? await forgotten(id) : never);
    const mask = store.read((tx) => maskFor(tx, vault, row.run));
    if (facts.why) facts.why = mask.text(facts.why);
    if (facts.logGap) facts.logGap = mask.text(facts.logGap);
    if (facts.ending?.known && facts.ending.reason) facts.ending.reason = mask.text(facts.ending.reason);
    const tell = (event: RunEvent, fields: Partial<Row<"executions">> = {}) =>
      change((tx) => {
        mark(tx, id, { facts, ...fields });
        apply(tx, clock, row.run, event);
        if (fields.logOver) logEnded(tx, clock, row);
      });
    // Only we ask for a clean-up, and only after the log is saved: this database is an old copy.
    if (facts.cleaned) await system().lock(CLEANED);
    if (facts.state === "never_started") {
      if (facts.final) tell({ is: "refused", attempt, reason: facts.why ?? "This step can't start.", again: false }, { logOver: true, end: clock.now() });
      else tell({ is: "never_started", attempt }, { logOver: true, end: clock.now(), notStarted: facts.why });
      return true;
    }
    if (facts.state === "possibly_started") return false;
    if (facts.state === "running" && row.facts?.state !== "running") tell({ is: "started", attempt });
    const ending = facts.state === "over" ? facts.ending : undefined;
    // Files that may have been cut short are no success, whatever the script said.
    const powerCut = Boolean(ending?.known && ending.success && facts.result === "lost");
    const filesUnsafe = facts.filesUnsafe ? true : undefined;
    // The step shows that its result is being collected while the rest of the log is still read.
    if (ending?.known && ending.success && !powerCut) tell({ is: "ended", attempt, ending, ...(filesUnsafe && { filesUnsafe }) });
    const readable = !facts.cleaned && (facts.log !== "lost" || facts.logGap !== undefined);
    const { connection } = life;
    let whole = false;
    if (readable) {
      try {
        whole = await copyLog(id, copy, ending !== undefined && typeof facts.log !== "number");
        logFailures.delete(id);
      } catch (error) {
        if (!ending || typeof facts.log === "number" || life.connection !== connection) throw error;
        const tries = (logFailures.get(id) ?? 0) + 1;
        logFailures.set(id, tries);
        if (tries < LOG_TRIES) throw error;
        logFailures.delete(id);
        whole = false;
      }
    }
    if (!ending || typeof facts.log === "number") return false;
    const missing = facts.logGap ?? (whole ? undefined : GAP);
    tell(
      { is: "ended", attempt, ending: powerCut ? { known: false } : ending, powerCut, ...(filesUnsafe && { filesUnsafe }) },
      { logOver: true, end: clock.now(), ...(missing && { logMissing: missing }) },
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
        // The connection broke, or a line was written but not saved: compared again before going on.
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
