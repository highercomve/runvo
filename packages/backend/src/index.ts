import { notBuilt } from "@runvo/core";
import type { Backend } from "@runvo/ports";

/** The runner behind its unix socket (protocol: `RUNNER_SOCKET`). */
export const connectRunner = (_socket: string): Backend => notBuilt("Backend");
