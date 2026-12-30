// Where each CLI keeps its things. The runner mounts exactly this, whatever a request says
// (CONTRACTS 5).
export type AgentHome = {
  /** The CLI's config folder. The folder of the login is mounted here. */
  config: string;
  /** The CLI’s search path for the shared skills. */
  skills: string;
  /** Folders below `config` that must not be shared: each gets the attempt's own folder. */
  private: string[];
  env: Record<string, string>;
  /**
   * Folders below `config` for settings. They are always empty and read-only, so that nothing but
   * our own flags counts. Some are names of files: a folder there counts as no file.
   */
  empty?: string[];
  /**
   * Even a question about models or the account may renew the login. In a read-only folder the new
   * one would be lost, and the old one no longer counts.
   */
  renewsWhenAsked?: true;
};

export const AGENT_USER = 1000;

/** `private` and `env` come from what M0 found in the folder of a real login. */
export const AGENT_HOMES: Record<string, AgentHome> = {
  claude: {
    config: "/home/agent/.claude",
    skills: "/etc/claude-code/.claude/skills",
    private: [
      "projects",
      "todos",
      "tasks",
      "plans",
      "sessions",
      "session-env",
      "shell-snapshots",
      "file-history",
      "statsig",
      "plugins",
      "backups",
      "cache",
      "debug",
      "ide",
      "telemetry",
    ],
    env: {
      CLAUDE_CONFIG_DIR: "/home/agent/.claude",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_CRON: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      DISABLE_AUTOUPDATER: "1",
    },
  },
  codex: {
    config: "/home/agent/.codex",
    skills: "/home/agent/.agents/skills",
    private: [
      "sessions",
      "archived_sessions",
      "shell_snapshots",
      "plugins",
      "skills",
      "cache",
      "log",
      "tmp",
      "sqlite",
      "memories",
      "goals",
      "generated_skills",
    ],
    env: { CODEX_HOME: "/home/agent/.codex", CODEX_SQLITE_HOME: "/home/agent/.codex/sqlite" },
    empty: ["rules"],
    renewsWhenAsked: true,
  },
  // A sign-in leaves only `antigravity-cli/antigravity-oauth-token-unified` and its `-session`
  // there (seen by their times in the login of M0). All the rest comes from conversations.
  agy: {
    config: "/home/agent/.gemini",
    skills: "/home/agent/.gemini/config/skills",
    private: [
      ...[
        "conversations",
        "brain",
        "annotations",
        "implicit",
        "media_cas",
        "mcp",
        "cache",
        "log",
        "crashes",
        "bin",
        "builtin",
      ],
      // A file with the titles of all conversations. With a folder in its place agy works without
      // it (tested).
      "conversation_summaries.db",
    ].map((name) => `antigravity-cli/${name}`),
    // GODEBUG: agy, a Go program, fills the field for a hidden address with noise. Our proxy
    // refuses that field, since it can't tell whether another host is hidden there.
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", GODEBUG: "tlsechgrease=0" },
    // Where agy looks for settings, hooks, tool servers, skills and rules. Some are names of files:
    // a folder there counts as no file (tested).
    empty: [
      "config",
      "skills",
      "AGENTS.md",
      "GEMINI.md",
      ...["settings.json", "hooks.json", "skills", "plugins"].map(
        (name) => `antigravity-cli/${name}`,
      ),
    ],
  },
};

export const CLAUDE_RUN_HOSTS = ["api.anthropic.com", "platform.claude.com"];
export const CODEX_RUN_HOSTS = ["chatgpt.com", "auth.openai.com"];

export const explainerCredential = (cli: string) =>
  cli === "claude" ? ".credentials.json" : "auth.json";

export function explainerHosts(agent: string | undefined): readonly string[] | undefined {
  return agent === "claude" ? CLAUDE_RUN_HOSTS : agent === "codex" ? CODEX_RUN_HOSTS : undefined;
}
