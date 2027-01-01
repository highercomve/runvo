import { type Activity, type AttemptId, type ExecutionId, suggestsKnowledge } from "@runvo/core";
import type {
  Mask,
  Ports,
  ReadTx,
  Row,
  ShimAnswer,
  ShimCommand,
  ShimEvent,
  ShimLine,
  Tx,
} from "@runvo/ports";
import { explainerMask, knownSecretIn, maskFor, maskRunText } from "../connections";
import { memoryRequests, saveSuggestion } from "../knowledge";
import { knowledgeCall, knowledgeHistoryCall, recordGivenKnowledge } from "../knowledge/tools";
import { apply, mark } from "../runs/change";
import { askUsage, signedOut } from "./logins";

const TRY_AGAIN = 1000;
/**
 * Activities decide nothing, so this many, or as many characters, or what came in this time is
 * saved together.
 */
const BATCH = 200;
const BATCH_SIZE = 1_000_000;
const BATCH_TIME = 250;
const MAX_ITEMS = 10_000;
const MAX_BYTES = 50_000_000;

const CALLS: Activity["kind"][] = [
  "tool_call",
  "mcp_call",
  "command",
  "file_edit",
  "search",
  "subagent",
];

export const isCall = ({ kind }: Activity): boolean => CALLS.includes(kind);
export const NO_MORE_KEY = "no more";
const NO_MORE = "There is more, but only this much of an agent's activity is kept.";

export const activityId = (attempt: AttemptId, position: number): string =>
  `${attempt}/${String(position).padStart(8, "0")}`;

function hideAll(mask: Mask, value: unknown): unknown {
  if (typeof value === "string") return mask.text(value);
  if (Array.isArray(value)) return value.map((item) => hideAll(mask, item));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [mask.text(key), hideAll(mask, item)]),
    );
  return value;
}

/** Only the texts of the agent change, never what the engine decides by. */
function hide(mask: Mask, event: ShimEvent): ShimEvent {
  const list = (texts: string[]) => texts.map((text) => mask.text(text));
  switch (event.is) {
    case "turn_ended":
      return {
        ...event,
        ...(event.reason !== undefined && { reason: mask.text(event.reason) }),
        ...(event.text !== undefined && { text: mask.text(event.text) }),
        calls: {
          total: event.calls.total,
          open: list(event.calls.open),
          failed: list(event.calls.failed),
        },
      };
    case "activity": {
      const { title, input, result } = event.activity;
      return {
        ...event,
        activity: {
          ...event.activity,
          title: mask.text(title),
          ...(input !== undefined && { input: hideAll(mask, input) }),
          ...(result !== undefined && { result: hideAll(mask, result) }),
        },
      };
    }
    case "asks":
      return {
        ...event,
        text: mask.text(event.text),
        ...(event.choices && { choices: list(event.choices) }),
      };
    case "finished":
      return { ...event, output: mask.text(event.output) };
    default:
      return event;
  }
}

/**
 * Keeps one row for each activity of an attempt. What is said again replaces what was said before.
 */
function keep(
  tx: Tx,
  now: number,
  row: Row<"executions">,
  attempt: AttemptId,
  activity: Activity,
  notice = false,
): Row<"executions">["activity"] {
  const count = row.activity ?? { items: 0, bytes: 0, calls: 0 };
  const table = tx.table("activities");
  const before = table.find({ attempt, key: activity.id }, { limit: 1 })[0];
  const size = JSON.stringify(activity).length;
  const grows = size - (before ? JSON.stringify(before.activity).length : 0);
  const full = count.items > MAX_ITEMS || count.bytes + grows > MAX_BYTES;
  const tell = (id: string) =>
    tx.events.add({
      at: now,
      about: { run: row.run, execution: row.id },
      is: "activity",
      data: { attempt, row: id },
    });

  const add = (key: string, what: Activity) => {
    const id = activityId(attempt, count.items);
    table.add({ id, attempt, key, activity: what });
    tell(id);
  };
  if (before) {
    const { input: _, result: __, ...short } = activity;
    table.replace(before, { ...before, activity: !notice && full && grows > 0 ? short : activity });
    tell(before.id);
    return !notice && full && grows > 0 ? count : { ...count, bytes: count.bytes + grows };
  }
  if (notice) {
    add(activity.id, activity);
    return { ...count, items: count.items + 1, bytes: count.bytes + size };
  }
  if (full || count.items >= MAX_ITEMS) {
    if (table.find({ attempt, key: NO_MORE_KEY }, { limit: 1 }).length) return count;
    add(NO_MORE_KEY, {
      id: NO_MORE_KEY,
      kind: "unknown",
      status: "done",
      title: NO_MORE,
      begin: activity.begin,
    });
    return { ...count, items: count.items + 1 };
  }
  add(activity.id, activity);
  return {
    items: count.items + 1,
    bytes: count.bytes + size,
    calls: count.calls + (isCall(activity) ? 1 : 0),
  };
}

/** The live line to each shim, and what it wrote down while nobody listened. */
export function makeLines({ store, backend, clock, vault, agents }: Ports) {
  const followed = new Map<ExecutionId, Promise<void>>();
  const lines = new Map<ExecutionId, { line: ShimLine; ended: Promise<undefined> }>();
  let over = false;
  const rowOf = (id: ExecutionId) => store.read((tx) => tx.table("executions").get(id));

  /**
   * Saves activities and suggestions with the next engine event. Whoever comes second changes
   * nothing.
   */
  function save(id: ExecutionId, events: ShimEvent[], mask: Mask) {
    if (over) throw new Error("the program ends");
    const hideOutput = events.some(({ is }) => is === "finished")
      ? store.read((tx) => {
          const row = tx.table("executions").get(id);
          if (!row) return;
          const used = maskRunText(tx, vault, row.run);
          const known = explainerMask(tx, vault);
          return (output: string) => known(used(output));
        })
      : undefined;
    const hidden = events.map((event) =>
      event.is === "finished" && hideOutput
        ? { ...event, output: hideOutput(event.output) }
        : hide(mask, event),
    );
    const known = hidden.some(({ is }) => is === "remember")
      ? store.read((tx) => knownSecretIn(tx, vault))
      : undefined;
    store.change((tx) => {
      const row = tx.table("executions").get(id);
      const run = row && tx.table("runs").get(row.run);
      const attempt = run?.facts.attempts.find((entry) => entry.id === row?.attempt);
      if (!row || !run || !attempt || row.launchVersion === undefined) return;
      const { launchVersion, spool = 0 } = row;
      const fresh = hidden.filter((event) => event.number > spool);
      const last = fresh.at(-1);
      if (!last) return;
      if (fresh[0]?.number !== spool + 1) throw new Error("an event of the agent is missing");
      const ready = fresh.some(({ is }) => is === "ready");
      if (ready) recordGivenKnowledge(tx, clock, row, row.memories?.entries);
      // Antigravity receives inline notes with the first prompt, after it reports ready.
      const heard =
        row.agent === "agy"
          ? fresh.some(
              (event) =>
                (event.is === "turn_ended" && event.how === "normal") ||
                (event.is === "activity" &&
                  (isCall(event.activity) ||
                    ["message", "thinking", "usage", "memory"].includes(event.activity.kind))),
            )
          : ready;
      if (heard) {
        recordGivenKnowledge(tx, clock, row, row.fittingKnowledge);
      }
      let { activity } = row;
      for (const event of fresh) {
        if (event.is === "activity")
          activity = keep(tx, clock.now(), { ...row, activity }, attempt.id, event.activity);
        if (event.is !== "remember") continue;
        const calls = tx.table("knowledge_calls");
        const keyOfCall = `${attempt.id}/${event.delivery}`;
        if (calls.get(keyOfCall)) continue;
        const problem = saveSuggestion(
          tx,
          clock,
          row,
          run,
          attempt,
          event,
          (text) => mask.text(text) !== text || known?.(text) === true,
        );
        if (!problem) {
          calls.add({
            id: keyOfCall,
            project_id: run.project,
            result: "Handed over. It is used only if the owner approves it",
          });
          continue;
        }
        const key = `remember refusal/${problem}`;
        const previous = tx.table("activities").find({ attempt: attempt.id, key }, { limit: 1 })[0]
          ?.activity.result;
        activity = keep(
          tx,
          clock.now(),
          { ...row, activity },
          attempt.id,
          {
            id: key,
            kind: "error",
            status: "failed",
            title: problem,
            begin: event.at,
            result: typeof previous === "number" ? previous + 1 : 1,
          },
          true,
        );
      }
      mark(tx, id, {
        spool: last.number,
        ...(ready && { observedRunning: true }),
        ...(activity && { activity }),
      });
      const tell = (event: ShimEvent, quiet: boolean) => {
        if (event.is === "remember") return;
        const input =
          event.is === "asks" ? { ...event, memories: memoryRequests(tx, attempt) } : event;
        return apply(
          tx,
          clock,
          row.run,
          {
            is: "agent",
            attempt: attempt.id,
            launchVersion,
            quotaLogin: row.login?.id,
            event: { is: "spool", event: input },
          },
          quiet,
        );
      };
      const doing = fresh.findLast((event) => event.is === "activity");
      const result = fresh.findLast(
        (event) => event.is === "activity" && event.savedCall !== undefined,
      );
      const work = fresh.findLast((event) => event.is === "activity" && isCall(event.activity));
      for (const event of [...new Set([result, work, doing, last])].sort(
        (a, b) => (a?.number ?? 0) - (b?.number ?? 0),
      )) {
        if (event)
          tell(
            event,
            event !== last || (event === doing && activity?.calls === row.activity?.calls),
          );
      }
      if (last.is === "turn_ended" && row.login) {
        if (last.how === "sign_in") signedOut(tx, clock, agents, row.login);
        if (last.how === "quota" && agents)
          askUsage(tx, clock, row.login.id, "limit", row.login.folder);
      }
    });
  }

  /**
   * Saves what comes after the last saved event: what decides something at once, activities
   * together. A gap means that this source can't be right.
   */
  async function take(id: ExecutionId, events: AsyncIterable<ShimEvent>) {
    const row = rowOf(id);
    if (!row) return;
    const mask = store.read((tx) => maskFor(tx, vault, row.run));
    let last = row.spool ?? 0;
    let waiting: ShimEvent[] = [];
    let size = 0;
    const flush = () => {
      if (waiting.length) save(id, waiting, mask);
      waiting = [];
      size = 0;
    };
    const source = events[Symbol.asyncIterator]();
    const ask = () => {
      const next = source.next();
      // If we leave before it answers, nobody else hears of its error.
      next.catch(() => {});
      return next;
    };
    let pause: Promise<undefined> | undefined;
    try {
      for (let next = ask(); ; ) {
        const got = await (pause ? Promise.race([next, pause]) : next);
        if (over) return;
        if (got === undefined) {
          pause = undefined;
          flush();
          continue;
        }
        if (got.done) return flush();
        const event = got.value;
        next = ask();
        if (event.number <= last) continue;
        if (event.number !== last + 1) throw new Error("an event of the agent is missing");
        last = event.number;
        waiting.push(event);
        if (event.is === "activity") size += JSON.stringify(event).length;
        if (event.is !== "activity" || waiting.length >= BATCH || size >= BATCH_SIZE) flush();
        else pause ??= new Promise((done) => void clock.after(BATCH_TIME, () => done(undefined)));
      }
    } finally {
      void source.return?.()?.catch(() => {});
    }
  }

  async function watch(id: ExecutionId) {
    for (;;) {
      const row = over ? undefined : rowOf(id);
      if (!row || row.logOver) return;
      let end = () => {};
      try {
        const line = await backend.connect_shim(id);
        line.knowledge?.((request) => {
          try {
            const context = (tx: ReadTx) => {
              const row = tx.table("executions").get(id);
              const run = row && tx.table("runs").get(row.run);
              const attempt = run?.facts.attempts.find((entry) => entry.id === row?.attempt);
              return row && run && attempt && !over ? { row, run, attempt } : undefined;
            };
            const unavailable = { sent: false, text: "Not available now, go on without it" };
            if (request.tool === "ask_history")
              return store.read((tx) => {
                const current = context(tx);
                return current
                  ? knowledgeHistoryCall(tx, request, current.row, current.run, current.attempt)
                  : unavailable;
              });
            const writesText =
              suggestsKnowledge(request.tool) || request.tool === "knowledge_feedback";
            const known = writesText
              ? store.read((tx) => {
                  const current = context(tx);
                  if (!current) return () => true;
                  const mask = maskFor(tx, vault, current.run.id);
                  const known = knownSecretIn(tx, vault);
                  return (text: string) => mask.text(text) !== text || known(text);
                })
              : () => false;
            return store.change((tx) => {
              const current = context(tx);
              return current
                ? knowledgeCall(
                    tx,
                    clock,
                    request,
                    current.row,
                    current.run,
                    current.attempt,
                    known,
                  )
                : unavailable;
            });
          } catch {
            return { sent: false, text: "Not available now, go on without it" };
          }
        });
        lines.set(id, { line, ended: new Promise((done) => (end = () => done(undefined))) });
        if (!over) await take(id, line.events(row.spool ?? 0));
      } catch {
        // The line broke, or the container has ended. What was missed is still in the spool.
      } finally {
        end();
        lines.get(id)?.line.close();
        lines.delete(id);
      }
      await new Promise<void>((done) => void clock.after(TRY_AGAIN, done));
    }
  }

  return {
    /** Listens until the execution is over. Following twice is the same. */
    follow(id: ExecutionId): Promise<void> {
      const found =
        followed.get(id) ??
        watch(id)
          .catch(() => {})
          .finally(() => followed.delete(id));
      followed.set(id, found);
      return found;
    },
    /** After the end: everything that was written down. Throws if it can't be read. */
    async drain(id: ExecutionId): Promise<void> {
      await take(id, backend.read_spool(id, rowOf(id)?.spool ?? 0));
    },
    /**
     * Undefined if there is no line, or it ended before an answer came: the same command may be
     * sent again.
     */
    async send(id: ExecutionId, command: ShimCommand): Promise<ShimAnswer | undefined> {
      const found = lines.get(id);
      return found && Promise.race([found.line.send(command).catch(() => undefined), found.ended]);
    },
    close() {
      over = true;
      for (const { line } of lines.values()) line.close();
    },
  };
}
