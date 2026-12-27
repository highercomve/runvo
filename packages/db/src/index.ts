export { openFiles } from "./files";
export { openLogs } from "./logs";

import { createStore as create, openStore as open } from "./store";

export const createStore = (file: string): void => create(file);
export const openStore = (file: string) => open(file);
