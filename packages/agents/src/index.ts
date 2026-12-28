import { notBuilt } from "@runvo/core";
import type { AgentCatalog } from "@runvo/ports";

export * from "./interfaces";
/** For the server: what to start for each CLI, and how to read its short answers. */
export const agentCatalog: AgentCatalog = notBuilt<AgentCatalog>("AgentCatalog");
