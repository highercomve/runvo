import type * as c from "@runvo/core";
import { notBuilt } from "@runvo/core";
import type { HomeScreen, LogScreen, OpenScreen, RunScreen, Words } from "./interfaces";

export * from "./interfaces";
export const openHome: OpenScreen<null, HomeScreen> = () => notBuilt("HomeScreen");
export const openRun: OpenScreen<c.RunId, RunScreen> = () => notBuilt("RunScreen");
export const openLog: OpenScreen<c.ExecutionId, LogScreen> = () => notBuilt("LogScreen");
export const words: Words = notBuilt("Words");
