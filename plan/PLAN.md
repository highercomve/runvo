# Runvo: architecture plan

Status: **draft 67**. In the council rounds towards a 9, Opus and Gemini gave draft 45 a 9; the findings on it are fixed here. Owner's decisions: section 14. Date: 2026-12-26. No application code exists.
What the models can't show (limits, formats, isolation, backup) is in [CONTRACTS.md](CONTRACTS.md), the tests to write in [TESTS.md](TESTS.md), layers and module interfaces in [LAYERS.md](LAYERS.md), other platforms in [LATER.md](LATER.md); all are part of this plan. The visual version is
[index.html](index.html). **How start, Stop, Resume, Restart, Continue anyway and an agent's questions, permissions and work limit behave is decided by the checked models** [run](model/run.model.ts), [agent](model/agent.model.ts) (one agent step), [group](model/group.model.ts) (steps at the same time) [files](model/files.model.ts) (log, files and result), [knowledge](model/knowledge.model.ts) and [queue](model/queue.model.ts) (several runs with one key; run each with `bun`), shown in [howitworks.html](howitworks.html); where a text says something else, the model counts. Findings still to be worked in: [OPEN-FINDINGS.md](OPEN-FINDINGS.md).

## 1. Goal

A self-hosted application, for one owner, to create projects and run pipelines in them. A pipeline mixes AI agent steps (Claude, Codex,
agy, OpenCode, pi) and script steps, linear or parallel. Runs start from HTTP, email, GitHub, GitLab, a schedule, the UI, or a chat with a
main agent in the app, Telegram or Slack. When an agent needs a person, the question reaches them on any channel and can be answered there.

| # | Requirement |
|---|---|
| R1 | Projects containing pipelines and triggers |
| R2 | Agent steps: Claude, Codex, agy, OpenCode, pi, with interaction when the AI asks for something |
| R3 | Script steps |
| R4 | Linear and parallel steps; a parallel group is a barrier (1 → [2, 3, 4] → 5) |
| R5 | Triggers: HTTP endpoint, Gmail, GitHub and GitLab (new PR/MR, PR comment, new issue, issue comment), schedule |
| R6 | Long-running main agent on Slack and Telegram that can manage the whole app and start any pipeline |
| R7 | Logs for every step; stop, resume and restart |
| R8 | Attention requests by email, browser notification, Telegram and Slack, answerable from those channels |
| R9 | Pipeline CRUD in the UI; definitions in YAML |
| R10 | SQLite; TypeScript, Bun, React |
| R11 | Steps run in Docker; the app runs in Docker with a dev image (live reload) and a production image |
| R12 | Steps can use other command-line tools such as `gh` and `glab`, for example to read and write GitHub and GitLab projects, issues and PRs. The owner signs in to each tool in a terminal in the browser |

**Not in v1:** several users or hosts (planned for later, section 15); freezing a container; a shared writable workspace for parallel steps; automatic merging of branches;
dragging nodes to edit the graph; polling GitHub/GitLab; the Gmail API; free-form `needs`; expressions in YAML; agent-written global
memories; importing skills from Git; chat attachments; API keys for agents.

## 2. Technology

| Area | Choice | Why, and what was rejected |
|---|---|---|
| Runtime | Bun, one version pinned in every image | Requested. Built-in SQLite and test runner |
| HTTP API | Bun's own server + Zod; one own list of operations that server and clients share ([LAYERS.md](LAYERS.md)) | With one list, a web framework has nothing left to do |
| UI | React 19 + Vite, TanStack Router, Query (its core, in the client library), Tailwind + shadcn/ui | Private dashboard: no need for TanStack Start's server rendering |
| Pipeline editor | Drag and drop in our own columns and rows (`dnd-kit`, or plain pointer events as in the prototype); CodeMirror 6 for YAML | A free canvas such as React Flow allows drawings that aren't valid pipelines, and is poor on phones. Monaco is heavy and poor on phones |
| Database | `bun:sqlite`, WAL, `synchronous=FULL`, SQL files for migrations | One process writes `app.db`. No Drizzle: the services see only a small table interface (`packages/ports`), so it would add a layer nobody uses. The volume must be a local disk |
| Workflow engine | Own small state machine in SQLite | Temporal, Restate, Windmill and Kestra add a service and would still leave Docker and agent recovery to us |
| Agent protocol | Our `AgentDriver` interface: ACP where it is native, the CLI's own stream elsewhere | One weak adapter can be replaced without touching the engine |
| Docker | Engine API with Bun's `fetch` over the unix socket | Tested on Bun 1.3.5 with Engine 29. dockerode has stream problems reported on Bun |
| Schedules | `croner` only to compute the next time | Timers in memory are lost on restart |
| Telegram / Slack | Telegram Bot API long polling with plain fetch (no grammY) / Slack Socket Mode (tested before M4b) | Neither needs a public URL |
| Email | `imapflow` in, `nodemailer` out (*M0*) | Section 7 |
| Passkeys | `@simplewebauthn/server` | Only for the option of section 9 |
| Tests / lint | `bun test`, Playwright, Biome | |

## 3. Shape of the system

Compose services: **server**, **runner**, **egress proxy**, **tailscale** (private), **tailscale-hooks** (public) and **tailscale-web** (always there, but not signed in and closed until the owner switches it on, section 9), plus one container per
running step.

- **server**: web, API, triggers, scheduler, engine, interactions, notifier, chat, control tools. The only writer of `app.db`. **No Docker
  access.**
- **runner**: the only process with the Docker socket, and no network port. It takes a few typed requests over a private unix socket, builds
  every container itself from a fixed template, and keeps a journal so that no container runs twice (CONTRACTS 1). It also opens the terminal used to sign in to a CLI (CONTRACTS 1.2).
  The server talks to a running step through a socket folder that only that step and the server share (CONTRACTS 1.1). All of this sits behind one interface, `Backend`, so another platform can replace it later (section 16).
- **egress proxy**: the only way out for steps (CONTRACTS 7).

**Code layers** ([LAYERS.md](LAYERS.md), [layers.html](layers.html)). `core` (rules) and `api` (every operation) are shared by server, CLI and all UIs. On the client side `client` talks to the server and `screens` holds what each screen knows and does, without drawing; web, and later desktop and phone, only draw. On the server side `services` does the work and reaches SQLite, the runner, GitHub, chats and the CLIs only through interfaces (`ports`). Imports go down only, checked by a test. The interface of every module is in the code of `packages/`, listed in [interfaces/layers.ts](interfaces/layers.ts).

## 4. Pipelines

### 4.1 YAML

```yaml
version: 1
name: Review pull request
inputs:
  pr_url:  { type: string, required: true }
  repo:    { type: string, required: true }
  commit:  { type: string, default: main }
workspace: { connection: github-main, repo: "${{ inputs.repo }}", ref: "${{ inputs.commit }}" }
concurrency: { key: "${{ inputs.pr_url }}", on_conflict: cancel_previous }   # or queue, skip
title: "Review of ${{ inputs.pr_url }}"   # what its runs are called; optional
steps:
  - id: prepare
    type: script
    image: oven/bun:1
    run: bun install && bun test
  - id: checks
    parallel:
      - id: security
        type: agent
        agent: claude
        prompt: "Review the security of ${{ inputs.pr_url }}"
      - { id: quality, type: agent, agent: codex, prompt: Review code quality }
      - id: lint
        type: script
        image: oven/bun:1
        env: { PR_URL: "${{ inputs.pr_url }}" }
        run: bun run lint && echo "$PR_URL"
  - id: summary
    type: agent
    agent: opencode
    prompt: "Combine: ${{ steps.security.output }} ${{ steps.quality.output }}"
    interaction: { permissions: ask, timeout: 24h, on_timeout: fail, notify: [telegram, browser] }
```

- An item of `steps` is a step or a `parallel` group; the next item waits for the whole group. It compiles to a DAG, and the engine only
  knows the DAG.
- **Pipelines read `inputs`, never the trigger.** Each trigger maps its event to inputs (`pr_url: event.pull_request.html_url`), so the
  same pipeline also works from the UI, chat or a schedule.
- **`${{ }}` is forbidden inside `run`**, whatever its source. Values reach scripts through `env`. One value may have at most 100 KB and all together 1 MB, since Linux can't start a program with more; a step that would get more fails before it starts, naming the variable. Larger data goes through files.
- `${{ }}` only looks up values. Unknown names are errors when saving, and so is any `steps.<id>` in a `when` or `${{ }}` that isn't certain to be over by then: a step can't refer to a member of its own group, and a group's `when` can't refer to its members.
- Step fields: `id`, `type`; for agents `knowledge` (section 5.10), `agent` or `use`, `model`, `effort`, `prompt`, `output_schema`, `max_tool_calls`, `interactive`, `interaction`; for scripts `image`, `run`; for approvals `message`, `show`, `on_reject`, `on_expire`, `interaction`; for all `when` (section 4.5); for agents and scripts `timeout`, `retry`, `replay_safe` (scripts only), `env`, `secrets`, `tools` and `workspace: none` (section 5.6), `continue_on_error`, `resources`, `publish`, `network`.
  A step may keep temporary files in `/dev/shm`: up to half of its memory limit, and it counts as its memory. A program that writes and saves a lot, such as tests with databases, is much faster there.
- A script or a parallel group of scripts may set `fix: { agent: codex, rounds: 2 }`. Use `agent` or `use`, with an optional model, effort, timeout, tool-call limit and extra prompt.
  One to three rounds, two by default. A check with secrets, network or publish needs `replay_safe: true` to allow repair rounds. An unclear check still waits for the owner. Later lookups see the last check that ran.
  For a repair of one parallel member, a sibling’s published files pass into the repair. A repair of the whole group starts from the group’s input and reruns its publisher.
  Generated names must be free, and the generated steps count toward the 100-step limit for pipelines with fixes.
- `title` says what a run is called in every list. It may use `inputs` and the output of any step, never a secret, and counts as soon as every value in it is there. Until then, or if a step it needs failed or was skipped, the run is called after its input `title` or its first text input that isn't just a commit id, or else after the pipeline.
- A script that failed shows the last line it wrote, in quotes so that it can't pass for a reason of Runvo. Nothing is ever decided by that line.
- `concurrency` with `cancel_previous`: the new run stays `queued` until every execution of the old one is quiet, so two never overlap.
- `retry: n` says that running the step again after any failure is fine. `replay_safe: true`, for scripts only, says the same for a step that became `lost`. A lost agent step always asks the owner. Without them, a step that may have done something is never run again by itself.
- `interaction.permissions` is `allow` (default: the agent isn't asked about commands and edits, the container is the wall) or `ask`. The form shows which one applies.
- `timeout` counts running time only, 2 hours if it isn't set. Nothing runs without a limit (CONTRACTS 3). `interaction.timeout` limits waiting for a person, a sign-in or quota. `on_timeout` is `fail` (default) or `continue`, which
  applies to questions and permissions only: the agent is told that no answer came, and an open permission is denied. `timeout` stands still only while the agent does nothing but wait (CONTRACTS 3).
- Output: scripts write `$RUNVO_OUTPUT`, as text (UTF-8). `${{ steps.x.output }}` gives that text; `${{ steps.x.output.field }}` and `when` read it as a JSON object, and if it isn't one, it has no fields. Agents return their final message, or JSON checked against `output_schema` with one retry
  prompt. Maximum 1 MB; larger results are artifacts, written to `$RUNVO_ARTIFACTS`.
- Each save creates an immutable version. A run keeps its version. The version also holds the digest of every script image as it was approved, and only that digest is started, so a moved tag changes nothing; a newer image makes a new version.
- The editor (section 11.3) writes YAML. While the YAML has an error, the drawing is locked. It warns before a change that would lose comments.

### 4.2 States

Run: `queued → running ⇄ waiting → succeeded | failed | stopped | interrupted` (`interrupted` only after a restore)

Attempt: `pending → starting → running ⇄ waiting_input → succeeded | failed | stopped | replaced | lost`, or `skipped` (section 4.5). An attempt that has ended stays ended: Resume and Restart both make a new one. The reasons for waiting, and what
ends each, are in CONTRACTS 3. An attempt can use several container **executions**, one after another, never two at once. Desired state (run or stop) and
observed state are stored apart. Downstream inputs point to a specific attempt.

| Action | Script step | Agent step |
|---|---|---|
| Stop | SIGTERM, grace period, SIGKILL | Cancel the turn, then the same |
| Resume | Runs again from its beginning on its own files as it left them; the UI says so | New container, same files, saved session, a **new turn** |
| Restart step | New attempt on a clean copy of its input files; later steps are reset | Same, with a new conversation |
| Resume run | Continues at the first step or group that blocks the run. What succeeded, was skipped or was tolerated stays as it is and isn't run again. Takes the `concurrency` key again; if another run holds it, the owner is told and it queues. It never cancels the newer run. This also holds for Resume and Restart of a step in a finished run | Same |
| Restart run | New run, same input and version, fresh workspace | Same |

If the process had already ended when the runner looked right before stopping it, its real result wins (CONTRACTS 3). A stop cancels pending retries, and after it none is made, also when the step had already failed by itself. Restarting a step first stops
every running step after it. **Stop everything** is one button and one chat command. If a parallel step fails, the others finish and the next item
does not start; `fail_fast: true` stops them. With `continue_on_error: true` on that step, the next item does start and can see the failure (CONTRACTS 4).

A failed check with `fix` runs a repair agent and repeats the checks as ordinary steps. A passed check, a Stop or an unclear result does not start a repair. The repair can say it made no fix, and the last checks still count. If a check that must pass still fails, an ordinary result step fails and offers Continue anyway.

On a quiet trusted run with files still available for Restart, the owner can choose an agent and add one fix round to a failed script check in the app, even without YAML `fix`. The run keeps that round and repeats the checks and later work under the Restart queue rules, up to five rounds per check including any from YAML. The confirmation lists work that may run again and warns about secrets, network or publishing.

### 4.3 Durable engine

1. Every transition is one transaction with a compare-and-set, and adds an `events` row and any follow-up `jobs`.
2. Jobs have lease tokens, which protect the database. Docker operations are protected separately by the runner's journal, a single `start`
   per container and a permanent Stop fence (CONTRACTS 1), so a late request from a dead process can't run anything.
3. Exited containers are kept until their result is saved. Result, output, published files and the next step's job are one transaction.
4. A new execution starts only when the runner has **proven** the previous one quiet. Until then its workspace, session and slot stay
   reserved.
5. Reconciliation runs at boot, periodically, and after losing the runner or Docker. "Docker unavailable" changes nothing.
6. `lost` retries by itself only for scripts with `replay_safe: true`. Otherwise it asks the owner, since the step may already have published something.

The crash table in [TESTS.md](TESTS.md) is the test list. Limits: global, per project, per agent account.

### 4.4 Workspaces

Every attempt works in its own private copy; success publishes that copy as the next version of the files, synced to disk first, in the same
transaction as the result. Code is checked out by a separate container that leaves no credentials behind. Parallel steps can write freely without affecting each other, and at most one can pass its files on (`publish: true`). Details and the
meaning of Resume and Restart are in CONTRACTS 4. Retention rules and a low-disk guard limit the cost.

### 4.5 Approvals, conditions and "continue anyway"

```yaml
steps:
  - { id: review, type: agent, use: security-reviewer@2 }      # output_schema with a field "verdict"
  - id: ok
    type: approval
    when: { steps.review.output.verdict: FAIL }
    message: "Problems found. Fix them?"
    show: [steps.review.output]
    on_reject: continue                                        # default: fail
    interaction: { timeout: 24h, notify: [telegram] }
  - id: fix
    type: agent
    agent: claude
    when: { steps.ok.output.answer: approved }
    prompt: "Fix these problems: ${{ steps.review.output }}"
```

**Approval step.** Pauses the run until the owner approves or rejects, with an optional comment. It uses no container and no slot. `show` lists the results to display.

- It is an approval, not a question: answered in the app, or with a button in Telegram or Slack; never by an email link, and never by the main agent. If message and results don't fit in one chat message, the button only opens the app.
- It always also shows: who or what started the run, the commit, a summary of the files changed since the start, the next step, and when it expires.
- Output: `answer` (`approved` or `rejected`), `comment`, `by`, `at`. By default a rejection, or no answer in time, ends the step as `failed: rejected` or `failed: expired`, and **nothing can pass it**: `retry` and `continue_on_error` aren't allowed on an approval, and "continue anyway" isn't offered. With `on_reject: continue` a tapped rejection ends the step
  `succeeded` with `answer: rejected`. With `on_expire: continue` an unanswered approval ends the step as `succeeded` with `answer: expired` and `at`. Work that requires permission must check for `answer: approved`.
- While an approval waits, the run keeps its `concurrency` key. With `cancel_previous` a newer run stops it, so nobody approves an old deployment by mistake; with `queue` newer runs wait behind it.
- The answer belongs to exactly what was shown. If an earlier step is restarted, the approval is asked again.

**Conditions.** `when` compares fields of earlier results, `inputs` or `steps.<id>.status` with fixed values: one value, a list (any of them), or `{ not: value }`. All lines must match. There is nothing else: no functions, no "or" between
lines, no code. It works on steps and on `parallel` groups, and the form offers it as three boxes.

- If it doesn't match, the step is `skipped`: it counts as done, its output is empty, and the files pass through unchanged. Whatever a prompt or `env` reads from it, or from a failed step that was tolerated, is an empty text. `when: { steps.fix.status: skipped }` can be asked too.
- If the step it asks about was itself skipped, or failed and was tolerated, its output fields **don't match anything, also not with `not`**. So in the example a passing review skips `ok` and then `fix`, and the run succeeds. Only `status` can be asked about such a step.
- If a step **succeeded** but lacks the field, the step with the condition **fails** with that reason, instead of being silently skipped. For agents, `when` may only use fields that their `output_schema` requires; this is checked when saving.
- An agent's verdict can be influenced by the text it read. So a condition is for convenience; where it matters, use an approval.

**Continue anyway.** On a step that ended `failed` or `lost`, the owner can choose, besides Resume and Restart, to go on without it. It then counts like a failure with `continue_on_error`: the next steps see its status, its output is empty and
its files aren't passed on. For `lost`, the button says that the step may have done something. The step keeps its real status, with the decision next to it. A rejected approval can't be passed this way. In a group the owner decides for each failed or lost member; the run goes on once every member succeeded, was skipped or tolerated, or has this decision. If a member is stopped, the decision is kept, and the page names that step, which still needs Resume or Restart.

### 4.6 Saved inputs and "pause everything"

**Saved inputs.** A pipeline can have named sets of input values, such as "website" and "api", to start it with one tap or with `/run review website`.

- They belong to the pipeline and are kept outside its YAML, so changing one makes no new version. They are in the backup. A schedule can use one too; a trigger can use one for the inputs its event doesn't fill; what the event gives always wins.
- They are only a shortcut for typing: the values are checked like any others at each start, and trust and commit are worked out as usual. If a new pipeline version needs an input that a set lacks, the set is marked "incomplete" and can't start until it is filled in. Schedules and triggers that use it then tell the owner.
- They can't hold secrets. With "chat can start it" (section 6), the owner can allow chosen sets instead of writing rules per input; changing an allowed set is app only.

**Pause everything.** One switch for the whole app, and one per project, with an optional end time and a note. It is a holiday switch; for an emergency there is **Stop everything**, which always pauses as well: in one step it switches the pause on, marks every run as stopping and ends every turn of the main agent. A step whose start was already on its way can still begin and is then stopped at once, so the page shows "stopping" until every step is confirmed as ended. Unpausing is a separate tap.

| While paused | |
|---|---|
| Schedules and triggers | Start nothing |
| Incoming events | Still received, checked and saved, so nothing is lost at GitHub, GitLab or Gmail. They go to the held list of section 7 as soon as they match a trigger: no commit is looked up, no source is checked and no approval is asked until the owner starts one |
| Runs already going or queued | Go on, with their questions and approvals |
| The owner's own starts, also by `/run` or an approval button | Work, with a note that the app is paused |
| Starts by the main agent without a button, the learner, automatic explanations | Don't happen |

- **Ending a pause starts none of the held events by itself**, whether by hand or at its end time: a week of events at once would use up quota. The owner gets one message with a link to the held events, grouped by PR or issue, and starts all, some or none. Schedules go on with their next planned time and don't catch up, also not with `run_once`, which is for times the app was off. The message lists the ones that were skipped, each with "Run now".
- Switched in the app or with `/pause` and `/unpause`, which need no AI. The main agent can propose both, with a button. Every page shows a banner while it's on.

## 5. Agent steps

| Agent | Driver | State |
|---|---|---|
| Claude | Official `claude` binary with stream-json; `claude-agent-acp` only if terms allow | Steps: M0 nearly complete |
| Codex | `codex app-server` | Steps: M0 nearly complete |
| agy | `agy acp` | Steps: core tests pass; load, quota and hosts still open |
| OpenCode | `opencode acp` | Starts in the container; not signed in yet |
| pi | `pi --mode rpc` | Starts in the container; not signed in yet. `pi-acp` does not pass MCP servers to pi, so `ask_human` would fail |

Each agent image pins the CLI, driver and protocol version. All five are in v1, but each ships only after it passes the M0 matrix
([TESTS.md](TESTS.md)). Results so far: [RESULTS.md](RESULTS.md).

### 5.1 Shim, for agent steps only

A Bun program inside the agent images (custom images extend ours). It owns the live conversation, numbers every event, replays from the last one
the server confirmed, hands over answers once, and offers our MCP tools: `ask_human` and, by the step's setting, the knowledge tools of section 5.10. It runs as a different user from the
agent, with a control socket the agent can't open (CONTRACTS 6, tested).

**Script steps have no shim** and can use any image. Docker keeps their output and exit code until saved.

### 5.2 When the AI needs someone

A permission request and `ask_human` both become an `interaction`: `open → recorded → handed → applied`, or
`expired | cancelled | settled` (CONTRACTS 3). A question written as plain text at the end of a turn can't be detected reliably;
`interactive: true` keeps the step open until the owner finishes it.

1. Save the interaction, recalculate the step's state (CONTRACTS 3), queue notifications: one transaction.
2. Send to the chosen channels. The first valid answer wins; other copies are updated.
3. Deliver by the rules of CONTRACTS 3. An answer is sent again by itself only when the agent certainly never received it, or when the CLI reported that the turn failed before the agent did anything with it (no tool call); otherwise the owner decides. A
   permission is only ever decided in the live container that asked for it, and never replayed.

### 5.3 Long waits

**A question never keeps a tool call open.** `ask_human` returns at once and the agent ends its turn; the answer is its next message. For the first 10 minutes the container stays, so
a quick answer continues at once. After that the step is checkpointed: session saved, container stopped, slot released. The answer queues it for a slot again. Waiting for a sign-in or for
quota works the same way and wakes by itself. A **permission** is different: the CLI holds the request, so its container stays open until the owner decides, using some memory and no quota.
`interaction.timeout` is the only limit on any wait. If the session can't be saved, the step still continues, in a new conversation that is given the history.

### 5.4 Accounts

- **Agents run only through their CLIs on the owner's subscriptions**, several at once, as T3 Code does. No API keys. pi and OpenCode use the
  providers in their own configuration.
- Sign-in runs the real CLI in a terminal in the UI, with methods that work from a phone, or with a command on the machine for a CLI where that fails ([TESTS.md](TESTS.md)). The app never reads tokens.
- Default 4 steps at once per account (setting). They share one login where that is proven safe, as expected for Claude; otherwise each parallel
  slot has its own login, as for Codex. Both run in parallel (CONTRACTS 5).
- **Work limit:** `max_tool_calls` per attempt, 500 unless set, so that an agent going in circles can't use up a subscription. At the limit the agent is paused once its running tool calls have ended (one that never stops starting new ones is cut off, CONTRACTS 3), and the owner is asked, in any channel except by an email link: go on with the same amount again, or stop. The
  run page shows tool calls, turns and, where the CLI reports them, tokens, per step and per run.
- When a login expires: only steps on that login are checkpointed, and one message links to signing in again for exactly that login. They
  continue afterwards. The app warns some days before an expiry it can see.
- When a subscription window is used up, the step checkpoints and waits by default, and a model list or inline levels can opt in to up to three fresh attempts on clean input files with new conversations when another eligible login is available and the reset is unknown or more than 30 minutes away. The owner can also choose another available model while waiting, and must confirm any automatic switch that could repeat outside work, with choices limited to the logins named in a trusted-run approval.
- Provider terms, with check dates and an off switch each: CONTRACTS 10.

- **Models and effort levels always come from the CLI**, for the login in use; the app contains no list of its own (owner's decision, draft 60). *Tested in M0:* all five CLIs give one in under two seconds. The driver asks after each sign-in, once a day, after an update of the CLI, and with "Ask again" in the editor; the answer is stored with its time and used while the CLI can't be asked.
  - The editor shows names and descriptions as the CLI gives them, and for each model only the effort levels it names. A model without any shows no effort setting.
  - Without a choice, the app passes no model at all, so the CLI's own default applies, also when that changes. The run page shows which model really worked, as the CLI reports it.
  - If a chosen model is no longer offered, the step shows it, saving needs another choice, and a run that comes to that step waits for the owner.
  - The app chooses a model by itself only from a list that the owner made. A step can name a saved list or supply its own ranked levels and can exclude the CLI that ran an earlier step.
    At the start of an attempt, Runvo gives a usage answer older than ten minutes up to 30 seconds to refresh. It leaves out choices with no usable login, unavailable settings or usage at or above the installation's limit, which defaults to 90%.
    In the best available level, the most quota left wins, then unknown usage, with ties settled by list order. With no choice left, the step waits for the earliest reset or the owner’s Try again.
    The attempt saves the pick and its reasons. Resume, answers and Try again in an existing conversation keep the pick. Restart and new attempts pick again.
    A pipeline version keeps its copy of a named list. Save the pipeline again to use a newer list. A “run as trusted” approval names every login that could be picked.
- The Agents page shows usage windows and their reset times when the signed-in CLI reports them. Runvo asks after sign-in, when the page opens with an answer older than ten minutes, when the owner taps “Ask again”, and when a step reaches a subscription limit. A failed check keeps the previous answer and its time, and a window past its reset has unknown usage until the CLI answers again.
- **The same for everything from outside:** agents (only those signed in can be picked), saved agents, tools and their logins, secrets by name, repositories, branches and labels, chat channels. The editor offers what the app or the provider really has at that moment, never a built-in list.

### 5.5 Volumes for agents

| Volume | Holds | Shared by |
|---|---|---|
| `agent-home-<cli>`, one per CLI | Login, sessions | All containers of that CLI, by subpath |
| `agent-shared` | Skills, global memories, project memories | Every agent, read-only |

- Within a CLI's volume, steps share **only the login**. Settings are read-only, each step has its own sessions, and the main agent has its own
  folder and login. Otherwise one compromised step could reprogram the others and the main agent (CONTRACTS 5, partly tested).
- **Skills** are added by the owner in the UI by upload or from a folder. The main agent can propose one; the owner approves the full text.
- **Memories**: one Markdown file each, with an index included in every CLI's instructions. A step sees global ones and its project's.
- An agent suggests a memory with `remember`; it becomes a project memory **after the owner approves it** in the Inbox, singly or in bulk. The owner can
  turn on automatic saving per project, with a warning that files and web pages an agent reads can influence it. Only the owner makes a
  memory global. Every memory shows its source run and can be edited or undone.
- Script steps mount neither volume. The backup includes skills and memories, never logins.

### 5.6 Tools inside steps

Agent and script steps can use other command-line tools. `gh` and `glab` come with the app; the owner can add more.

```yaml
- id: triage
  type: agent
  agent: claude
  tools: [gh]                                    # the project's default login for gh
  prompt: "Read issue ${{ inputs.issue_url }}, label it and answer it"
- id: report
  type: script
  image: alpine:3
  tools: [{ use: glab, login: gitlab-work }]     # a login chosen by name
  workspace: none                                # no files from earlier steps next to the login
  env: { REPO: "${{ inputs.repo }}", TEXT: "${{ steps.write.output }}" }
  run: glab issue create -R "$REPO" --title "Weekly report" --description "$TEXT"
```

- **A step gets only the tools it names.** A tool is mounted read-only from its own image, pinned by digest, so it works beside any script image
  and is updated separately (CONTRACTS 5.1, *mount tested*).
- **Sign-in happens in a terminal in the browser**, the same one as for the agent CLIs (CONTRACTS 1.2), also from a phone. `gh` and `glab`
  show a code to enter on the provider's page; a second button pastes a token instead. The app never reads the token. A tool can have several named logins.
- **A tool definition** has: image, commands, login command, "who am I" command, where the login lies (a folder in the home, or a variable that names it), whether the login changes by itself, and the hosts for signing in and for use (per login, for GitLab or GitHub on a company's own server). To add one, the owner fills
  this in, in the app only. Tools that only need a key use `secrets` instead of a login.
- **A step can do everything its login can do.** The app can't narrow a login: "read only" would be a promise it can't keep. So the owner chooses which
  projects may use a login, and can limit it at the source: a separate bot account, or a narrow token pasted in the same terminal. The login's page says this.
- GitHub's Projects boards need an extra permission (`project`), offered as a tick box when signing in to `gh`. Boards of a personal account can't be reached with
  a GitHub App or a fine-grained token.
- To check a write first, let an agent step without the tool prepare the text, and a script step with the tool send it. Pass the text through `output` and give the script `workspace: none`: files left by an agent or a dependency, such as Git hooks, could otherwise use the login. The editor warns about a tool login in a step that inherits files from a step without it.
  `interaction.permissions: ask` also asks before an agent's command, but isn't a wall.
- Only trusted runs get tool logins. "Run as trusted" lists them in its approval. The main agent can use `gh` and `glab` too (section 6).
- **No loops, and no agent posing as the owner.** With the owner's own account, what an agent writes looks like the owner wrote it, and the time of an event proves nothing: GitLab lets a project owner set it. So some accounts are **shared with agents**: every account that a tool login or secret writes as (CONTRACTS 5.1). A text is *unconfirmed* if its author or last editor is such an account
  and the owner hasn't confirmed exactly this version. The first rule that fits decides:
  1. The event's **own** text ends with our footer → ignored.
  2. A label event whose sender is such an account → waits, whatever was confirmed before, since a label has no text of its own. A comment, review, issue or label event, where its own text **or** the title or text of the issue or PR/MR it belongs to is unconfirmed → waits in the Inbox. It shows every such text and asks "I wrote this, or have read it. Start it?"
  3. A PR/MR opened or updated, whose title or text is mapped to an input and unconfirmed → the same.
  4. A push, or a PR/MR opened or updated whose title and text aren't mapped → all rules of section 7 apply as always (who started it, the code, the text), with one exception: a title and text that are unconfirmed, but by accounts shared with agents only, don't count against it. Nobody gets them: not to the run, and in a normal conversation our control tools show the main agent "unconfirmed text" instead. As a brake on loops, at most 6 such runs per branch and hour start by themselves (3 until 2026-12-29: too few for a pull request that is checked and fixed in turns); further ones wait.
  - The tap is about text of shared accounts only; it never makes a stranger's text trusted (section 7). Starting a run in the app or with `/run` needs no such tap.
  - Signing in to `gh` or `glab` with the owner's own account, also for the main agent, therefore means a tap for each of the owner's comments that would start a run. The sign-in page says so before.
  - With a separate bot account for the tools, the owner's comments start runs at once, and the bot's are ignored. The app recommends it on the login's page.
- **Footer**, only if the owner approves it, per project, after seeing a preview: `Written by Runvo · Review pull request · step security · run 7f3a`. The text can be edited. Two separate choices: comments and
  reviews; descriptions of new issues and PRs/MRs. Never in commits, tags or release notes. When a project first gets a tool login, the app asks (M2c). Without approval nothing is added, and such text waits for the tap.
- The GitHub App and GitLab hooks of section 7 stay as they are: they bring events in, and checkouts use them. Tools are for what steps do.

### 5.7 Saved agents

An agent can be defined once and used in many pipelines: `use: security-reviewer@2` instead of `agent:`.

- It holds: CLI, model and effort, instructions, tools, `output_schema` and limits. Each save makes a new version that never changes.
- A step can add its own `prompt` and change only `timeout`, a lower `max_tool_calls` and `interaction`. Everything else needs a new version.
- **A pipeline names an exact version; there is no "latest".** Saving a pipeline stores the complete definition inside the pipeline's version, so old runs can be repeated, and approvals (section 6) see the real content. When there is a newer
  version, the agent's page lists the pipelines that use older ones, shows the difference, and updates those the owner picks.
- The app comes with a few to start from: code reviewer, security reviewer, summary writer. Creating or changing one is done in the app only; the main agent can propose it. They are in the backup, and one that is in use can be archived but not deleted.

### 5.8 "Explain this failure"

A button on a failed step, in the app and on run cards in chat. If the app already knows the reason (rejected, timeout, expired login, quota, full disk), it says so without using an AI.

- Otherwise it starts a small run of its own with one agent step, using the saved agent `failure-explainer`, whose CLI and model the owner can change. It gets the masked log, the step's definition with the names but not the values of secrets, and a **clean checkout of the run's commit** (if it can't be fetched any more, the explanation says so and uses only the log and the step). It does not get the files the step left behind, since a
  script may have written a secret there; the owner can add single files after seeing them. It is a *helper agent*, a container kind of its own (CONTRACTS 1): none of our tools (`ask_human`, `remember`, `search_knowledge`), no `gh` or `glab`, no skills or memories, no secrets, only its provider. It may use its CLI's own tools to read and search; its container holds nothing but its input, read-only, and an empty scratch folder. The provider's own web search is off, so only a CLI where that is possible can be used (Claude or Codex, not agy).
- Result: the cause, the lines of the log that show it, how sure it is, and at most one suggested change.
- **It changes nothing by itself.** A change to the pipeline is shown as a YAML diff to copy (M2c), and from M4a as a proposal with a button (section 6). A change to the code is shown as a diff, to download at first (M2c).
- **From the suggestion to a PR/MR (M4a):** the button "Ask the main agent to open a PR with this" puts the diff and the request into a normal conversation, where the owner can change the text and sends it. The main agent does it with `git` and `gh` or `glab`, by the rules of section 6. The app itself never pushes, opens or merges anything.
- No loops: one open suggestion per failed step, at most 3 per step and run, and none for its own runs. A PR made from it starts runs only by the rules of section 5.6.
- Off for untrusted runs, since those must not be near a login. A "run as trusted" run is explained only after a new approval that names the login, never automatically, and never gets this button: a stranger's code would become trusted by being pushed. A setting per pipeline can explain every failure automatically; it is off by default, because it uses quota.

### 5.9 Shared knowledge: the whole app learns

The memories of section 5.5 are the start of one knowledge base that every agent, the main agent and the owner share. What one run learns helps the next, whichever CLI runs it.

| Layer | What | Where it comes from | Trust |
|---|---|---|---|
| **History** | How long steps take, which fail or fail now and then, which agent and model worked, and links between run, commit, PR, issue, question and answer | Calculated by the app from its own records, no AI | Exact |
| **Lessons** | "The tests need Redis", "Use pnpm here", "The owner prefers small PRs" | An agent's `remember`; a **learner** that reads finished runs; the owner | After approval |

- **Learner** (an example to switch on, not on by itself): a saved agent that runs once a day for each project with something new, on a schedule the owner can change or switch off. It reads failures that were later fixed, corrections and answers by the owner, rejected approvals and accepted explanations. **One run sees one project only**; the server sets project and source runs, not the agent. It only
  suggests new lessons and points out doubles or contradictions. It never changes, joins or retires a lesson. It is a helper agent like the explainer (section 5.8), without files. Its suggestions go to the Inbox as one bundle, also when automatic saving is on.
- **A lesson** has a text of a few lines, a kind (how-to, decision, pitfall, preference), a scope (project or global), the runs it comes from, when it was last confirmed, and optionally the files it is about.
- **How agents use it:** each step gets a short list of the most fitting approved lessons with its instructions, within a size limit, and can look for more with our tool `search_knowledge`, which also answers questions about history ("has this test failed before?"). It uses SQLite's text search. No separate vector or graph database, unless
  text search proves too weak.
- **It stays correct:** only the owner confirms a lesson, by approving, editing or tapping "still true"; a run that succeeded proves nothing. After 90 days without that, a lesson that is still being used is listed as "still true?" in the next bundle. If two contradict each other, the owner decides. Every lesson can be edited, undone and traced to its runs, and the run page shows which lessons a step was given.
- **It can't be poisoned quietly.** Untrusted and "run as trusted" runs never contribute, and neither does anything made from them, such as an accepted explanation of their failure: every record keeps the runs it comes from. Lessons need approval, unless the owner turned on automatic saving for the project (section 5.5); those are marked "unconfirmed", are found only by searching, are never in the mounted files, and never become global by themselves. Lessons are given to agents as notes, not as instructions, and grant no rights.
- Project knowledge stays in its project. The owner can make a lesson global. In the company version it follows the project's roles (section 15).

### 5.10 Building blocks for learning

Owner's decision, draft 57. **The app has no special learning step and no built-in learning pipeline.** Steps and pipelines are what the owner creates and changes in the visual editor. The app gives the building blocks: tools for agents, a database, and pages for people. How a finding or idea moves is decided by the checked model [model/knowledge.model.ts](model/knowledge.model.ts).

**1. Tools (MCP).** Every agent step has a setting **Knowledge** in its form: *off*, *read* (default) or *read and suggest*. In YAML: `knowledge: suggest`. A step with the prompt "Look at what the steps before you found and save what is worth keeping" and *read and suggest* is then a learning step.

Existing pipeline versions keep their saved setting. A missing setting reads, and explicit `suggest` still enables `remember` on trusted runs only. A saved agent can set the default for steps that use it. Steps can override that setting. Existing memory files and lessons suggested with the original three `remember` fields are still given automatically once approved. Already-launched shims using the original tool can still queue a suggestion while the server is away. Launches with knowledge mode check all suggestions on the server before acknowledging them, including three-field calls from older pipelines. Entries suggested with knowledge metadata are matched by text search.

| Tool | With | Does |
|---|---|---|
| `search_knowledge`, `read_knowledge` | read | Finds and opens entries in use, with sources, links and history. Can also list what was rejected, with the reason |
| `ask_history` | read | The app's own numbers: how long, how often failed, which agent |
| `remember` | suggest | Suggests an entry: lesson, finding, decision, how-to, pitfall or idea, with topic and sources. A finding from the internet needs a link |
| `suggest_change` | suggest | Edit or retire an entry. For a replacement, specify the entry to retire and the approved entry to keep |
| `link_knowledge` | suggest | "supports", "contradicts", "part of" |
| `knowledge_feedback` | read | After using an entry: *helped*, *not needed* or *wrong*, with a sentence |

The tools can only suggest and give feedback. The server fills in project, run and step itself. The main agent has the same tools (in a closed conversation only read). Later (M6) the same tools can be offered to the owner's agents outside the app, such as Claude Code on the computer, over the private address with a key for each project.

**2. Database.** Part of `app.db`, tables in [model/knowledge.sql](model/knowledge.sql), *tested*: 50,000 entries are searched in about 6 ms with SQLite's own text search. Texts never change, an edit adds a version. For every entry it keeps where it comes from (links, runs, commits, issues, people), what was decided and why, which steps were given it, and what came of an idea.

**3. Pages for people** (mockup: [knowledge-app.html](knowledge-app.html)).

- **Knowledge:** topics, search and filters. An entry shows its text, sources, connected entries, where it was used, and its history. The owner can write, edit, connect, move and remove everything by hand.
- **Inbox:** suggestions with their sources, and for changes the difference. Approve, edit and approve, or reject with a reason; also several at once.
- **Ideas:** a board from "suggested" to "did it help?". An approved idea has **Start a pipeline with this**: the owner picks which one. The app connects the run and its pull request with the idea, and compares its own numbers from before and after.

**4. Examples to copy.** "New pipeline" offers examples such as *Research, plan, review, learn* and *Look for improvements every week*. They are ordinary pipelines: choosing one makes a copy in the editor, where everything can be changed. None is there or runs by itself. For Runvo's own repository it works the same way.

**5. What makes it work**, learned from other projects ([RESEARCH-KNOWLEDGE.md](RESEARCH-KNOWLEDGE.md)):

- **Few and fitting.** A step is given at most 3 entries by itself (setting), each short; everything else it finds by searching. In a test with 87 tasks, a few focused texts written by people helped a lot, and big bundles less. Every entry says **when it applies**; that sentence decides whether it is given, and the owner sees and edits it.
- **Is it worth keeping?** `remember` asks: would this go wrong again without the entry, and can't it be read from the code? If a test, a lint rule or a line in the repository's own `AGENTS.md` would prevent it better, the suggestion says so and becomes an idea.
- **Entries about code name the file and the commit.** Part 1 saves both. The warning "the code has changed since, check first" is deferred. Step checkouts fetch one commit, so the cited commit may be unavailable for comparison.
- **One entry at a time.** Nothing ever rewrites the whole collection, not even a cleaning-up pipeline. In a published experiment, one such rewrite shrank 18,000 tokens to 122 and the results fell below those without any knowledge.
- **Counting isn't approving.** The page shows how often an entry helped, wasn't needed or was wrong. Two times "wrong" puts it into the Inbox. No count ever approves anything.
- **Cleaning up:** entries not used for 90 days are listed, for removing several at once.
- **Export** of a project's knowledge as Markdown files, one way, for reading elsewhere or for the repository.

Rules, whatever pipeline the owner builds:

- **Nothing suggested from the internet is used before the owner approved it**, also when automatic saving is on.
- What was rejected stays, with its reason. A suggestion with the same link is recognised and shown with it; the same idea in other words only an agent can recognise.
- Findings from the internet are put aside after 90 days until the owner taps "still true". Lessons from own runs stay in use meanwhile.
- When 20 suggestions of a project are unanswered (setting), `remember` says "the owner hasn't looked at the earlier ones yet" and saves nothing.
- **The running app never changes itself.** Improvements to it are pull requests, and arrive with an update that the owner starts. The owner can start it by hand, or approve it in Runvo: then a small program outside the containers does the update (`./deployer`). Nothing inside the app gets Docker access for that.

### 5.11 Measuring and trying pipelines

Owner's decision, 2026-12-31, after reading Warp's [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec). A change of a pipeline, prompt or model is judged by what it does to real work, not by how it reads.

1. **Numbers for each pipeline version**, calculated by the app without AI: how often the first try was enough, repair rounds, time working and time waiting for the owner, tokens where the CLI reports them ("not reported" otherwise, never 0), and how often the owner rejected or corrected something. Two versions are shown side by side, always with the number of runs. With fewer than 10 runs on one side the page says "too few to compare".
2. **Try a change on old tasks.** The owner keeps finished runs as tasks, each pinned to its commit, with its inputs and what a good result must do. A try runs these tasks with the version in use and with the changed one, and shows quality, time and tokens side by side.
   - Only the owner starts a try, after seeing how many runs it needs. It works on one run at a time and can be stopped and resumed.
   - A try publishes nothing: steps that need a secret, a tool login or a connection, or that publish, are left out and named. It gets only the files of the task's commit, not what came later. The page says when a step with open internet could still look that up.
   - Checks decide first. Only then an agent may compare the two results, without being told which version made which.
   - Tries never count in the numbers above, never teach the learner and never start other pipelines.
3. **Pipelines from the repository.** A project can name a folder with pipeline files. A change on the default branch of a trusted repository arrives in the Inbox as a proposed version, with the difference; it is used only after the owner approved it. Branches, pull requests and forks change nothing. If the pipeline was also changed in the editor, both differences are shown and the owner chooses.
4. **Rules get shorter too.** The learner also proposes to join, shorten or retire rules and notes that overlap, are outdated or caught nothing, one at a time (section 5.10). It never only adds.

Not planned: agents that choose the next step freely (fixed steps can be checked, stopped and resumed), an AI score on every run (it costs quota, and validation already checks each requirement), and Warp's file format as ours. An import or export can follow if the format is widely used.

## 6. Main agent

- **Chosen by the owner in onboarding** (section 11.2) and changeable later. A CLI qualifies if it passed M0, its settings can be locked, and it can load
  sessions. Candidates are Claude, Codex and agy; each still has open rows in M0's results.
- **It has tools** (owner's decision): commands, files, web search and web pages, besides our control tools. It works in its own container with its
  own private folder. It never gets a pipeline's workspace, Docker, the app's files or any login that steps use.
- **It can use `gh` and `glab`** with the owner's account (owner's decision). It signs in to each **once more, for itself**, so it and the steps never wait for or break each other's login. Each can be turned off under "Main agent". A login that renews itself serves one conversation at a time; a second one starts without it and says so.
  The footer has one setting for the main agent: `Written by Runvo · main agent`. These writes don't pass our server, so the table below doesn't cover them. Its instructions say to write, push, merge or delete only when the owner asked for it in the chat, but that isn't a wall. The wall is what the login may do, so sign-in shows its permissions. Every command is in the activity view.
- **Two kinds of conversation, fixed when they start.** *Normal*: with internet, `gh` and `glab`. In it our control tools don't return the text of events by strangers, nor any text of untrusted or "run as trusted" runs: they give only state, steps and links. *Closed*: opened with "Look at this without internet", which the app offers there, also as a button in Telegram and Slack.
  It can read that text, look at runs and explain. **It can only read and answer:** its control tools propose, start, change and remember nothing, so a stranger's text can't come back as a proposal the owner approves. What should happen next, the owner does in the app or asks for in a normal conversation. It has its private files and its provider; no internet, no `gh`, no `glab`, and no web search. They have a login of their own, signed in when first used, so nothing passes through a shared login folder. agy can't switch its search off, so with agy as main agent the owner names Claude or Codex for these conversations, or they aren't offered. Closed never becomes normal, and nothing from it is given to a normal one. The normal conversation goes on beside it.
- What remains: a web page, a stranger's issue it opens itself with `gh`, or the result of a trusted run that has read one can contain hidden instructions. It could then be tricked into sending out what it has read or its own logins, or into pushing code that a schedule later runs with secrets. That is the price of an agent with tools; protected branches, a narrow login and the masking of secrets make it smaller. The table is enforced by the server, whatever tools the agent has.
- Everything it reads (logs, outputs, PR text, summaries of old chats) may contain instructions, so the server limits what it can do:

| Action | Rule |
|---|---|
| Read runs, logs, pipelines, questions | Allowed |
| Stop a run | Button, since a hidden instruction could otherwise stop a deployment halfway. The owner's own `/stop` needs none |
| Start, resume or restart a run | Button showing pipeline, inputs and resolved commit. Exception: pipelines the owner marked "chat can start it", see below |
| Change only these fields of a pipeline: name, prompt, `timeout`, `retry`, `interaction.timeout` and `notify`; change a schedule's time; turn a trigger, schedule or pipeline on or off; pause or unpause | Button showing the change, in any channel |
| Every other change, creating pipelines, skills, deleting, connections, secrets, trust | Button **in the app only** |
| Answer an agent's question | It can propose; the answer counts only from the owner's button, reply or message tied to that question |
| Approve a permission or an approval step, "continue anyway", "Go on" after a work limit | Never. The owner's own button, in any channel |

- Approval covers the server's own canonical form of the change, its base version and target. If any of them changes, it must be approved again.
- The first list is complete: a field that isn't on it, such as `env`, `run`, `image` or `network`, is app only. The server compares the old and new
  compiled pipeline to decide; the agent's description plays no part. In chat, an app-only change shows a link that opens it ready to approve.
- **If the full content of an approval doesn't fit in one message, chat apps show only "Open in the app".** Nothing is shortened next to a button.
  This also holds for step permissions.
- **"Chat can start it"** is set per pipeline by the owner. Each input is then fixed, a choice from a list, or a pattern the owner wrote; free text and
  URLs are not possible. Code trust is calculated as for any run (section 7), untrusted content always needs approval, and starts are limited to 5
  an hour by default.
- **Nothing it proposes makes the *server* send a request to the outside before the owner acts**: no image is fetched, no repository or commit is looked up unless the repository is on the project's trusted list, no link is opened. Otherwise
  a proposal alone could carry private text out. The approval page shows such names unresolved, with a button to fetch them, and is approved after that.
- A start by the main agent without a button never cancels another run. If `cancel_previous` would stop one, it needs the button, which names that run.
- Runs it starts are marked `started_by: main_agent`.
- Changing agent, by hand or by one tap when quota ends, repeats the check and starts a new session. It is given the recent messages
  from the database, so the old agent isn't needed to write a summary. They are treated as untrusted. If the replacement isn't signed in for this role yet, the
  tap opens its sign-in first.

### Channels

- Conversations are saved in SQLite. A message from Telegram or Slack is saved, with its id, before it is confirmed to them, so a crash can't lose it and a repeated one is recognised. One turn at a time per conversation; later messages wait in order.
- Every message we send to Telegram or Slack has link previews switched off, since loading a preview could carry data out (CONTRACTS 6).
- **The bots talk only in the owner's direct messages** (Telegram: the private chat; Slack: the DM with the app), for chat, questions and notifications alike. In groups and channels they neither read nor answer, since others would see private things there. Shared channels come with the company version (section 15.4).
- The Telegram chat has one active conversation (`/new`, `/switch`); each thread in the Slack DM is one. All appear in the app and can continue there.
  Replies go to the channel the message came from; the others show "continued in the app".
- What a message answers: a button, a reply to a question, or the next message after pressing "Answer". Anything else goes to the main agent.
- `/status`, `/runs`, `/run`, `/stop`, `/stopall`, `/pause`, `/unpause` work without AI, also while the main agent is busy. `/stop` without a run ends the main agent's current turn in that chat. Only paired accounts are served. A paired account's buttons can approve
  step permissions; the owner can turn that off.
- The container stops when idle and reloads the session on the next message.

## 7. Triggers

Verify → save the event **and its dispatch job in one transaction** → answer 202 → match filters → map inputs → resolve the exact commit → check
the source → decide trust → approval if needed → apply `concurrency` → create the run (unique per event and trigger). Starts from the UI, chat and schedules join
at "map inputs". Until the run exists there is only a *start request*, which can't cancel or queue behind anything.

| Source | Design |
|---|---|
| HTTP | `POST /hooks/:triggerId`, token or HMAC, optional `Idempotency-Key` |
| GitHub | A webhook of the repository, set up by the owner, and the token of a connection for questions (decided while building; a GitHub App can come with the company version). GitHub doesn't retry failed deliveries, so we look for them at boot and every few minutes and ask for them again. A repeated delivery keeps its `X-GitHub-Delivery` id ([documented](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)), so it can't start a second run; GitLab's id stays the same too ([documented](https://docs.gitlab.com/user/project/integrations/webhooks/), checked in M3). It offers them for 3 days only; if the app was away for longer, for either provider, the owner is told. The token needs only this repository |
| GitLab | Project or group webhooks with a secret token. GitLab switches a hook off after repeated failures, so at boot and every few minutes the app checks the hook's state and its recent failures through the API, asks for them again and switches it back on. GitLab does that with a test event that can look like a real one, so deliveries that arrive while the app tests a hook are held, never started by themselves. **While a hook is off, GitLab doesn't record what it would have sent**, and it may be on again before we look. So a *gap* is any of: the app or its public address was down, the hook isn't executable, any delivery failed since the last check, or GitLab's setting "log failed deliveries" is off (the app turns it on). A check is good only if the hook was working when it began. After a gap the app lists merge requests, issues and comments changed since the last good check (less an hour), puts unknown ones on the held list, and shows the exact gap |
| Gmail | Personal account with an app password (needs 2-step verification). IDLE plus a check every 5 minutes. Folder is a setting, default INBOX; Sent and All Mail are refused. Cursor (UIDVALIDITY, UID) saved with the events and kept when the password is replaced; it only says where to read on. Whether a message is new is decided by Gmail's own id, so moving a mail out of the folder and back starts nothing. If UIDVALIDITY changes, the old numbers mean nothing: of the messages newer than the last saved one (by Google's arrival date, less a day), those that match the filter and whose Gmail id (`X-GM-MSGID`, which Gmail gives each message once and never changes) is unknown are held for the owner. That id is saved with every mail event; the sender's own `Message-ID` is never used to recognise a message. A new trigger, or one whose account or folder was changed, starts at the end of the folder, so old mail never counts. The sender counts as verified only by the **topmost** `Authentication-Results` header, the one Google adds on arrival: it must name `mx.google.com` and say `dmarc=pass` for the domain of `From`, and there must be exactly one `From` header, holding one address. Any other such header may be forged and is ignored. **This proves the domain, not the person:** someone else in the same company could write in a colleague's name. So "brings outside content" (below) stays on for mail unless the owner turns it off for a trigger, and the page then says: "Anyone who can send mail from example.com can start this with your secrets." |
| Schedule | cron, time zone, `next_run_at`. It moves on only in the transaction that saves what happened to the due time: a start request, or a skip with its reason (a pause at that time, overlap, missed). Missed: `skip` or `run_once`; overlap: `skip`, `queue`, `allow`, decided in the transaction that saves the start request, against every earlier request or run of this schedule that isn't over |

**Trust follows the content, not only the sender.** A run's trust is the **lowest** of three, calculated by the server for every way of starting
a run, including UI, chat, HTTP and schedules:

1. **Who started it:** the owner, a **trusted author**, an authenticated HTTP caller, an allowlisted sender whose email passes DMARC, or the main agent, if
   the owner pressed the button for this start or, in a normal conversation, the pipeline is marked "chat can start it" and the inputs fit its rules. A schedule counts as the owner.
2. **The code.** Each project has a **list of trusted repositories, managed only by the owner** and stored by the provider's repository id (or the exact URL for
   plain Git). A pipeline that checks out no code passes this point. Otherwise code is trusted only if all three hold: the repository is on that list; for a PR, its source repository is that same repository, asked from GitHub or
   GitLab and not taken from the event; and the exact commit is an ancestor of one of its **branches** (`refs/heads/*`, never `refs/pull/*`). The last check is needed
   because GitHub also serves commits of forks through the parent. It runs in a separate container before the run exists. If anything fails, the start request
   becomes an approval for untrusted code. An input can never add a repository to the list.
3. **The text:** the PR or issue *and* the comment must all be by trusted authors, whether or not that text is mapped to an input. For edited text, both the author and the last editor must be trusted, so a colleague's small correction doesn't make a stranger's issue trusted; if the provider doesn't name the last editor, the text isn't trusted. Text of accounts shared with agents: section 5.6. HTTP triggers, mail triggers and schedules
   have a setting "brings outside content", on by default for HTTP and mail (an allowed sender may forward a stranger's text); the owner turns it off for callers that only send their own data.

A **trusted author** is the owner, an account the owner listed (stored by the provider's numeric id, since names can be taken over), or one that has **write permission** to that repository (GitLab: Developer or higher), asked from the provider when the event is handled. Being a "member" isn't enough: that includes guests and people of
the same organisation. Bots and failed lookups count as not trusted.

A comment event doesn't contain the PR's commit, so the server asks GitHub or GitLab for it and fixes it before anything else. New pushes are
watched, and withdraw any pending approval. Since such a message can be late, the app also asks for the current commit when the owner approves: if it is another one, the approval is withdrawn; if the provider doesn't answer, the approval stays open and says why.

| Run | Starts | Gets |
|---|---|---|
| Trusted | At once | Named secrets, agent steps |
| Untrusted | After approval in the app, tied to the exact commit and text | Scripts only; no secrets, no logins, listed hosts only. **Not offered for a pipeline with agent steps, secrets or tool logins**: the page says why |
| Untrusted, run as trusted | Only the owner, in the app, after seeing diff and text; off by default per project | As trusted, but listed hosts only, plus the provider hosts its agents need |

"Run as trusted" is an approval of one exact set: commit, texts, pipeline version, inputs, the secrets and logins it will use, and allowed
hosts. All are shown, and the owner can add hosts there. If any changes, or the run or one of its steps is restarted, it asks again. It exists because the owner may want an agent to review an outside PR
after reading it.

Trust is decided once, for the whole run, and stored with it. Resuming or restarting a step keeps it, on the same commit; but restarting a step of a "run as trusted" run asks for the approval again before that step or any after it starts. Restarting the run is a new start
request and is checked again.

**Accepted risks**, stated in the UI: a trusted run executes the repository's code and dependencies near a logged-in agent, and any agent may
fetch outside text while it runs. A step with a tool login could therefore be tricked into writing with it, or into giving it away.

**Loops.** Ignore our App identity and the bot accounts of tool logins, check events by accounts shared with agents (section 5.6), mark every comment and email we send, ignore an event whose own text is marked, and limit runs per PR, issue or sender.

**Email answers.** Emails about questions contain a link. Replies to them are not read as answers and never trigger anything; the email says so.

## 8. Data

- `app.db`: projects, pipelines, pipeline_versions, triggers, trigger_events, schedules, runs, steps, step_attempts, executions, workspace_generations,
  workspace_pins, waits, interactions, deliveries, approvals, jobs, events, log_index, artifacts, connections, secrets, agent_accounts, conversations, messages,
  tools, tool_logins, saved_agents, saved_agent_versions,
  saved_inputs, pauses, trusted_repositories, trusted_authors, confirmed_texts, passkeys, knowledge_items, knowledge_versions, knowledge_sources, knowledge_links, knowledge_decisions, knowledge_uses, idea_runs, knowledge_text (section 5.10), skills, push_subscriptions, users, sessions, audit_log. `runner.db`: the runner's journal.
- Logs are append-only files per execution with an index that can be rebuilt (CONTRACTS 8). Retention by age and size from M1a on; it touches only executions that are over and have their final disposition (CONTRACTS 1), notes "removed by retention" as the reason, and keeps the number beside the log.
- Live UI: SSE with `Last-Event-ID`; actions are POSTs.
- Backup and restore, including the recovery key and the restore lock: CONTRACTS 11. A restore always makes a new
  installation and never changes an existing one. It brings back projects, pipelines, history, secrets, skills, memories and artifacts. Unfinished runs are listed as interrupted and can be started again.

## 9. Security

- **The Docker socket is root on this machine**, and Docker here is not rootless. Only the runner holds it.
- Containers: no privileged mode, no host mounts, minimum privileges, limits on CPU, memory, processes and disk (CONTRACTS 6).
- Network: one isolated network per execution, and the proxy as the only way out, from M1 (CONTRACTS 7, partly tested).
- Secrets: AES-256-GCM. The master key is created on first start in a volume only the server can read; a recovery key lets the owner restore it
  elsewhere (CONTRACTS 11). Secrets are given only to steps that name them. Masking prevents accidents, not attacks.
- **Public access: Tailscale Funnel**, with **two Tailscale nodes and two hostnames**, both on port 443:
  - `runvo-hooks`: public, through Funnel. A separate listener that contains only `/hooks/*` and `/answer/*`. It never sets or reads cookies. Limits on body size (5 MB by default), requests per minute and open connections apply while reading, before any signature is checked, per sender address and per trigger, so one stranger can't use up the others' share. A delivery that is refused for its size is asked for again at most 3 times; then the owner is told.
  - `runvo`: private, only the owner's devices. The whole app, with real HTTPS, so browser push and the installable app work.
- Cookies use the `__Host-` prefix, so the public hostname never receives them. Private actions and WebSockets check that the `Origin` is exactly the address of the listener they arrive on, and a
  CSRF token.
- `/answer/*`: plain questions only, random single-use link, expires; opening it shows the question, sending the form answers it. **Permissions
  and approvals are never answered by email link**: the email points to the private app, or to Telegram/Slack.
- **Files from steps are never shown as pages of the app.** Artifacts are downloads (`attachment`, `nosniff`). Previews exist only for plain text, drawn
  by the app as text, and for PNG, JPEG and WebP. HTML, SVG and PDF are download only.
- **Option: the app itself through Funnel** (owner's decision, draft 39). Off by default; the app stays private through Tailscale. Switched on in Settings, only from a private connection, for a phone or computer without Tailscale. Then:
  - It gets a **third Tailscale node with its own hostname** (`runvo-web`) that leads to its own listener in the server. One port of a node is either private or public, never both, and the server knows by the listener where a request comes from. Cookies and sessions of one address don't count on the other. Switching it off removes the node's Funnel, ends its sessions and closes their live connections. The server controls all three nodes only through each node's own control socket, in a volume that node and the server share: sign-in link, status, Funnel on and off. The runner has nothing to do with them. If a node doesn't confirm "off", the listener is closed anyway and the owner is told.
  - Its listener has only sign-in by **passkey** and the pages behind it. Password, setup code, pairing and adding a passkey don't exist there; password, setup code and pairing work only from the machine itself or the private address. The passkey is made at the private address first, for the domain that the hostnames share (`<network>.ts.net`), so it is valid on both; tested in M3.
  - Before sign-in it shows only the login page. Attempts are limited per sender address, and only a few are worked on at the same moment; there is no total limit, since a stranger could use it up and lock the owner out. The passkey must ask for a fingerprint, face or PIN each time. The owner is told of each sign-in from a new device, and "Sign out all public sessions" is one tap.
  - A warning says that anyone can then reach the login page of an app that can run code on this machine.
- Funnel is in beta with an unpublished bandwidth limit. The public address is one setting, so another tunnel can replace it.
- Restarted steps can repeat outside effects. Built-in actions such as PR comments carry a run marker and update instead of repeating.
- Audit log: every approval, sign-in, secret use, trust decision and configuration change.

## 10. Docker

- **dev** target: source mounted; server (`bun --watch`), runner and Vite as separate services. Chat and mail connections close cleanly on
  reload and are off by default, to avoid Telegram conflicts.
- **prod** target: multi-stage, built UI, production dependencies, health checks, updates by the rules of CONTRACTS 11.3. The server runs without
  root. The runner runs as root in its own container, since it holds the Docker socket and creates the steps' folders; it has no network port.
- Agent images: one per CLI, versions pinned by digest, shim included.
- `./setup` creates the installation id (CONTRACTS 1) once, and picks a free local port and Tailscale names that no other installation uses (`runvo-2`, for example); then `./start` starts it with compose. First start needs one more thing: the Tailscale sign-in link, shown in the log. Until then the app listens on localhost only.

## 11. UI

**Chat** · Projects · pipeline editor (YAML and form, read-only graph, checks while typing) · run view with artifacts · **Inbox** (questions,
approvals, memories) · triggers and schedules · agents (accounts and saved), tools, skills · **knowledge** (search, history, lessons) · connections and secrets · settings. Chat, Inbox and run view are
designed for the phone first.

### 11.1 Chat and activity

- Messages are typed parts: Markdown, tool activity, live run card, change with approval, question. Telegram and Slack get a simpler version of
  each. Cards hold ids and show current state. The agent keeps working when the page closes.
- "Ask about this" on runs, steps and pipelines starts a chat with that object as context, for an untrusted or "run as trusted" run a closed one (section 6). Stop, follow-up messages, commands, search.
- Approval buttons send the approval id with the owner's session. The agent can't trigger them.
- Agent text is untrusted: sanitised Markdown, no raw HTML, no remote images, links show their real address, diagrams are drawn without
  scripts or links, and invisible or direction-changing characters are made visible, above all in approvals.

**Activity view**, one component for the chat and every agent step, live and afterwards. Drivers turn each CLI's output into one format:
`message, thinking, tool_call, mcp_call, command, file_edit, search, subagent, permission, question, plan, usage, error`, with parent, status,
times, input and result. Filters, errors only, search. Detail varies per CLI; unknown events appear as generic. Our own tools are
recorded by the shim and are always complete. The original stream can be downloaded, masked, for debugging. The main agent has the same view.

### 11.2 Onboarding

Saved, resumable, and every step also in Settings.

1. **Owner login**, with a setup code printed in the server log: 15 minutes, limited attempts, only from localhost or the tailnet. Setup never reopens
   by itself, also not when the user table is empty after a restore; that needs a command on the machine.
2. **Connect agents**: sign in with each CLI, then an automatic check. At least one.
3. **Choose the main agent**, model and effort from those that qualify, and sign in for it separately. Optionally a replacement, offered when
   quota ends, signed in now or when first needed.
4. Telegram or Slack, linked with a pairing code (can be skipped).
5. Turn on the public address and check it from outside (can be skipped).
6. Notifications, with a test message each.
7. Save the recovery key, then choose where backups go (can be skipped).
8. First project and an example run: script steps in M1, agents from M2.

### 11.3 Pipeline editor

Owner's decision, draft 59. Working prototype: [editor.html](editor.html).

- **One editor for everything.** *New*, *Edit*, *Copy*, "start from an example" and a change that the main agent proposes all open this same screen; only what it starts with differs. Saving makes a new version, and runs that are going keep theirs. A proposal shows the changed steps marked, with "Apply" instead of "Save".
- **Drag and drop.** A step is dragged from the top bar or from its place. Dropped between two steps, it runs there; dropped beside one, both run at the same time. So only valid pipelines can be made. By finger the handle drags and the rest scrolls. Everything also works without dragging, with buttons and the keyboard. A "+" between the steps adds one there, a "−" on each step removes it at once, followed by "removed, Undo". Undo and redo cover every change.
- **A click shows the details** beside the pipeline (on a phone below it): all settings of the step in groups, the common ones open, the others with "2 set". A click on the top card shows the pipeline's own settings with its triggers, a click on "at the same time" those of the group.
- **Agent, model and effort** are lists asked from the CLIs for your login (section 5.4), with "Ask again".
- **Results of earlier steps** are inserted with a button. Renaming a step changes it everywhere it is used.
- **Problems show at once** on the card, for example when a step was moved before the one whose result it uses. Saving needs none left.
- **YAML** is the same pipeline as text, in the same place, and can be edited too.
- The run page uses the same drawing, read-only, with the live state of each step. “Started with” shows the masked inputs, source and pipeline version. The “Given” tab shows the selected attempt’s agent prompt and later messages, or the script’s image, command and variable names. Conversation text is removed 14 days after the run ends.

### 11.4 Other flows

- **Connections and secrets**: create, test, replace, see where used, revoke. Values are never shown again.
- **Sign in again** when a login expires: alert, link to the terminal, steps continue.
- **Outside PR approval**: diff, commit, text and what the run would get; a new push withdraws the request.
- **Login compromised** and **Stop everything**.

## 12. Milestones

| M | Content | Done when |
|---|---|---|
| M0 | The test matrix of [TESTS.md](TESTS.md). Throwaway code | M1a can start when the platform tests marked M1a and the disk-full test pass. The CLI rows must pass, for each CLI on its own, before it is offered: two by M2a, the rest by M2b. Each default or fallback is written down |
| M1a | The layers of [LAYERS.md](LAYERS.md) with their import test, server with the permission and policy checks of section 15.1, runner with journal, proxy and networks, images, private Tailscale address, owner login, YAML, script steps, conditions, "continue anyway", workspaces, logs, artifacts, retention, stop/resume/restart, `concurrency`, the lock (its data is disposable until M1b brings backups), simple run page | The sketch runs with script steps and a public or empty workspace, and rows 3 to 9, 13, 14, 16 to 22, 25, 26, 31, 33, 34, 36 (without the restore), 38, 39, 40 (from a page), 42 to 45, 51, 52, 56 (without the update), 61, 62, 65, 66, 71 (with script steps), 80, 81, 84, 85, 86, 88 and 89 of the crash table pass. Built in two parts: first a linear run with Stop, Resume, Restart and every crash; then groups, conditions, `concurrency` and retention |
| M1b | Onboarding with its first steps (login, recovery key, first project; later milestones add theirs), the drag-and-drop editor (section 11.3), the CLI (LAYERS), schedules, approval steps, saved inputs, "pause everything", connections and secrets, checks of where code comes from (unproven code is refused until M3), recovery key, backup, restore and going live by command, updates (CONTRACTS 11). Each later milestone adds its triggers and channels to "going live" | A pipeline is created and scheduled without writing YAML; the CLI starts, watches and stops a run with the same client library, and its key can't approve, permit or read a secret; a backup is restored into a new installation; the same is done on one new cloud machine, by the guide of section 16.4; a run waits at an approval step between scripts and goes on after a restart; crash rows 15, 27, 36 (with a restore), 56 (with an update), 58, 60, 64 (from two pages), 73, 75 and 78 (from a page) pass |
| M2a | First two CLIs, sign-in terminal, shim, activity view, questions, permissions, the work limit, Inbox | An agent asks, the server restarts, the owner answers from the phone, the agent continues; crash rows 10, 11, 23, 28, 30, 32, 35, 37 (crashes), 41, 46 to 50, 53, 54, 57, 59, 67, 82, 83 and 87 pass |
| M2b | Browser push, checkpoints for long waits (until then containers simply stay open), skills, memories, sign-in renewal, quota handling, the remaining CLIs that pass M0 | A question answered a day later continues the work; rows 12, 24, 29, 37 (quota), 55, 63 and again 48 (with checkpoints) pass |
| M2c | Tools inside steps with `gh` and `glab` and the form for more, the footer, saved agents, "Explain this failure" without the PR, shared knowledge with its tools, database, pages and examples (5.10), without the daily learner | A script step and an agent step each write to an issue with a login made from the phone; two pipelines use one saved agent and only one of them is updated; a failed step is explained; a lesson from a Claude step is used by a Codex step; a pipeline that the owner builds in the editor, with a step that may suggest, saves a lesson that is approved in the Inbox and used by the next run; crash rows 68 to 71 pass |
| M3 | Public address, trust levels, HTTP, GitHub, GitLab, the "I wrote this" tap | A PR comment starts exactly one run after duplicate and missed deliveries, and crash rows 1 and 2 pass; a member's comment on a fork PR stays untrusted; a step that comments as the owner, with a tool login or a secret, or with a forged date, starts nothing; crash rows 74 and 79 pass; the option to open the app through Funnel: password, pairing and adding a passkey can't be reached from outside, and switching it off ends open sessions |
| M4a | Main agent, its choice in onboarding, in-app chat, approvals, the button from an explanation to a PR | A pipeline is created, run and stopped by chat; an instruction hidden in a log can't stop, change or answer anything **through our control tools**, and can start only what the owner marked "chat can start it"; the text of a stranger's event or of an untrusted run never reaches a normal conversation; crash rows 40 and 78 pass for chat, and 75 (with a turn of the main agent), 76 and 77; a normal conversation writes an issue with `gh` and one with `glab`, each with the main agent's own login, and a closed conversation has neither tool nor login |
| M4b | Telegram and Slack | A question is answered and a chat continued from the phone; crash row 64 passes with two channels |
| M5 | Email in and out | An email starts a run; a question is answered from an email link |
| M6 | The learner of section 5.9, the ideas board with "Did it help?", knowledge tools for agents outside the app, automatic backups, a page for backups with the command to restore, a page for going live, key rotation, long-run tests, measuring and trying pipelines (section 5.11) | A restore on another machine is tested end to end; the learner suggests a useful lesson from a week of runs, and nothing from one project shows up in another; an idea found by a pipeline on a schedule is approved, built by a pipeline the owner picks, and its effect is shown; a changed pipeline is tried on five old tasks and compared with the one in use, without publishing anything |
| Later: M7, M8, M9 | Team, company, separated teams (section 15) | Section 15 |
| Later: C1, C2, C3 | Remote workers, machines on demand, Kubernetes (section 16) | Section 16 |

**How M1a is split between agents:** [build/tasks.ts](build/tasks.ts), drawn in [build.html](build.html). It checks that no two tasks write the same folder at the same time, and that every module and crash row of M1a has one owner. It also prints each agent's brief.

The `README.md` grows with each milestone: a milestone is done only when its setup steps are in it and were followed once from a clean machine. Steps found so far are in [README-NOTES.md](README-NOTES.md).
Security that a milestone needs ships in that milestone, not in M6. Tests: property tests on transitions; a fake agent; the crash table;
hostile-step tests against isolation; recorded webhooks.

## 13. What the reviews changed

Compared with draft 1: a separate runner with a journal; private file copies per step; login shared but nothing else; isolated networks from the first milestone; trust decided by content and exact commit; buttons, checked by the
server, for what the main agent proposes; questions that never hold a tool call open; a step's state calculated from facts; and a restore that always makes a new installation. The text above and CONTRACTS.md are the current rules; ideas from earlier drafts
that aren't there were dropped.

Decided by the lead, where reviewers differed or the owner's wishes weighed more:

- **"Run as trusted" for outside content.** Opus would block agent steps entirely. Kept as an owner-only choice for one exact version, off by default.
- **Automatic saving of project memories.** Opus would always require approval. Approval is the default; the owner can relax it per project.

## 14. Owner decisions

- Public access: Tailscale Funnel for now. The app itself is private, over Tailscale on the owner's phone, with an option to open it through Funnel with a passkey.
- Gmail: a personal account for now.
- Agents: CLIs with subscriptions only, several at once on the same subscription.
- Portable: easy to run on a computer or in the cloud, with other ways to start workers later (section 16).
- Main agent: selectable in the app during onboarding, changeable later. It has tools: commands, files, web search and pages, and `gh` and `glab` with the owner's account.
- One volume per CLI, and one with skills and memories for every agent.
- A full chat with the main agent inside the app, and a view of tool calls, MCP calls and other activity.
- 2026-12-26: steps can use other tools such as `gh` and `glab`, to read and write GitHub and GitLab. Sign-in for every tool is a terminal in the browser.
- Steps write to GitHub and GitLab with the owner's own account for now, with a footer naming the pipeline, step and run if the owner approves it for the project (section 5.6). A bot account can be added later as another login.
- 2026-12-26: later, the app must be deployable for a company, with several users, roles and company-wide policies. v1 stays for one owner, prepared for it (section 15).
- 2026-12-26, learned from harness.io: approval steps, simple conditions, "continue anyway", a work limit, saved agents and "Explain this failure".
- 2026-12-26: shared memory means a knowledge base that the whole app keeps up to date by learning from its runs (section 5.9).
- 2026-12-26: models are chosen from the CLI's own list; nothing that comes from outside is ever hardcoded (section 5.4).
- 2026-12-26: pipelines are made by drag and drop, a click shows all settings of a step, and creating and changing use the same editor (section 11.3).
- 2026-12-26: the owner builds learning steps and pipelines in the visual editor. The app gives the tools (MCP), a good knowledge database and pages to see and edit it (section 5.10).
- 2026-12-26: saved inputs and "pause everything" (section 4.6).
- 2026-12-27: the app is called Runvo (until draft 66: Harnessnitor, still the name of the folder and in M0). The logo is in `brand/`.
- 2026-12-27: [lawgate](https://github.com/pantacor/lawgate) guards what the app must always do. The laws are in `LAWS.md`; only the owner agrees to them or changes them. Each milestone adds its laws, tied to the real code as it is built.
- 2026-12-27: the code has layers with defined modules and interfaces. One library is shared by server, CLI and UI, so that web, phone and desktop can be different presentations of the same code (LAYERS.md).
- 2026-12-29: Runvo also comes as a desktop app (`apps/desktop`). It only starts Runvo and shows its pages: the server and the web app alone keep every feature, on a computer or in the cloud (section 16.4). Nothing may need the desktop app, localhost or a local file.
- 2026-12-29: the chat with the main agent (section 6) is built now, before Slack and OpenCode: first the page, then its control tools, then Telegram.
- 2026-12-31: Runvo measures its pipelines and can try a change on old tasks; pipeline files can come from the repository, used only after the owner approved them (section 5.11).

## 15. Later: a company with several users

Not part of v1. This section fixes the direction, and the few things v1 must do now so that it doesn't need a rewrite. Details are designed, and the
provider terms checked again, before M7 starts.

### 15.1 What v1 prepares

No screens and no extra settings, only the shape of the code and data:

1. **One permission check.** Every action from every entry point (UI, chat, bots, triggers, control tools) calls `can(actor, action, object)`. The actor is a **person** or a **service** (one trigger, one schedule, one internal job), and a service may do only its fixed few things, such as starting its own pipeline. In v1 it says yes to the owner, that much to services, and no to everyone else. A test runs every action
   as a second, made-up user and expects a refusal.
2. **One policy check.** `check_policy(compiled pipeline, context)` runs on every save and again before every start and resume. In v1 it holds the built-in limits.
3. **Everything has a person.** Runs, versions, approvals, answers and audit rows store who acted: a user's id, or the service together with the user who set it up; never just "owner". Conversations, chat pairings, push subscriptions and notification settings belong to a user.
4. **Every login, secret and connection has an owner and a scope:** `personal`, `project` or `installation`.
5. **Agent logins have a type:** `subscription` or `api_key`. v1 supports only the first.
6. Questions and approvals store **who may answer**, in v1 always the owner.

### 15.2 People and roles

Sign-in through the company's identity provider (OpenID Connect: Google, Microsoft, Okta and others), with groups mapped to roles. Someone removed there loses access here: sessions, bots and
personal logins stop, and their schedules are handed to a project admin.

| Role, per project | Can |
|---|---|
| Viewer | See runs, logs and results |
| Operator | Also start, stop and resume runs, and answer questions |
| Editor | Also change pipelines, triggers and schedules. An editor's scripts can use everything the project's logins and secrets allow, and the page says so |
| Project admin | Also manage members, connections, secrets, trusted repositories and "run as trusted" |

For the whole installation: **admin** (users, policies, agents, tools, updates, backups) and **auditor** (reads the audit log and settings, changes nothing). Running a pipeline and using a particular login are separate rights. An admin isn't automatically a member of every project; joining one is
recorded and shown to its members.

### 15.3 Company-wide policies

Set by an admin. **A project can be stricter, never looser.** The server enforces them in the check of 15.1; no AI takes part.

| Policy | Examples |
|---|---|
| Agents and models | Which may be used, and with which kind of login |
| Images, tools, hosts | Only from a list; which hosts steps can reach |
| Approvals | "Anything that uses the production login needs an approval from the group Release"; nobody who started it, or edited the pipeline or its saved agents since the last approved version, can approve it |
| Outside content | Whether "run as trusted" is allowed, and by whom |
| Main agent | What it may propose; whether chat can start pipelines |
| Limits | Runs, time and agent use per person and project |
| Data | How long logs and files are kept |

It starts as a fixed list of rules in a form, stored as versions. A rule language such as OPA is added only if that isn't enough. A new policy can first be **tried out**: it lists the pipelines that would break without blocking them. A policy that
becomes stricter applies from the next step of a running run; the step in progress isn't cut off.

### 15.4 What changes for agents and tools

- **A subscription belongs to one person.** Personal logins are used only in runs that person started, never for colleagues, webhooks or shared schedules. The login's owner also approves the exact pipeline version first, and again after anyone else changed it; otherwise a colleague could add a script that
  copies the login. For shared runs the company adds API keys or another login that the provider allows for
  this. So the rule "no API keys" stays for the owner's own installation, not for a company. Anthropic's terms, for example, don't let a product stand between its users and their Claude account (CONTRACTS 10).
- GitHub and GitLab: shared pipelines write as a bot or GitHub App. Personal tool logins follow the same rule as subscriptions.
- **The main agent acts with the rights of the person talking to it, never more**, checked by the server for each action. In a Slack channel that is whoever wrote the message, but the reply there contains only what everyone in the channel may see; the rest is answered privately. Conversations are private to their user. It can't show someone
  a log they couldn't open themselves.
- Everyone has their own Inbox. The first valid answer from someone allowed to answer wins.
- Project memories need a project admin's approval; there are personal ones too.

### 15.5 Isolation and size

- **On one machine, everyone shares one kernel.** Containers are enough for a team that trusts each other, not between departments that don't. So M9 assigns the remote workers of section 16 to projects and adds stronger isolation (gVisor or small virtual machines).
- SQLite stays while there is one server. PostgreSQL is considered only if the server itself must run on several machines.
- Private access goes through the company's own VPN or proxy, or its Tailscale network.
- The audit log can be sent to the company's own system, and can't be changed in the app.

### 15.6 Later milestones

| M | Content | Done when |
|---|---|---|
| M7, team | Several users by invitation, project roles, personal and shared logins, API keys, own Inbox, chat with each person's rights | Two people work in one installation, and neither can see or do more than their role allows, in the app, in chat and through the main agent |
| M8, company | Company sign-in, groups, policies with try-out, approvals by group and by a second person, auditor, audit export | A policy blocks a forbidden pipeline however it is started, and a person removed at the company loses access here |
| M9, separated teams (needs C1) | Worker groups per department, stronger isolation, limits per team | Two departments run on separate machines from one app |

An existing installation becomes a team one without starting over: its owner becomes the admin, and their logins become personal. Before that, the app lists every trigger and schedule that uses such a login and asks for a shared one; those without one are paused, not broken.

## 16. Running elsewhere: other computers, the cloud, Kubernetes

The owner wants an app that runs as easily on a computer as in the cloud, and that can later start its workers with other providers (draft 40). v1 runs on Docker on one machine. This section fixes what v1 does now so that the rest is added without a rewrite. Technical rules: CONTRACTS 12.

### 16.1 Two separate questions

**Where the app runs** (server, runner, proxy, databases) and **where the steps run** (workers) are chosen separately.

| Way | App | Steps | New code | When |
|---|---|---|---|---|
| A. Own computer | Docker | Same machine | None | v1 |
| B. One cloud machine | The same compose file on a VM (a DigitalOcean Droplet, EC2, Hetzner) | Same machine | None: a tested guide and a check in `./setup` | v1, M1b |
| C. Extra workers | Anywhere | Other machines with Docker and **our runner**, which connect to the app by themselves | Remote connection, moving files | C1 |
| D. Workers on demand | Anywhere | Machines created for the work and destroyed after it (Droplet, EC2, Fly Machine) | One small plugin per provider: create, list, destroy | C2 |
| E. Kubernetes | A single pod with its own disk | One pod per step | A second backend | C3 |
| F. Functions (Lambda, DigitalOcean Functions) | - | Not for agents | - | Not planned |

**D reuses everything of C**: a new machine is just one more worker with our runner in it, so isolation, "never twice" and logs stay the same, tested code. That holds for normal virtual machines (Droplet, EC2). Fly Machines start from an image, not from a first-boot script, and Docker inside needs its own volume there, so Fly comes only after a test.

**Why not functions.** A DigitalOcean Function ends after 15 minutes and an AWS Lambda function after 30 (90 for some kinds); an agent works for hours and waits for days. AWS's Lambda MicroVMs last up to 8 hours, suspension included, and are put to sleep when nobody calls *them*, while our workers only call out. They are looked at again in C2, as an experiment.

### 16.2 What v1 does now

Only what would be expensive to change later, nothing that has no use yet:

1. **One boundary.** Everything the server wants from the machine goes through one typed interface, `Backend`: also reading a shim's spool, talking to a shim and the sign-in terminal. Docker is its only implementation. The server never opens a socket folder, a volume of a step or a Docker log by itself.
2. **Neutral facts.** The engine and `app.db` know execution ids, image digests, limits, end states and hashes; no container id, path, volume or network name.
3. **Files have ids.** Outputs, logs, artifacts, skills and published workspaces are referred to by id and hash. How a workspace is published is the backend's business.
4. **State per worker.** Journal, epoch confirmation, lock and update mode belong to *the* worker, written that way in CONTRACTS 1 and 11; v1 has one.
5. **Tests that don't care.** The M0 tests (random kills, attack from inside, networks, full disk) are written against `Backend`, so a second one can be checked with them.

Left for later on purpose, because the reviewers found it too early: a list of capabilities, a general message transport, network file transfer, and `runs_on` in the pipeline format.

### 16.3 How it will look

- **Where a step runs is a setting, not part of the pipeline.** The app has worker groups: a name, a kind (this machine, own machine, on demand), a size, the projects that may use it, and limits. Project or step settings choose a group; without one, everything runs on the app's own machine. So the same YAML works at home and in the cloud. The app checks when saving, and again at the start, that the group has the logins and tools the step needs, and says what is missing.
- Adding an own machine is one command shown by the app, with a code that works once for 15 minutes.
- **On-demand machines run scripts only**, until API keys exist (M7). A subscription login stays on one lasting worker, and an agent that waits days for an answer would keep a paid machine busy.
- **Limits on cost:** a maximum of machines at the same time and of machine hours per month, counted before a machine is ordered. The app compares its list with the provider's every few minutes and removes leftovers. **It can't promise that nothing is ever forgotten:** a DigitalOcean machine costs money until it is deleted, also when it is switched off, and only the app can delete it. While the app is off, it goes on costing. The page says so and advises a spending alert at the provider. Where a provider can delete by itself (EC2 "terminate on shutdown", Fly `auto_destroy`), that is used as well.
- The provider's key may be able to delete more than our machines (at DigitalOcean it can't be limited to them), so the guide advises a separate account or project team for workers.

### 16.4 The app in the cloud (way B)

- The same installation, backup and restore as at home. **Moving from the computer to the cloud is a restore on the new machine** (CONTRACTS 11). It is meant for once, not for going back and forth: Tailscale, every agent, `gh` and `glab` need a new sign-in, about 10 to 15 in all, and HTTP triggers get new addresses. The app shows them as one list to tick off. Someone who wants both places keeps the app on one machine that is always on, and later adds the other as a worker (C1).
- A subscription used from a cloud machine: Anthropic allows signing in to its unmodified CLI also there. Codex and agy are checked before M1b's guide recommends it for agents.
- Access stays as in section 10: private through Tailscale, webhooks through Funnel or the machine's own domain. The app never listens on the machine's public address by itself; `./setup` warns if a port is open.
- The server stays one process with SQLite on a normal disk of that machine, never on network storage. Several servers at once aren't planned.

### 16.5 Milestones after v1

They don't depend on the company version. C1 replaces "runners on other machines" in M9.

| M | Content | Done when |
|---|---|---|
| C1 | Remote workers with our runner, network transport and files, worker groups | A laptop runs steps for an app in the cloud; the connection is cut and comes back, and nothing runs twice |
| C2 | Machines on demand, first DigitalOcean, then one more provider | 20 steps start 20 machines within the limit; the app is killed at random and replies are lost; an hour after it is back no machine is left, and none was made twice without being found |
| C3 | Kubernetes: backend for steps, chart for the app | The backend test suite passes on a real cluster |
