import { notBuilt } from "@runvo/core";
import type { Files, LogStore, Store } from "@runvo/ports";

/** Only `./setup` creates a database; opening one that is missing is a problem, not a new one. */
export const createStore = (_file: string): void => {
  throw new Error("createStore isn't built yet");
};
export const openStore = (_file: string): Store => notBuilt("Store");
export const openLogs = (_folder: string): LogStore => notBuilt("LogStore");
export const openFiles = (_folder: string): Files => notBuilt("Files");
