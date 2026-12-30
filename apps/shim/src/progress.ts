import type { ActivityKind, AskId, Time } from "@runvo/core";
import type { ShimEvent } from "@runvo/protocol";

/** Our own tool `ask_human` isn't a call that counts. */
const CALLS: ActivityKind[] = [
  "tool_call",
  "mcp_call",
  "command",
  "file_edit",
  "search",
  "subagent",
  "plan",
];

/** What the events in the spool say about now. The same after a restart as before. */
export function newProgress() {
  /** Calls without a result, with the call that they belong to. */
  const running = new Map<string, string | undefined>();
  const seen = new Set<string>();
  let last = 0;
  const now = {
    number: 0,
    turn: 0,
    active: false,
    /** The container's work is over. */
    over: false,
    /** The spool is full, so nothing may go on. */
    full: false,
    session: undefined as string | undefined,
    message: undefined as string | undefined,
    turnMessage: undefined as string | undefined,
    handed: new Set<string>(),
    /** What the agent said last. */
    text: "",
    calls: 0,
    running,
    /** What a turn left running when it ended. */
    background: new Set<string>(),
    /** Permissions that nobody has decided yet. */
    permissions: new Set<AskId>(),
    /** Questions of this turn, so that the same call is one question. */
    asked: new Set<string>(),
    questions: { open: 0, all: 0 },
    /** Milliseconds of work until `pass` was called last, for `seconds`. */
    worked: 0,
    /** Time counts in a turn, but not while only a permission is open. */
    counts(): boolean {
      if (!now.active || !now.permissions.size) return now.active;
      const parents = new Set(running.values());
      return [...running.keys()].filter((id) => !parents.has(id)).length > now.permissions.size;
    },
    pass(at: Time) {
      if (now.counts()) now.worked += Math.max(0, at - last);
      last = at;
    },
    note(event: ShimEvent) {
      now.pass(event.at);
      now.number = event.number;
      if (event.is === "ready") now.session = event.session ?? now.session;
      if (event.is === "turn_began") {
        now.turn = event.turn;
        now.active = true;
        now.turnMessage = event.message;
        now.asked.clear();
        if (event.message) {
          now.handed.add(event.message);
          now.message = event.message;
          // A message comes only when every question is answered or expired.
          now.questions.open = 0;
        }
      }
      if (event.is === "turn_ended") {
        now.active = false;
        now.text = event.text ?? now.text;
        for (const id of running.keys()) now.background.add(id);
        running.clear();
        now.permissions.clear();
      }
      if (event.is === "activity" && CALLS.includes(event.activity.kind)) {
        const { id, status, parent } = event.activity;
        if (!seen.has(id)) now.calls++;
        seen.add(id);
        if (status !== "running") now.background.delete(id);
        if (status === "running") running.set(id, parent);
        else running.delete(id);
      }
      if (event.is === "asks" && event.kind === "permission") now.permissions.add(event.ask);
      if (event.is === "asks" && event.kind === "question") {
        now.asked.add(questionKey(event.text, event.choices));
        now.questions.open++;
        now.questions.all++;
      }
      if (event.is === "settled") now.permissions.delete(event.ask);
      if (event.is === "log_limit") now.full = true;
      if (
        event.is === "finished" ||
        event.is === "checkpointed" ||
        event.is === "checkpoint_failed"
      )
        now.over = true;
    },
  };
  return now;
}

export const questionKey = (question: string, choices?: string[]): string =>
  JSON.stringify([question, choices ?? []]);
