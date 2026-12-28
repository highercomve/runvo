import type { Activity, AttemptId, ExecutionId } from "@runvo/core";
import type { Mask, Ports, Row, ShimAnswer, ShimCommand, ShimEvent, ShimLine, Tx } from "@runvo/ports";
import { maskFor } from "../connections";
import { apply, mark } from "../runs/change";
import { signedIn } from "./logins";

const TRY_AGAIN = 1000;
const MAX_ITEMS = 10_000;
const MAX_BYTES = 50_000_000;
const CALLS: Activity["kind"][] = ["tool_call", "mcp_call", "command", "file_edit", "search", "subagent"];
export const isCall = ({ kind }: Activity): boolean => CALLS.includes(kind);
const NO_MORE = "There is more, but only this much of an agent's activity is kept.";

export const activityId = (attempt: AttemptId, position: number): string => `${attempt}/${String(position).padStart(8, "0")}`;

function hideAll(mask: Mask, value: unknown): unknown {
  if (typeof value === "string") return mask.text(value);
  if (Array.isArray(value)) return value.map((item) => hideAll(mask, item));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [mask.text(key), hideAll(mask, item)]));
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
        calls: { total: event.calls.total, open: list(event.calls.open), failed: list(event.calls.failed) },
      };
    case "activity": {
      const { title, input, result } = event.activity;
      return {
        ...event,
        activity: { ...event.activity, title: mask.text(title), ...(input !== undefined && { input: hideAll(mask, input) }), ...(result !== undefined && { result: hideAll(mask, result) }) },
      };
    }
    case "asks":
      return { ...event, text: mask.text(event.text), ...(event.choices && { choices: list(event.choices) }) };
    case "finished":
      return { ...event, output: mask.text(event.output) };
    default:
      return event;
  }
}

/** Keeps one row for each activity of an attempt. What is said again replaces what was said before. */
function keep(tx: Tx, now: number, row: Row<"executions">, attempt: AttemptId, activity: Activity): Row<"executions">["activity"] {
  const count = row.activity ?? { items: 0, bytes: 0, calls: 0 };
  const table = tx.table("activities");
  const before = table.find({ attempt, key: activity.id }, { limit: 1 })[0];
  const size = JSON.stringify(activity).length;
  const grows = size - (before ? JSON.stringify(before.activity).length : 0);
  const full = count.items > MAX_ITEMS || count.bytes + grows > MAX_BYTES;
  const tell = (id: string) => tx.events.add({ at: now, about: { run: row.run, execution: row.id }, is: "activity", data: { attempt, row: id } });
  const add = (key: string, what: Activity) => {
    const id = activityId(attempt, count.items);
    table.add({ id, attempt, key, activity: what });
    tell(id);
  };
  if (before) {
    const { input: _, result: __, ...short } = activity;
    table.replace(before, { ...before, activity: full && grows > 0 ? short : activity });
    tell(before.id);
    return full && grows > 0 ? count : { ...count, bytes: count.bytes + grows };
  }
  if (count.items > MAX_ITEMS) return count;
  if (full || count.items === MAX_ITEMS) {
    add("no more", { id: "no more", kind: "unknown", status: "done", title: NO_MORE, begin: activity.begin });
    return { ...count, items: MAX_ITEMS + 1 };
  }
  add(activity.id, activity);
  return { items: count.items + 1, bytes: count.bytes + size, calls: count.calls + (isCall(activity) ? 1 : 0) };
}

/** The live line to each shim, and what it wrote down while nobody listened. */
export function makeLines({ store, backend, clock, vault, agents }: Ports) {
  const followed = new Map<ExecutionId, Promise<void>>();
  const lines = new Map<ExecutionId, { line: ShimLine; ended: Promise<undefined> }>();
  let over = false;
  const rowOf = (id: ExecutionId) => store.read((tx) => tx.table("executions").get(id));

  /** Saves an event with all that it changes. Whoever comes second changes nothing. */
  function save(id: ExecutionId, event: ShimEvent, mask: Mask) {
    if (over) throw new Error("the program ends");
    const hidden = hide(mask, event);
    store.change((tx) => {
      const row = tx.table("executions").get(id);
      const attempt =
        row &&
        tx
          .table("runs")
          .get(row.run)
          ?.facts.attempts.find((entry) => entry.id === row.attempt);
      if (!row || !attempt || row.launchVersion === undefined || event.number !== (row.spool ?? 0) + 1) return;
      const activity = hidden.is === "activity" ? keep(tx, clock.now(), row, attempt.id, hidden.activity) : row.activity;
      mark(tx, id, { spool: event.number, ...(activity && { activity }) });
      apply(tx, clock, row.run, { is: "agent", attempt: attempt.id, launchVersion: row.launchVersion, event: { is: "spool", event: hidden } });
      if (hidden.is === "turn_ended" && hidden.how === "sign_in" && row.login) signedOut(tx, row.login);
    });
  }

  function signedOut(tx: Tx, { id, folder }: NonNullable<Row<"executions">["login"]>) {
    const login = tx.table("logins").get(id);
    if (!login) return;
    // Somebody signed in while this step still had the folder of before.
    if (login.folder !== undefined && login.folder !== folder && !login.expired) return signedIn(tx, clock, login.agent);
    if (login.folder !== folder) return;
    const name = agents?.facts(login.agent).name ?? login.agent;
    tx.table("logins").replace(login, { ...login, expired: true, problem: `${name} doesn't accept this sign-in any more. Sign in again.` });
    tx.events.add({ at: clock.now(), about: {}, is: "changed", data: { what: "agents" } });
  }

  /** Saves what comes after the last saved event. A gap means that this source can't be right. */
  async function take(id: ExecutionId, events: AsyncIterable<ShimEvent>) {
    const row = rowOf(id);
    if (!row) return;
    const mask = store.read((tx) => maskFor(tx, vault, row.run));
    let saved = row.spool ?? 0;
    for await (const event of events) {
      if (over) return;
      if (event.number <= saved) continue;
      if (event.number !== saved + 1) throw new Error("an event of the agent is missing");
      save(id, event, mask);
      saved = event.number;
    }
  }

  async function watch(id: ExecutionId) {
    for (;;) {
      const row = over ? undefined : rowOf(id);
      if (!row || row.logOver) return;
      let end = () => {};
      try {
        const line = await backend.connect_shim(id);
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
    /** Undefined if there is no line, or it ended before an answer came: the same command may be sent again. */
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
