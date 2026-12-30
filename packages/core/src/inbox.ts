import { isTerminal } from "./runs/state";
import type { AskKind, RunState } from "./types";

export function canIgnoreAsk(kind: AskKind, run: RunState | undefined): boolean {
  return kind === "unclear" && run !== undefined && isTerminal(run);
}
