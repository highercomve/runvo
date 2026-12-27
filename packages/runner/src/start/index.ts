import { notBuilt } from "@runvo/core";
import type { RunnerRequests } from "@runvo/protocol";
import type { Containers, Gate, Images, Journal, RunnerParts, RunnerSettings, StartHelper } from "../interfaces";

/** Only `./setup` creates `runner.db`; opening one that is missing is a problem, not a new one. */
export const createJournal = (_file: string): void => {
  throw new Error("createJournal isn't built yet");
};
export const makeJournal = (_: RunnerSettings): Journal => notBuilt("Journal");
export const makeGate = (_: Omit<RunnerParts, "gate">): Gate => notBuilt("Gate");
export const makeContainers = (_: RunnerSettings): Containers & { helper: StartHelper } => notBuilt("Containers");
export const makeImages = (_: RunnerSettings): Images => notBuilt("Images");
/** Answers every request of the server with the parts. */
export const makeRunner = (_: RunnerParts): RunnerRequests => notBuilt("Runner");
