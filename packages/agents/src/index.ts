import type { AgentCatalog } from "@runvo/ports";
import { agyEntry } from "./agy/catalog";
import { claudeEntry } from "./claude/catalog";
import { codexEntry } from "./codex/catalog";

export * from "./interfaces";

const entries: Record<string, typeof claudeEntry> = { claude: claudeEntry, codex: codexEntry, agy: agyEntry };
const entry = (agent: string) => {
  const found = entries[agent];
  if (!found) throw new Error(`There is no agent "${agent}".`);
  return found;
};
/** For the server: what to start for each CLI, and how to read its short answers. */
export const agentCatalog: AgentCatalog = {
  list: () => Object.keys(entries),
  facts: (agent) => entry(agent).facts,
  models: (agent) => entry(agent).models,
  account: (agent) => entry(agent).account,
};
