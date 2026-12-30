import type { AgentSpoolEvent, SessionCheck } from "../types";

type End = Extract<AgentSpoolEvent, { is: "turn_ended" }>;

/** A handoff is evidence until the CLI refuses it or the server makes the message due again. */
export function sessionTurn(check: SessionCheck, event: End, ownerAnswer: boolean): SessionCheck {
  const last = check.turns.at(-1);
  if (!last || last.ended) return check;
  const early = event.how === "error" || event.how === "quota" || event.how === "sign_in";
  const open = event.calls.open.some(
    (call) => !["search_knowledge", "read_knowledge", "ask_history"].includes(call),
  );
  const dueAgain =
    last.message !== undefined && early && !open && !event.calls.total && !ownerAnswer;
  const turns = check.turns.slice(0, -1);
  if (!event.promptRefused && !dueAgain)
    turns.push({
      ...last,
      ended: !event.cutOff,
      ...(event.nativeTurn !== undefined && { nativeTurn: event.nativeTurn }),
    });
  return { ...check, turns };
}
