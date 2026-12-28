import { notBuilt } from "@runvo/core";
import type { AgentDriver } from "./interfaces";

/** For the shim, inside the container. */
export const drivers: Record<string, AgentDriver> = { claude: notBuilt<AgentDriver>("Claude's driver") };
