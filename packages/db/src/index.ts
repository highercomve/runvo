export { openFiles } from "./files";
export { openLogs } from "./logs";
export { newRecoveryKey, type Recovery, readRecoveryKey, type SealedMaster, sealMaster } from "./recovery";
export { storeProblem } from "./store";

import { createStore as create, openStore as open } from "./store";

export const createStore = (file: string, installation?: string): void => create(file, installation);
export const openStore = (file: string, installation?: string) => open(file, undefined, installation);
