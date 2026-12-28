// Where each CLI keeps its things. The runner mounts exactly this, whatever a request says (CONTRACTS 5).
export type AgentHome = {
  /** The CLI's config folder. The folder of the login is mounted here. */
  config: string;
  /** Folders below `config` that must not be shared: each gets the attempt's own folder. */
  private: string[];
  env: Record<string, string>;
};
export const AGENT_USER = 1000;
/** `private` and `env` come from what M0 found in the folder of a real login. */
export const AGENT_HOMES: Record<string, AgentHome> = {
  claude: {
    config: "/home/agent/.claude",
    private: ["projects", "todos", "tasks", "plans", "sessions", "session-env", "shell-snapshots", "file-history", "statsig", "plugins", "backups", "cache", "debug", "ide", "telemetry"],
    env: {
      CLAUDE_CONFIG_DIR: "/home/agent/.claude",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_CRON: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      DISABLE_AUTOUPDATER: "1",
    },
  },
};
