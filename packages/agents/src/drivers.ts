import { agy } from "./agy/driver";
import { claude } from "./claude/driver";
import { codex } from "./codex/driver";
import type { AgentDriver } from "./interfaces";

/** For the shim, inside the container. */
export const drivers: Record<string, AgentDriver> = { claude, codex, agy };
