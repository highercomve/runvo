import type { AgentCatalog } from "@runvo/ports";
import { agyEntry } from "./agy/catalog";
import { claudeEntry } from "./claude/catalog";
import { codexEntry } from "./codex/catalog";

export { short as shortActivity, title as activityTitle } from "./claude/activity";
export * from "./interfaces";

type Entry = { [K in "models" | "account" | "usage"]: ReturnType<AgentCatalog[K]> } & {
  facts: ReturnType<AgentCatalog["facts"]>;
};

const entries: Record<string, Entry> = { claude: claudeEntry, codex: codexEntry, agy: agyEntry };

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
  usage: (agent) => entry(agent).usage,
  account: (agent) => entry(agent).account,
};
