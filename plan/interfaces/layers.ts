// The layers and modules of Runvo: the one list. tests/layers compares it with the real imports, page.ts draws it.
// One module: its name, the milestone of the plan that builds it, and what it does.
// Example: ["Clock", "M1a", "Time and new ids; tests set it"]
// Above each module: what its milestone brings, then the file and the name of its real code ("file > name").
export type Module = [name: string, milestone: string, does: string];
export type Package = {
  layer: string;
  may: string[];
  about: string;
  modules: Module[];
  implements?: string;
  runs: string;
};
const every = "server, browser, phone, desktop, CLI, runner";
export const PACKAGES: Record<string, Package> = {
  core: {
    layer: "Shared library",
    may: [],
    runs: every,
    about: "Words and rules. No network, disk, clock or database.",
    modules: [
      // M1a: the base: server, runner, script steps
      // code: packages/core/src/pipeline/text.ts > pipelineText
      ["PipelineText", "M1a", "Reads, writes and checks the YAML"],
      // M1b: editor, CLI, schedules, connections
      // code: packages/core/src/pipeline/edit.ts > pipelineEdit
      ["PipelineEdit", "M1b", "Adds, moves and changes steps; shows differences"],
      // M1a: the base: server, runner, script steps
      // code: packages/core/src/runs/index.ts > runRules
      ["RunRules", "M1a", "What happens next in a run, and which buttons are possible"],
      // M2a: first agents: questions, permissions, Inbox
      // code: packages/core/src/agents/index.ts > agentRules
      ["AgentRules", "M2a", "What an agent step waits for and is told next"],
      // M1a: the base: server, runner, script steps
      // code: packages/core/src/queue/index.ts > queueRules
      ["QueueRules", "M1a", "Runs with the same concurrency key"],
      // M1a: the base: server, runner, script steps
      // code: packages/core/src/access/index.ts > accessRules
      ["AccessRules", "M1a", "Who may do what, and from where"],
      // M1a: the base: server, runner, script steps
      // code: packages/core/src/pipeline/policy.ts > policyRules
      ["PolicyRules", "M1a", "Limits that hold for everybody"],
      // M1a: the base: server, runner, script steps
      // code: packages/core/src/trust/index.ts > trustRules
      ["TrustRules", "M1a", "Trusted or not, by starter, code and text"],
      // M2c: tools inside steps, shared knowledge
      // not built as listed, closest: packages/core/src/knowledge/index.ts > memoryMove
      ["KnowledgeRules", "M2c", "From suggested to in use to removed"],
    ],
  },
  api: {
    layer: "Contracts",
    may: ["core"],
    runs: "server and every client",
    about: "Everything a client can ask of the server, and what the server tells by itself.",
    modules: [
      // M1a: the base: server, runner, script steps
      // types only: packages/api/src/inputs.ts > Operations
      ["Operations", "M1a", "Each operation with what goes in and out"],
      // M1a: the base: server, runner, script steps
      // types only: packages/api/src/views.ts > LiveEvent
      ["LiveEvent", "M1a", "Numbered news for open pages"],
    ],
  },
  protocol: {
    layer: "Contracts",
    may: ["core"],
    runs: "server, runner, agent containers",
    about: "What server, runner and shim say to each other. Never in a client.",
    modules: [
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/start/runner.ts > makeRunner
      ["RunnerRequests", "M1a", "Start, stop, files, logs, images, logins"],
      // M2a: first agents: questions, permissions, Inbox
      // code: packages/backend/src/shim.ts > connectShim
      ["ShimLine", "M2a", "The line to a working agent"],
      // M2a: first agents: questions, permissions, Inbox
      // code: packages/backend/src/runner.ts > terminal
      ["Terminal", "M2a", "The sign-in terminal"],
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/networks/index.ts > connectProxy
      ["ProxyRules", "M1a", "Which step may reach which hosts"],
      // M1a: the base: server, runner, script steps
      // code: packages/installation/src/index.ts > openInstallation
      ["Installation", "M1a", "Id and markers, so that volumes are never mixed up"],
    ],
  },
  ports: {
    layer: "Server: what it needs",
    may: ["core", "protocol"],
    runs: "server",
    about:
      "What the services need from outside, so each part can be replaced and tests can use fakes.",
    modules: [
      // M1a: the base: server, runner, script steps
      // code: packages/db/src/store.ts > openStore
      ["Store", "M1a", "Transactions, jobs, events"],
      // M1a: the base: server, runner, script steps
      // code: packages/backend/src/runner.ts > connectRunner
      ["Backend", "M1a", "The machine that runs steps"],
      // M2a: first agents: questions, permissions, Inbox
      // code: packages/agents/src/index.ts > agentCatalog
      ["AgentCatalog", "M2a", "What to start for each agent"],
      // M3: public address; GitHub, GitLab and HTTP events
      // not built as listed, closest: packages/services/src/triggers/index.ts > makeTriggers
      ["EventSource", "M3", "GitHub, GitLab, HTTP and Gmail events"],
      // M1b: editor, CLI, schedules, connections
      // not built as listed, closest: packages/connectors/src/gitlab/index.ts > gitlabCodeHost
      ["CodeHost", "M1b", "Repositories, commits, comments"],
      // M2b: push, long waits, the other agent CLIs
      // not built as listed, closest: packages/connectors/src/telegram/index.ts > telegramConnect
      ["Channel", "M2b", "Telegram, Slack, email, push"],
      // M1b: editor, CLI, schedules, connections
      // code: packages/db/src/vault.ts > openVault
      ["Vault", "M1b", "Encrypts secrets, masks logs"],
      // M1a: the base: server, runner, script steps
      // code: packages/db/src/files.ts > openFiles
      ["Files", "M1a", "Files the server keeps"],
      // M1a: the base: server, runner, script steps
      // code: packages/db/src/logs.ts > openLogs
      ["LogStore", "M1a", "One log for each execution"],
      // M1a: the base: server, runner, script steps
      // types only: packages/ports/src/rows.ts > Tables
      ["Tables", "M1a", "Every table, and who writes it"],
      // M1a: the base: server, runner, script steps
      // code: apps/server/src/clock.ts > realClock
      ["Clock", "M1a", "Time and new ids; tests set it"],
    ],
  },
  services: {
    layer: "Server: what it does",
    may: ["core", "api", "ports"],
    runs: "server",
    about: "What the app does. Pages, bots, triggers, the CLI and the main agent all end up here.",
    modules: [
      // M1a: the base: server, runner, script steps
      // code: packages/services/src/door/index.ts > makeDoor
      ["Door", "M1a", "The one way in: sign-in, access, input, audit"],
      // M1a: the base: server, runner, script steps
      // code: packages/services/src/projects/index.ts > makeProjects
      ["Projects", "M1a", "Projects"],
      // M1a: the base: server, runner, script steps
      // code: packages/services/src/pipelines/index.ts > makePipelines
      ["Pipelines", "M1a", "Pipelines, versions, saved inputs, examples"],
      // M1a: the base: server, runner, script steps
      // code: packages/services/src/starts/index.ts > makeStarts
      ["Starts", "M1a", "From a wish to a run: inputs, commit, trust, pause, line"],
      // M1a: the base: server, runner, script steps
      // code: packages/services/src/runs/index.ts > makeRuns
      ["Runs", "M1a", "The engine; the only writer of runs"],
      // M1b: editor, CLI, schedules, connections
      // code: packages/services/src/inbox/index.ts > makeInbox
      ["Inbox", "M1b", "Everything that waits for a person"],
      // M2a: first agents: questions, permissions, Inbox
      // code: packages/services/src/agents/index.ts > makeAgents
      ["Agents", "M2a", "Logins, slots, quota, model lists"],
      // M1b: editor, CLI, schedules, connections
      // code: packages/services/src/triggers/index.ts > makeTriggers
      ["Triggers", "M1b", "Events and schedules"],
      // M1b: editor, CLI, schedules, connections
      // code: packages/services/src/connections/index.ts > makeConnections
      ["Connections", "M1b", "Accounts, secrets, tools"],
      // M2c: tools inside steps, shared knowledge
      // code: packages/services/src/knowledge/index.ts > makeKnowledge
      ["Knowledge", "M2c", "Search, suggest, approve"],
      // M4a: the main agent and its chat
      // code: packages/services/src/chat/index.ts > makeChat
      ["Chat", "M4a", "The main agent and its control tools"],
      // M1a: the base: server, runner, script steps
      // code: packages/services/src/people/index.ts > makePeople
      ["People", "M1a", "Sign-in, passkeys, paired accounts, CLI keys"],
      // M1a: the base: server, runner, script steps
      // code: packages/services/src/system/index.ts > makeSystem
      ["System", "M1a", "Status, pause, settings, backup, lock"],
      // M2a: first agents: questions, permissions, Inbox
      // not built as listed, closest: packages/services/src/notifications/index.ts > askNotification
      ["Notifier", "M2a", "Messages to people"],
      // M1a: the base: server, runner, script steps
      // code: packages/services/src/live/index.ts > makeLive
      ["Live", "M1a", "News to open pages"],
    ],
  },
  db: {
    layer: "Server: connections to the outside",
    may: ["core", "ports"],
    runs: "server",
    about: "SQLite and files on disk.",
    implements: "Store, Files, LogStore",
    modules: [],
  },
  backend: {
    layer: "Server: connections to the outside",
    may: ["core", "protocol", "ports"],
    runs: "server",
    about: "Talks to the runner. Later also remote machines and Kubernetes.",
    implements: "Backend",
    modules: [],
  },
  connectors: {
    layer: "Server: connections to the outside",
    may: ["core", "ports"],
    runs: "server",
    about: "One folder each: github, gitlab, http, gmail, telegram, slack, email, push.",
    implements: "EventSource, CodeHost, Channel",
    modules: [],
  },
  agents: {
    layer: "Server: connections to the outside",
    may: ["core", "protocol", "ports"],
    runs: "server and agent containers",
    about: "One folder per CLI: claude, codex, agy, opencode, pi.",
    implements: "AgentCatalog",
    modules: [
      // M2a: first agents: questions, permissions, Inbox
      // code: packages/agents/src/drivers.ts > drivers
      ["AgentDriver", "M2a", "Starts a CLI in the container"],
      // M2a: first agents: questions, permissions, Inbox
      // code: packages/agents/src/claude/driver.ts > conversation
      ["AgentSession", "M2a", "The conversation with it, in our one format"],
    ],
  },
  runner: {
    layer: "Running the steps",
    may: ["core", "protocol"],
    runs: "its own container",
    about: "The only program with the Docker socket.",
    implements: "RunnerRequests",
    modules: [
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/start/journal.ts > makeJournal
      ["Journal", "M1a", "Written before Docker is asked"],
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/start/gate.ts > makeGate
      ["Gate", "M1a", "One queue for every start and stop"],
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/start/containers.ts > makeContainers
      ["Containers", "M1a", "Docker, only what we use"],
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/start/images.ts > makeImages
      ["Images", "M1a", "Approved images only"],
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/networks/index.ts > makeNetworks
      ["Networks", "M1a", "One closed network per step"],
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/files/index.ts > makeStepFiles
      ["StepFiles", "M1a", "Copies and publishes files"],
      // M1a: the base: server, runner, script steps
      // code: packages/runner/src/disk/index.ts > makeDisk
      ["Disk", "M1a", "Measures and guards the space"],
    ],
  },
  installation: {
    layer: "Running the steps",
    may: ["core", "protocol"],
    runs: "server, runner, setup",
    about: "Compares the markers in the volumes.",
    implements: "Installation",
    modules: [],
  },
  client: {
    layer: "Client library",
    may: ["core", "api"],
    runs: "browser, phone, desktop, CLI",
    about:
      "Talks to the server: asks, stays up to date, connects again. Knows no React and no browser.",
    modules: [
      // M1a: the base: server, runner, script steps
      // code: packages/client/src/browser.ts > browserPlatform
      ["Platform", "M1a", "What each program brings: requests, storage"],
      // M1a: the base: server, runner, script steps
      // code: packages/client/src/calls.ts > makeCalls
      ["Calls", "M1a", "Ask once; a repeat counts once"],
      // M1a: the base: server, runner, script steps
      // code: packages/client/src/views.ts > makeViews
      ["Views", "M1a", "Ask and stay up to date"],
      // M1a: the base: server, runner, script steps
      // code: packages/client/src/live.ts > makeLiveLine
      ["LiveLine", "M1a", "Live news, catches up after a break"],
      // M1a: the base: server, runner, script steps
      // code: packages/client/src/client.ts > transfers
      ["Transfers", "M1a", "Downloads and terminals"],
      // M1a: the base: server, runner, script steps
      // code: packages/client/src/client.ts > session
      ["Session", "M1a", "Which server, signed in or not"],
    ],
  },
  screens: {
    layer: "Screens without drawing",
    may: ["core", "api", "client"],
    runs: "browser, phone, desktop",
    about: "What each screen knows and can do. Each app only draws it.",
    modules: [
      // M1a: the base: server, runner, script steps
      // code: apps/web/src/device.ts > browserDevice
      ["Device", "M1a", "What only the device can do"],
      // M1a: the base: server, runner, script steps
      // code: packages/screens/src/home.ts > openHome
      ["HomeScreen", "M1a", "Projects, pause, stop everything"],
      // M1a: the base: server, runner, script steps
      // code: packages/screens/src/run.ts > openRunView
      ["RunScreen", "M1a", "A run, its steps and buttons"],
      // M1a: the base: server, runner, script steps
      // code: packages/screens/src/log.ts > openLog
      ["LogScreen", "M1a", "Live log and search"],
      // M1b: editor, CLI, schedules, connections
      // code: packages/screens/src/editor.ts > openEditor
      ["EditorScreen", "M1b", "Pipeline editor with undo"],
      // M1b: editor, CLI, schedules, connections
      // code: packages/screens/src/inbox.ts > openInbox
      ["InboxScreen", "M1b", "Questions and approvals"],
      // M1b: editor, CLI, schedules, connections
      // not built as listed, closest: packages/screens/src/webCalls.ts > openTriggerList
      ["TriggersScreen", "M1b", "Triggers, schedules, held events"],
      // M1b: editor, CLI, schedules, connections
      // not built as listed, closest: apps/web/src/SecretsPage.tsx
      ["ConnectionsScreen", "M1b", "Accounts, secrets, tools"],
      // M1b: editor, CLI, schedules, connections
      // code: packages/screens/src/setup.ts > openSetup
      ["SetupScreen", "M1b", "First start"],
      // M2a: first agents: questions, permissions, Inbox
      // code: packages/screens/src/activity.ts > openActivity
      ["ActivityScreen", "M2a", "What an agent does"],
      // M2a: first agents: questions, permissions, Inbox
      // not built as listed, closest: apps/web/src/TerminalSignInPage.tsx
      ["SignInScreen", "M2a", "Terminal for signing in"],
      // M2c: tools inside steps, shared knowledge
      // not built as listed, closest: packages/screens/src/memories.ts > openMemories
      ["KnowledgeScreen", "M2c", "Entries, search, approve"],
      // M4a: the main agent and its chat
      // code: packages/screens/src/chat.ts > openChat
      ["ChatScreen", "M4a", "The main agent"],
      // M1a: the base: server, runner, script steps
      // code: packages/screens/src/words.ts > words
      ["Words", "M1a", "The same names and colours for states"],
    ],
  },
  "apps/server": {
    layer: "Program",
    may: [
      "core",
      "api",
      "protocol",
      "ports",
      "services",
      "db",
      "backend",
      "connectors",
      "agents",
      "installation",
    ],
    runs: "its own container",
    about: "Puts the server parts together, and turns web requests into calls to the Door.",
    modules: [],
  },
  "apps/shim": {
    layer: "Program",
    may: ["core", "protocol", "agents"],
    runs: "every agent container",
    about: "Keeps the conversation with the agent.",
    implements: "ShimLine",
    modules: [],
  },
  "apps/runner": {
    layer: "Program",
    may: ["core", "protocol", "runner", "installation"],
    runs: "its own container",
    about: "Starts the runner and its socket.",
    modules: [],
  },
  "apps/setup": {
    layer: "Program",
    may: ["core", "protocol", "db", "runner", "installation"],
    runs: "once, before the first start",
    about: "Makes the installation: id, databases, markers.",
    modules: [],
  },
  "apps/proxy": {
    layer: "Program",
    may: ["core", "protocol"],
    runs: "its own container",
    about: "Lets steps reach only their allowed hosts.",
    modules: [],
  },
  "apps/cli": {
    layer: "App",
    may: ["core", "api", "client"],
    runs: "your computer",
    about: "Commands and scripts.",
    modules: [],
  },
  "apps/web": {
    layer: "App",
    may: ["core", "api", "client", "screens"],
    runs: "browser, also installed on the phone",
    about: "React pages.",
    modules: [],
  },
  "apps/desktop": {
    layer: "App",
    may: ["apps/web", "client", "screens"],
    runs: "your computer, later",
    about: "A window around the web pages, with system notifications.",
    modules: [],
  },
  "apps/mobile": {
    layer: "App",
    may: ["core", "api", "client", "screens"],
    runs: "iPhone and Android, later",
    about: "React Native, only if the installed web app isn't enough.",
    modules: [],
  },
};
/** Packages that must work anywhere: they compile without browser, Bun or Node types. */
export const PORTABLE = ["core", "api", "client", "screens"];
