# Runvo: technical contracts

Companion to [PLAN.md](PLAN.md): what the code must follow. **Where a checked model exists, the model is the rule**, and this text only adds what a model can't show: names, limits, formats and what real systems do.

| Behaviour | Model |
|---|---|
| Launch, start, Stop, Resume, Restart, Continue anyway, late messages, crashes of runner and Docker | [run.model.ts](model/run.model.ts) |
| Questions, permissions, work limit, waiting without a container, messages to an agent | [agent.model.ts](model/agent.model.ts) |
| Log, files, result, the next step, power cuts, clean-up | [files.model.ts](model/files.model.ts) |
| Steps at the same time, `retry`, `continue_on_error`, `fail_fast` | [group.model.ts](model/group.model.ts) |
| Several runs with one `concurrency` key | [queue.model.ts](model/queue.model.ts) |
| Lessons, from found to approved to removed | [knowledge.model.ts](model/knowledge.model.ts) |

The engine's tests replay the models' moves against the real code: each move is one transaction or one call. "Tested" and "M0" mean tried on a real system ([RESULTS.md](../m0/RESULTS.md)). Tests to write: [TESTS.md](TESTS.md). Places other than Docker: [LATER.md](LATER.md). The longer version up to draft 62 is in [archive/](archive/CONTRACTS-draft62.md) and no longer counts.

## 0. Who decides

| Question | Decided by | How the other side learns |
|---|---|---|
| State of runs, steps, questions, approvals | Server, in one `app.db` transaction | - |
| May this container still start? Had it ended before the Stop? | Runner, in one `runner.db` transaction | Its reply; a Stop or Restart counts only once confirmed |
| Which came first: message, checkpoint or finish? | Shim, which handles commands one at a time | Its reply, also after a reconnect |
| Is this code trusted? | Server, from its own list and check | - |

**One transaction** saves an event and everything that follows from it: state, waits, the next job, the next try, the end of a group. Nothing is worked out later "when somebody looks".

## 1. Runner protocol

The runner is the only process with the Docker socket. Its journal `runner.db` (SQLite, `synchronous=FULL`) tells "never asked" from "asked, no reply", which Docker can't.

**Ids.** An *execution* is `(owner, generation)`; the owner is an attempt, run, start request, conversation, login slot or another execution. All ids are UUIDv7. Containers are named `runvo-<execution id>`, restart policy `no`, and are addressed by Docker's own id once created.

**Installation id.** `./setup` makes a random id, kept in a file beside the compose file. It is in the compose project's name, every volume's name, a marker file in every volume, and a label on everything created.

- `./setup` creates both databases and all markers, and marks the installation as ready last. After that, a missing database or marker always means: locked (11.2). Only `./setup` writes markers, and only into empty volumes.
- Server and runner compare all markers at start and hold a file lock on their own volume. In a volume whose id doesn't fit they write nothing, also not the lock file.
- The runner touches only what has its id **and** `role=execution`. Services have `role=service`. Exception: it connects its own proxy to execution networks. It may list the ids and roles of all our labels (`list_installations`).
- `./setup` and `./start` refuse if a project with this id runs from another folder.

**Requests** have an operation id and can be repeated safely:

| Request | Purpose |
|---|---|
| `launch`, `stop`, `raise_epoch`, `block`, `lock` | `block` names a version of a login, secret or connection that may not be used any more; `lock` is for good |
| `inspect`, `list`, `tail`, `usage`, `versions`, `list_installations` | Read only |
| `prepare_image`, `set_allowed_images` | Pull, resolve to a digest, report volumes and user; the full list of approved digests |
| `collect`, `copy`, `publish`, `delete_files`, `cleanup` | Files |
| `auth_session`, `clean_login`, `use_login` | Logins; `use_login` names the folder a slot uses from now on, and older ones are refused |
| `update_mode` | 11.3 |

Only `launch` and `publish` check the epoch. All others name exact executions, so the logs of a replaced one can still be saved.

**One gate.** Creating a container runs nothing, only `start` does. Everything that can start or forbid a start (`start`, `stop`, `raise_epoch`, `block`, `lock`, `use_login`, update mode) goes through one queue: check, journal entry, Docker call, reply or 10 seconds. Slow work happens outside.

1. At most one `start` is ever sent per container, whatever happened to the reply.
2. Stop is a fence: journaled first, permanent, and always writable (section 6). If writing fails anyway, the runner signals the container, confirms nothing and admits no launch any more.
3. After every connection the server first sends its lock, then all unconfirmed Stops, epochs and blocks; launches are admitted only after that.
4. *Quiet* means: no `start` was ever sent, or Docker shows it exited, or Docker says its id doesn't exist. Until then its workspace, slot, session and `concurrency` key stay taken. While Docker can't be reached, nothing is released and nothing starts.
5. At every boot, before any request, the runner compares journal and Docker and fences every execution whose `start` was never sent.

| Journal | Docker | Action |
|---|---|---|
| Fenced, no start sent | anything | Quiet. Remove it if it exists or appears later |
| Fenced, start sent | running | SIGTERM, grace, SIGKILL, inspect |
| Fenced, start sent | still `created` | Remove, confirm; ends by its recorded ending, marked "may have run" |
| `create` sent, no reply | anything | Fence it; the server may launch the next generation |
| Start sent, no reply | has started | Follow it, or collect its result |
| Start sent, no reply | `created` for 30 s | Fence, remove, confirm; `lost`, never "not started" |
| Start sent, Docker refused | never started | Fence, remove; `failed` with Docker's message |
| Start sent | id unknown | `lost`, and quiet |

**Launch keys.** The runner keeps the key of every launch with its outcome for good (steps: run, step, epoch, attempt, generation). A repeated launch returns the recorded outcome. A refusal because of update mode, a changed login folder or a full disk is no outcome and uses up no try. If the outcome is "ended and cleaned up", or the start key belongs to another run, the server reads `app.db` again; if it still wants that work, the databases don't belong together: locked.

**Start keys** make sure that one event starts one run. Unique and kept for good in both databases; every launch of the run carries it.

| Started by | Key |
|---|---|
| Delivery with an id (GitHub `X-GitHub-Delivery`, GitLab `webhook-id` or `Idempotency-Key`, Gmail `X-GM-MSGID`, HTTP `Idempotency-Key`) | Trigger + id |
| Event found through the API (PLAN 7) | A second key, claimed in the same transaction: trigger, kind and object id for something created; the commit for a push; otherwise the update time. If only the object matches a run started from the held list, the delivery is held too, with a link |
| HTTP without an id | Random: two requests are two runs, and the page says so |
| Schedule | Schedule + planned time |
| Chat, buttons, pages | The message's or button's id; for the main agent the message it answers + pipeline + inputs; for pages an id made per start. The resolved inputs are saved first, so a repeat uses the same values |

What the owner starts again on purpose gets a new key.

**Pause.** Every start that no person tapped reads the pause switches in the transaction that would create the run, and also right after an event matched its trigger, before any check. Events are held with their key if a pause applied **when they were saved**; a due time counts as paused if a pause applied **at that time**, so pauses are stored with begin and end. The end of a pause is one transaction with one message. A held event that the owner starts has its trust and commit worked out again.

**Stop everything** is one transaction: the pause, a stop for every execution that works for the owner (also checks and sign-ins, not collectors), and all start requests without a run cancelled. Turns of the main agent end as failed. The page says "stopped" only when every fence is confirmed and everything is quiet.

**Networks** are journaled before they are created, with a random name and subnet, and follow the same rules. A subnet is free again when Docker confirms the removal, or the name was absent from two sweeps 10 minutes apart.

**Clean-up** needs quiet and a disposition from the server: `saved`, or `dropped` (old epoch: logs are still stored to the end). It removes container, anonymous volumes, network, then folders without pins. A sweep removes what has our id but isn't in the journal.

**Access.** The runner's socket is 0660 for the group shared with the server, and it checks the caller's user id. It builds every mount from ids and accepts no path, capability or Docker option. Images run only by approved digest; a new image name is fetched only after the owner's tap, and a newer image under the same name is a new approval.

**Kinds of container.** Each has its own fixed template.

| Kind | Belongs to | User | Network | Mounts | Repeatable |
|---|---|---|---|---|---|
| Agent step | attempt | shim root, agent 1000 | proxy | own workspace, output, login slot, private folders, shared (read-only), named tools with logins | no |
| Script step | attempt | 1000 | proxy | own workspace, output, named tools with logins | no |
| Main agent | conversation | shim root, agent 1000 | proxy; closed conversation: provider hosts only | its login, its private folder, shared (read-only); normal conversation also `gh`, `glab` with own logins | no |
| Checkout, source check | start request, run | 1000 | proxy, that Git host only | empty destination | yes |
| Collector, copier | execution, login slot | 1000 | none | one source read-only, one destination | yes |
| Login cleaner | login slot | 1000 | none | that login folder | yes |
| Address reader | runner | 1000 | the host's own | none | yes |
| Question to a CLI (models, account) | login slot | 1000 | proxy, provider hosts | that CLI's login | yes |
| Account check | tool login | 1000 | proxy, that tool's hosts | tool and login; writable only if it renews itself, then under its lease | yes |
| Explainer, learner | its own small run | shim root, agent 1000 | proxy, provider hosts | its input (read-only), output, login slot | no |
| Sign-in | login slot, tool login | bridge root, CLI 1000 | proxy, sign-in hosts | a new login folder; the tool (read-only) | no |

The runner runs as root (it holds the socket anyway). The server runs as user 2000 and refuses to start as root or 1000.

**Steps are hostile writers.** What they wrote is read only when quiet, by a collector or copier that mounts nothing but that step's files and the destination: regular files only, no links followed, size limits (the copier keeps links as links). The runner itself deletes files and repairs access rights, with calls that follow no link and never leave the journaled folder, because a full Docker disk can't start a container (M0). What still can't be read fails the step, naming the path.

### 1.1 How the server reaches a step

A folder per execution in the volume `runvo-run` (root, group `runvo`, 2750) holds the shim's control socket and spool; only that folder is mounted. The agent's user isn't in the group. The shim checks the caller's user id and a token of this execution. *Tested*, also with only the capabilities of section 6.

### 1.2 Sign-in

A container with the CLI's image, a terminal and the provider's sign-in hosts; no workspace. The server relays the terminal over a WebSocket with the same checks as any private action. It isn't logged, survives a lost browser, and ends after 15 minutes.

- **Always a new folder.** For a CLI with several providers (pi, OpenCode) it starts as a cleaned copy of the slot's login, taken while nothing uses the slot. Those CLIs use one login per slot.
- **Then "who am I".** Same account: `use_login`. Another one, or the CLI can't say: the owner confirms first, and waiting steps don't go on by themselves. The old folder goes when its last execution is quiet.
- A `launch` names the exact folder that was checked; if the slot has moved on, the runner refuses and the server checks again. "Run as trusted" approvals name login folder and secret versions and end when one is replaced.

## 2. Crash tests

The list is in [TESTS.md](TESTS.md).

## 3. Agents: waiting and waking up

[agent.model.ts](model/agent.model.ts) has the rules; this is what it can't show.

**Turns.** `ask_human` writes the question to the spool and returns at once: "Your question was sent. Finish what you can, then end your turn. The answer will come as the next message." So no question keeps a tool call open. The CLI's own question tool is off. Everything the agent is told (prompt, answers, "Continue.", Resume) is a stored message.

| Waits for | Container | Wakes when | Told |
|---|---|---|---|
| Permission | stays | allowed or denied | nothing, the turn goes on |
| Questions | 10 minutes, then checkpoint | all are answered or expired | all answers, in order |
| Finish (`interactive: true`) | like a question | the owner taps Finish or writes | what they wrote |
| Sign-in | checkpoint at once | the slot has a login of the same or a confirmed account | "Continue." |
| Quota | checkpoint at once | reset time or "Try now" | "Continue." |
| Work limit (`max_tool_calls`) | checkpoint at once | "Go on", one grant with its own id | "Continue." |

Several at once: it wakes when none is left, with one message.

**The spool.** The shim notes `handed` on disk before the CLI gets a message, and a turn's end after it. Before the server decides about an execution that ended or that it lost, it reads the spool to the last valid record. If it can't be read, everything sent and not confirmed counts as `handed`, and the last turn as cut off. Commands have ids; the shim keeps its decision per id in a file beside the spool and repeats only that decision.

**A turn is active** from `handed`, or from any activity nobody asked for, until its end is reported. Background tasks and timers of the CLIs are off (Claude: `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`, `CLAUDE_CODE_DISABLE_CRON`). After each turn the shim ends every process of the agent's user that wasn't there before it, except our tool server (*tested* with Claude and Codex).

**How a turn ended** decides what comes next:

| End | What happens |
|---|---|
| Normal | Its messages are `applied` |
| Reported early (error, quota, sign-in), no tool call | Nothing was done, and our own messages are due again. An answer of the owner counts as given: only they may send it again |
| Reported early, every tool call has its result | `applied`; goes on with "Continue.", which lists calls that ended in an error or timeout: "These may or may not have taken effect. Check their real state before you repeat them." (*tested*) |
| Reported early, a call without a result; or cut off without a report | `lost`; the owner decides. A missing result of the reading knowledge tools is never in doubt |

**In doubt** after a bad ending: an answer `handed` in a cut-off turn, an allowed permission whose action may have run, a call without a result, and what a cut-off turn did last. While that list isn't empty nothing starts by itself, whatever `retry` says; Resume shows it and, for an answer, offers *send again* or *continue without it*.

**State is calculated** after every event, first match counts:

| Facts | State |
|---|---|
| An ending is recorded and nothing was complete before it | once quiet: `stopped`, `replaced`, or `failed` with its reason |
| Launched, shim not ready yet | `starting` |
| Turn active | `running`; with a permission open `waiting_input` |
| Turn cut off, or ended early and may not go on | `lost` |
| Turn ended with a provider error | one *going on* used, or `failed` when none is left |
| Any wait open, or the next try has a later time | `waiting_input`; the slot is free once the container is gone |
| Execution ended with a message due that was never `handed` | one *going on* used, or `failed` |
| A message is due | sent if the shim is idle; without a container `pending` until it has a slot |
| None of these | finished: check the output (one correction may be asked for), `finish`, then files and result (section 4) |
| No row fits | a bug: `failed`, Resume offered, the owner is told |

**Script steps:** Docker's exit code counts if the runner saw it, or Docker is proven to have run on (same boot id, same start times of our services, `live-restore` off). A script last seen running that has ended otherwise is `lost`, whatever the code. Started with Docker's own init (`Init: true`), so the code is the script's own (*tested*). While its log or files are still being read it is `collecting`.

**Endings from outside** (Stop, `timeout`, an expired wait, `log_limit`, disk, replaced) are recorded before anything is told to stop, are final and close all requests; later answers get "too late". An answer saved first cancels an expiry; the deadline is compared in the transaction that takes the answer, not by a timer. The runner's own reason for ending something counts over a success.

`on_timeout: continue` (questions and permissions only): the answer becomes "No answer in time. Decide yourself.", a permission is denied. Otherwise an expired wait ends the step `failed`, Resume offered.

**Tries.** Two kinds:

- *Going on*: same attempt, files, session and unsent messages. 5 in a row, after 1, 5, 15, 30 and 60 minutes; back to zero after a normal turn. Quota waits: at least 5 minutes, doubled up to 6 hours; after 4 without a finished turn the owner is asked. If a session fails to load twice, it goes on without it.
- *Starting clean*: `retry: n` ("running it again is fine"), and for scripts `replay_safe: true`, which also allows it after `lost` (2 times if `retry` isn't set). An agent that is `lost` never starts again by itself.

**Resume** is a new attempt in a new epoch with the old files and session; unsent messages and, after `lost`, open questions move to it. If an ending closed a question, or a permission request was lost, the message says so: "What you had asked was closed without an answer. Ask again if you still need it." That stays due until a turn that got it has ended. **Restart** takes fresh files. Both start the work limit and the times at zero.

**Checkpoint.** The CLI saves its session, the shim exits, the collector stores the hash. A session is loaded only if it contains everything our record shows: every ended turn, every `handed` message, the last call with its result. A cut-off session file loads **without an error** in Claude and Codex (M0), so this is always checked. After each turn a helper with the agent's user syncs the session and looks for the message id and the turn's end, up to 30 seconds. Saving takes at most 2 minutes. A session has one writer.

**Without a session** the agent gets our record in a new conversation: always the prompt, everything the owner wrote, the list in doubt and one line per tool call; then results and its own texts, shortened from the oldest, within a budget per model. The full masked record is a read-only file. If even the minimum doesn't fit, the owner is asked.

**Permissions** are answered only in the live container that asked. If its CLI hasn't taken the decision after 2 minutes, the execution is stopped: `lost`. If a CLI limits how long it waits, the shim denies with "Not decided yet. End your turn" and the owner's later yes becomes "you may ask again now".

**Work limit.** The shim counts, also while the server is down. At the limit, running calls may end; extra calls aren't refused, since Codex then cancels the others (M0). An agent that starts 25 more calls, or any call and 2 minutes pass, is interrupted and its processes ended. Until M2b the container stays open. A CLI that doesn't report its calls has only `timeout`.

**Approval steps** have no container. Answer, result and next job are one transaction; the button carries the approval's id and what was shown is stored with its hash. Rejected (without `on_reject: continue`) or expired (without `on_expire: continue`): `failed`, and nothing tolerates that; Restart asks again. An expiry that continues returns `answer: expired` with no actor and closes the approval as expired.

**The main agent** isn't a step: a turn that fails is marked failed, its message is never sent again by itself, and the next message starts the next turn. Only one that the agent surely never got (the whole spool has no `turn_began` for it) waits again after a crash, or becomes "not sent" after a Stop. Only its turns can be cancelled. Each message keeps the agent, model and effort it was sent with; one whose model isn't offered any more becomes "not sent" and says so. The same agent keeps its session with another model; another agent gets the record of the conversation. "Send now" ends the running turn and goes before the messages that wait, in one transaction.

**Requests per attempt:** 20 open and 200 in all, questions and suggested lessons together. Notifications of a step: one per minute at most.

**Time limits**

| What | Limit | Then |
|---|---|---|
| `timeout` of a step | 2 hours | `failed: timeout`. Works without the server: the runner ends scripts, the shim agents. For an agent only turns count, not while only a permission is open. It belongs to the attempt |
| Sign of life of the shim | 5 minutes | The runner stops the execution: `lost` |
| A due message not taken by a live container | 5 minutes | Stopped; goes on if it was never `handed` and no turn was active, otherwise `lost` |
| `interaction.timeout`, every wait | 7 days | `failed`, or as `on_timeout` says; it runs on across repeated quota waits |
| Checkout, source check | 15 minutes | Twice more, then the start request fails visibly |
| `prepare_image` | 30 minutes | Fails visibly |
| Question to a CLI | 1 minute | The stored answer stays, with its time |
| Account check | 2 minutes | Before a step: "doesn't work". After it: the login is blocked until a new sign-in |
| Collector, copier, cleaner, address reader | 30 minutes | Twice more, then the owner tries again or gives up the files |
| Turn of the main agent | 30 minutes | Cancelled, counts as failed; the next message waits until it is quiet |

## 4. Files, results and the order of steps

[files.model.ts](model/files.model.ts), [group.model.ts](model/group.model.ts) and [run.model.ts](model/run.model.ts) have the rules; this is what they can't show.

- **Copies.** A generation is a complete workspace or a layer with a reference to its input. An attempt mounts those layers read-only below its private upper and work directories. If Docker cannot make the writable overlay, the runner uses a private copy with `cp --reflink=auto` and shares unchanged files with a complete input.
- **Read-only steps.** `workspace: read_only` mounts the current input read-only. The step can return outputs and artifacts and the current generation stays in place. The explainer also mounts its checkout read-only.
- **Saving an overlay.** After Docker unmounts it, the runner syncs the changed files and directories and publishes the upper and its reference by rename. Siblings and read-only steps mount the merged view. Resume stacks a fresh upper on the saved attempt. Size and entry counts carry forward, and an overlong stack is joined above the complete workspace using hard links where possible. A deleted layer stays on disk until its last dependent goes away.
- **Safe on disk** means: every file, every folder and the folder above are synced. The runner notes "ended" together with "files safe". **If the machine restarts before that note, the step is `lost`, also with exit code 0**, because its files may have been cut short (found by the model). Files kept for Resume are synced before Resume is offered.
- **Publishing**: a transaction notes attempt and generation, the folder is renamed, both parent folders are synced, and one transaction saves result, output, pointer, pins and next job. After a crash the note says where to look, and the syncs are repeated. Artifacts and outputs kept as files are synced the same way. If one can't be written after three tries, the folder is moved back and the step is `failed`.
- **Restart** (also Resume and changing the agent) raises the epoch of the step and of all that depend on it. It is saved as a request, waits for publishing to end, and counts once the runner has confirmed. **The button names every later step that has started or may have**; the tap allows exactly those to run once more, and there is no second question. If a launch was saved after the page was shown, the button's version is old and it is refused, so nobody allows something unseen. Parallel siblings aren't touched. **A Stop that cancels a Restart keeps the result and holds the run**, also when the next step was ready but hadn't started, so that Resume is offered (found by the model).
- **A step that ran during a power cut is `lost`**, whichever step it is, and starts again only by the owner's tap or `replay_safe`. **A step that was told to stop isn't tried again**, also if it ends with an error by itself just then.
- **Pins** protect a folder while anything may still need it: a queued or live execution, a sibling mount, a checkpoint, publishing, Resume or Restart. Kept copies of `failed`, `stopped` and `lost` attempts: 14 days. The transaction that removes a pin also removes the button that needed it, before anything is deleted.
  The signed-in owner can release saved Resume and Restart files early for one finished run or all finished runs with no active or unclear steps. Normal cleanup still protects shared files, and recorded agent text is kept for 14 days after the run ends.
- **Parallel steps.** The next step gets the group's input files and each sibling's copy read-only in `/siblings/<id>` (a tolerated failed one too, named in `RUNVO_FAILED_SIBLINGS`; not one passed by "Continue anyway"). One sibling may set `publish: true`; if it fails or is skipped, the input files stay. `workspace: none`: only `output` values. `${{ steps.<id>.status }}` is `succeeded`, `failed` or `lost`; the output of a failed step is empty.
- **`when`** is decided once per epoch, in the transaction that would create the job (for a group: one row for all members), and stored with the values it saw. `skipped` counts as success and publishes nothing. A line about a step that was skipped, or tolerated after failing, never matches, also with `not`. A missing field of a step that succeeded ends the run `failed`, names that step and offers its Restart. Values are compared as exact JSON text, numbers and true/false.
- **Buttons** carry the version of the step that the page showed; an old one is refused. Stop is always accepted. "Continue anyway" isn't offered for a rejected or expired approval.
- **Checkout** runs in its own container, at the exact commit, with a read-only token that is given only for the server and repositories of its connection. Git follows no redirect to another host and leaves no credentials behind. In M1a: public repositories only, started by the owner, without a login.
- **Artifacts:** `$RUNVO_ARTIFACTS`, 500 MB per step, 30 days.
- **Retention:** one transaction notes that something is removed, only then it is deleted.

## 5. Agent container layout

Each installed CLI has its own image and volume, `agent-home-<cli>`. Execution containers mount the volume **by subpath**, never whole. A login or resume belongs to the CLI that created it. Runner journal rows written before CLI names were recorded belong to Claude.

| Subpath | Mounted | In |
|---|---|---|
| `steps/login-1/<random id>/` (each sign-in has its own random id) | The CLI's config folder; only login data may live here | Steps using that slot |
| `steps/private/<attempt>/…` | Over writable subfolders named for the CLI in `AGENT_HOMES`, including nested paths | That attempt; Resume hands it over |
| `steps/empty/` | Empty and read-only over settings folders named in `AGENT_HOMES` | The CLI using that home |
| `main/login/<random id>/` | Config folder with its own login | Main agent, normal conversations |
| `main/closed/<random id>/` | The same, another login of its own | Closed conversations |
| `main/tools/<tool>/<random id>/` (volume `tool-logins`) | Its own `gh` and `glab` logins | Main agent, normal conversations |
| `main/private/<conversation>/…` | Like a step's private folders; `attachments/` is mounted read-only | That conversation |

`agent-shared` is a copy the app writes from its own files and can rebuild: `skills/`, `memories/global/`, `memories/projects/<this project>/`, read-only by subpath.
*Tested:* read-only files mounted inside the writable folder can't be written, renamed or replaced, while a login still renews itself. Mounting only the login *file* fails.

**Settings come only from us.** Read-only files and directories cover known settings paths, including ones that do not exist yet. Nothing from the user, project or workspace is loaded, since a repository can contain hooks and permission rules.

- **Claude:** `/etc/claude-code/managed-settings.json` with `allowManagedHooksOnly`, `allowManagedPermissionRulesOnly`, `allowManagedMcpServersOnly`, `allowManagedModsOnly`, `strictPluginOnlyCustomization`, no marketplaces, auto memory off; **and** an empty `--setting-sources` with `--strict-mcp-config` at every start and resume (M0: both are needed). Our skills are in `/etc/claude-code/.claude/skills`. A repository's `CLAUDE.md` is passed as text in trusted runs. A failed turn says `subtype: "success"`: use `is_error` and `api_error_status`.
- **Codex:** every project is untrusted; `features.plugins` and `features.apps` off. Without commands or files: `environments: []` at `thread/start` and every `turn/start`. Failed turns: `turn.status` and `codexErrorInfo`.
- **agy** starts in an empty read-only folder owned by root, never in the project or with it as additional folder, because it runs that folder's hooks (M0). The prompt gives the project's path and the text of `AGENTS.md`/`GEMINI.md`, read by a helper with user 1000: regular files, 64 KB at most. A refused permission ends its turn (M0), so the message "The owner refused that permission. Continue without it." is due. `~/.gemini/config` is mounted empty and read-only.
- Any other CLI must reach the same, or it fails M0.
- Importing a skill refuses `allowed-tools`, hooks and commands that run while it loads.

**Knowledge tools** go from the shim to the server. `search_knowledge`, `read_knowledge` and `ask_history` see only the step's project, global lessons and that project's history; after 10 seconds without an answer: "not available now, go on without it". Answers are limited in size, marked as data, and never raw logs. Every suggesting call has an id, so a repeated one suggests once. What a step was given is stored with the attempt. Lessons live in `app.db`; the files hold approved ones only. A suggestion with a known secret or token shape is refused.

**Logins and slots.** For each CLI, M0 lists what else its login folder holds; settings must make it harmless.

| Mode | When |
|---|---|
| Shared (`login-1` for all) | Only login data or proven harmless content, **and** the refresh test passed, **and** the provider doesn't advise against it |
| Per slot (up to 4 logins) | Everything else, one sign-in per slot. Codex always, by OpenAI's advice |

A slot's folder is cleaned after each step and is free only when the cleaner has succeeded for exactly that folder; otherwise it stays taken until a cleaning or a new sign-in. A shared folder is never cleaned in place. A main agent on a per-slot CLI answers one conversation at a time.

*Accepted:* a step can read, misuse or replace the login it runs with, and login data can carry something to later steps of that slot.

**Login compromised**, and revoking any secret, connection or tool login: switch it off in `app.db` and end its sign-ins; `block` **every** version still in use; stop the executions that have one; once quiet, tell the owner where to revoke it, clear its folders, sign in again.

### 5.1 Tools inside steps

- **Tool:** an image with one folder `/tools`, mounted read-only at `/opt/runvo/tools/<name>` as a Docker image mount and put on `PATH` (after the image's own folders for agents, before them for scripts). Approved by digest, fetched by `prepare_image`, static programs. Needs Docker's containerd image store; `./setup` checks. *Tested.*
- **Login:** `tool-logins/<login id>/<random id>/`, found through `GH_CONFIG_DIR` and `GLAB_CONFIG_DIR`, stored as files. "Who am I" runs before each launch. If it fails or shows another account, the step waits and goes on by itself only with the same account.
- **Shared or one at a time:** after sign-in a helper reports only whether the login renews itself. If not: read-only, shared by any number of steps (*tested* with `gh`). If so (`glab` through the browser): writable, with one **lease** per folder. An attempt takes all its leases in one transaction or none, and gives them back when quiet, cleaned, and "who am I" still says the same account; otherwise the login is blocked, the owner is told, and the other account counts as used by agents too. Others wait without a slot; after 10 minutes the owner is told who holds it. A pasted GitLab token avoids this.
- After each step only the files M0 recorded are kept. For a tool the owner added nothing is removed, its page says so, and the owner says whether its login renews itself.
- Settings that run commands (`gh` aliases and extensions, `glab` aliases) are ours, empty and read-only.
- `git` over HTTPS uses the same login for that host. What a step pushes to a trusted repository counts as trusted code.
- **Footer:** a wrapper for `gh` and `glab` adds the approved footer as the last line of text it writes, with run and step id. It is a label, not a wall: `gh api` gets around it, and others can copy it, which only makes the app ignore their comment.
- **Accounts used by agents:** every tool login's account, the main agent's, the account the owner names for a secret for a GitHub or GitLab host (all of the owner's until named), and any the owner marks. PLAN 5.6 says what that means. It ends only when the owner says so.
- **Hosts** of the tool are added to the step's, except in "run as trusted", where the approval lists them. **Masking:** the known token shapes of GitHub and GitLab (`gho_`, `ghp_`, `github_pat_`, `glpat-` and others).

## 6. Container privileges

**Disk.** Docker can't limit a volume folder, so this is a guard, not a wall.

- Root filesystems are read-only. `/tmp`, home (`HOME` is `/home/agent`) and every `VOLUME` of the image are private folders of the execution, deleted as soon as it is quiet. An image whose `VOLUME` touches one of our mounts is refused.
- Size and file count are measured every 30 seconds (limit 20 GB or 2 million files), free space every second.
- **Low** (under 20 GB or 10%, whichever is smaller; inodes under 10%): no new steps or checkouts, files without pins go. The owner sees what uses the space and can delete any run's files.
- **Emergency** (under 5 GB or 3%, whichever is smaller; inodes under 3%): cancel pulls, checkouts and copies; stop the step that grows fastest; after 60 seconds without recovery stop all steps; then, only if it would help, remove kept copies of ended attempts, first the stopped step's, then the oldest, measuring in between. Resume goes in the transaction before the deletion. Copies that are an input, a sibling's result, a checkpoint or being published, and files of steps not over, are never removed.
- **Ballast:** 2 GB and 2,000 empty files that the runner may delete, since a full disk can't start a container (M0). If collecting fails even then: `failed: disk full`, result, log and copy lost.
- A log that can't be stored 10 minutes after that gets its first part and a "the rest is missing" record, for which room is set aside.
- Only the latest 3 failed attempts of a step in a run keep their copy.

**The databases own their space.** `app.db`, `runner.db` and their write-ahead logs have free room inside (256 MB and 64 MB) that is refilled and never given back; each is opened by one process with exclusive locking. Commits then work without a free block or inode (*tested* on ext4). Needs a filesystem that overwrites in place (ext4, XFS); otherwise `./setup` asks for a partition. Under a quarter free, the server takes no new work, and the runner admits only collectors, copiers, cleaners, Stops and deletions.

**Agent container:** all capabilities dropped except `SETUID`, `SETGID`, `KILL` (all three needed, *tested*), `no-new-privileges`, limits on CPU, memory and processes. The shim starts as root, opens its sockets, then starts the agent as user 1000 with no capabilities, no inherited descriptors, a clean environment and umask 022. Two sockets: **control** (shim and server) and **tools** (MCP, for the agent), which can create a question but never answer one.

**Script container:** user 1000, no capabilities, no shim, no agent volumes.

**Main agent:** a container like a step's, with its private folder as workspace. Its own tools are allowed there; what it may do to the app is decided by the server (PLAN 6). The kind of conversation is fixed when it is created and decides its template and network. The server knows the author of every stored text: anything by somebody untrusted, titles, branch names and errors included, is replaced by a placeholder in a normal conversation, and a forwarded message or summary keeps the mark.

**Attachments of the chat:** the owner's browser announces a file (`chat.upload`) and sends its bytes with `PUT /api/chat/files/<id>`; only a signed-in owner may, never a key. `GET` on the same address shows PNG, JPEG, GIF and WebP, decided by their first bytes, and gives everything else only as a download; always with `nosniff` and a sandbox. A message takes its files in the transaction that saves it. Before its turn begins, the server hands them to the runner piece by piece (`attach`, 2 MB each, repeatable). The runner checks each hash and then shows them all at once, read-only, as `attachments/<message>/<safe name>`. If that fails, the turn doesn't begin and the message says why. Files are marked first and deleted later, in the agent's folder before our own, and the row last.

**Chat text is a way out:** link previews are off in every message we send, links are shown in full, and invisible characters are made visible.

## 7. Network

- **One Docker network per execution**, internal, `gateway_mode_ipv4=isolated`, no IPv6, holding only the step and the proxy, with a small subnet from a reserved range. *Tested:* without isolated mode a container reached the host.
- A step with hosts gets the proxy's address as `http_proxy`, `https_proxy` and `no_proxy`, in both spellings; a script also gets `NODE_USE_ENV_PROXY`, without which Node ignores them. Programs that ignore these names have no network.
- The proxy knows an execution by the network it calls from. Rules belong to the network's id, must be confirmed before the `start`, and are removed before the subnet is released. An unknown network gets nothing. After a restart of the proxy the runner attaches it again and resends the rules.
- It goes out over IPv4 only, resolves each name itself and **connects to exactly the address it checked**, for every connection and redirect. Only TLS on 443 unless the owner allowed another port, and the name in the TLS greeting must be the one asked for; none or an encrypted one is refused for hosts on a list. It logs host, bytes and decision.
- Only public unicast addresses. Exceptions the owner named hold for that pipeline and for trusted runs, or as an approval lists them; the address of a Git server at home is approved with its connection.
- **The machine's own addresses are blocked**, public ones too: read every 10 minutes by a helper on the host's network, and from `tailscale netcheck`. If reading fails the last list counts; without one, or older than a day, no step starts. If the outside address can't be found, the owner enters it.
- Trusted runs: any public host, or the pipeline's list. Untrusted runs and "run as trusted": only listed hosts. An agent can always reach **its own CLI's provider hosts** (recorded in M0).
- A provider's own web search goes around the proxy: it is off in "run as trusted" and wherever a pipeline has its own list. A CLI that can't switch it off (agy) is refused there.
- *Limit:* any allowed host can be used to send data out, and a large shared service can lead to its other sites. The editor says so.

## 8. Logs and activity

- One append-only file per execution: `sequence, time, type, parent, data, checksum`. The file, the number beside it and the spool are created and synced before the execution starts. A broken last record is cut off. The SQLite index can be rebuilt from it.
- The position is saved in the transaction that also saves what follows from the record, and only after the file is synced. After a crash the file is cut back to the position. Only then the shim deletes its spool.
- **A second witness:** the number of confirmed records is also written beside the log. If `app.db` is behind that number at a start, it is an old copy: nothing is cut off, and the app locks. If it is ahead, the number is corrected.
- **Script output** comes from Docker's log (`json-file`, driver and limits set on each container: two files, together twice the step's limit). The position is the number of records read, so clocks and equal lines don't matter. The script runs as `sh -e -c`, at most 100 KB, with the image's own entrypoint and health check off, after a first line that prints a marker with the execution id to **both** output streams, since Docker may record either one first. `prepare_image` refuses images without `sh`.
- If the first record isn't that marker with the time noted at first reading, or Docker holds a full file, the log may have been rotated: `log_limit`.
- **Gaps.** Lines Docker couldn't store on a full disk are lost without a trace. An execution that ran while no block or inode was free, or while Docker reported a log error, or across a power cut, gets a visible note. The result still counts. The page says "all lines Docker had", never "complete".
- **Limit:** 200 MB per step, for the spool too. Over it: stopped, a "truncated" record, `failed: log_limit`.
- **Secrets are masked before anything is written**, across chunks too; the saved position ends where masking has ended. Docker's log and the spool are unmasked: readable by root (the spool also by the server), never in a backup, deleted at clean-up. A replaced secret stays known to the masking until every execution that had it is stored.
- **Live view:** SSE with sequence numbers; a client too far behind gets `reset`. Without HTTPS a browser allows six connections to one address, so its tabs share one WebSocket on the same path, held by a shared worker: the same events and numbers, one line for each tab.

## 9. M0 test matrix

It is in [TESTS.md](TESTS.md), with the platform tests.

## 10. Provider terms

Checked 2026-12-25. Each provider has an off switch. This is for one person's own use on their own machine; offering the app to others
needs a new check, as does the company version (PLAN 15).

| Provider | What it says | What we do |
|---|---|---|
| [Anthropic](https://code.claude.com/docs/en/legal-and-compliance) | A user may sign in to the unmodified Claude Code binary with their subscription. Developers may not collect, store or intermediate credentials, and those building on the Agent SDK should use API keys. Limits assume ordinary, individual use | Default driver runs the official `claude` binary with stream-json, not the SDK adapter. The binary does its own sign-in; the app never reads the token |
| [OpenAI](https://learn.chatgpt.com/docs/auth/ci-cd-auth) | For CI: one `auth.json` per runner or serialized stream, not shared by concurrent jobs. Recommends API keys for automation | Owner chose subscriptions. Shared login only if M0 passes; otherwise one login per slot |
| [Google Antigravity](https://antigravity.google/terms) | Wrapping the unmodified harness, including over ACP, and headless use are allowed. Using its OAuth tokens in other software is not | Run `agy` itself, never its token |
| OpenCode, pi | Depends on the provider configured in each | Shown at sign-in; the owner confirms |

## 11. Keys, backup, restore and updates

**Keys.** The server makes a master key in its own small volume; every secret has a data key encrypted with it. Onboarding makes a **recovery key pair**: the owner saves the private half, shown once; `app.db` keeps the public half and the master key encrypted to it. Rotating the master key: write the new one beside the old, re-encrypt everything in one transaction, read one back, delete the old one; the database says which is current.

**Files** (skills, memories, artifacts, outputs, ended logs) never change; `app.db` names each by hash or id.

**A backup** is one file: a snapshot of `app.db` first, then the files it names and masked logs, of a log still being written exactly up to the position in the snapshot. Nothing it names is deleted meanwhile. Never in it: logins, workspaces, sessions, the master key, `runner.db`, Docker logs, spools. A manifest of all hashes ends it, **sealed** with a key derived from the recovery key; that derived key lies only in the key volume. A restore refuses a wrong seal; without the recovery key it says that nobody can tell, and asks. Automatic backups need a confirmed recovery key.

### 11.1 Restore

**It never changes an installation, it always makes a new one**: `./setup --from <backup>` makes new, empty volumes and a new id, checks the manifest and fills them. If anything fails, the new one is deleted. The new `app.db` keeps the ids of all its originals.

**It brings back what you have, not what was running.** Before the first start, in one transaction:

1. The master key is recovered with the recovery key. Without it a new one is made, secrets are marked "enter again" and the old recovery key pair is removed.
2. Runs that weren't finished become `interrupted`, a final state without Resume; the owner can start them as new runs. Finished ones offer only "new run".
3. Everything given out before is invalid: jobs, deliveries, approvals, links, pairing codes, all sign-ins. Secrets and connections come back **switched off**; one page lists them to keep, replace or remove. Conversations continue in new sessions; unfinished turns are marked "interrupted" and never carried out.
4. The installation is `standby`: triggers, schedules, mail, chat, notifications, Funnel and automatic backups are off, can't be switched on, and `/hooks/*` and `/answer/*` are refused (except in step 6).

**Going live** is a separate button. The owner confirms that the original is off for good. It refuses if a container with the original's id runs or is `created` here, or another copy is live. A live installation holds a **claim**: a container that is never started, named `runvo-live-<id of the first original>`, which Docker gives only once. `./setup stop <id>` fences everything, waits until all is proven quiet, then gives the claim back. Then:

5. Mail and all deliveries since the backup are read, also those the original had answered, as far back as the provider keeps them (GitHub 3 days, GitLab 7 if its full log is on), once more after the address was changed; times without a complete history are shown. Every event without a run is **held, whatever its date**.
6. GitHub's and GitLab's webhooks get the new address, by API or by hand, and are tested from outside. From here on, correctly signed deliveries are accepted, saved and **held**; none starts a run.
7. HTTP triggers get a new address and token.
8. Missed schedules are listed, never run by themselves.
9. **One last transaction** switches on what had been on at the backup, as confirmed by the owner, and sets each schedule to its next time. Chat commands sent before it are shown, never carried out. Before it nothing starts a run; after a crash, going live continues.

### 11.2 The lock

The app locks itself when its parts don't belong together: a missing database, or an id that differs or is missing; `app.db` behind the number beside a log (section 8); or, after reading `app.db` again, a launch the runner knows as cleaned up, a start key of another run, or work of a replaced epoch.

Locked: the server saves it (never into a volume that failed the id check), sends `lock`, and every execution is stopped; no triggers, launches or answers, also after a restart. The owner can look at everything and **make a backup**, also create a recovery key for it if the master key is intact. If `app.db` belongs to another installation, only what is wrong is shown. **The one way out is a restore into a new installation**; until M1b has backups, a new empty one.

It is a safety net, not a proof: an old copy put back by hand within moments of a crash isn't noticed.

### 11.3 Updates

The current step is stored in both databases; a crash continues it. An update without a database change needs only 1, 2 and 5.

1. **Update mode** goes through the runner's queue like a Stop and fences every unsent start. Only collectors, copiers, cleaners, the account check after a step and the address reader still start.
2. **Empty the house:** nothing may be alive or wait for collecting or clean-up; the owner waits or stops it. Then the runner starts nothing at all.
3. **Maintenance and backup:** the server restarts with nothing but the update page; everything else gets "503, try again later". Then the backup, which needs a confirmed recovery key. Until here the owner can cancel. Afterwards it catches up as after any time off; the owner is told when Slack wasn't listened to.
4. **Change the databases,** one transaction each, `runner.db` first and only by adding what the previous version can ignore (a test launches a step with the old version after a cancelled update). The change of `app.db` stores the version it needs and is **the point of no return**: `./start` then runs only that version or newer, and going back means restoring the backup.
5. **The new version** checks both, ends update mode and leaves maintenance.

## 12. Other places to run

Only 12.1 binds v1. The rest is what C1 to C3 start from; it is designed in full, and reviewed, when each begins.

### 12.1 The backend interface in v1

- **Requests:** those of the table in section 1, plus `connect_shim`, `read_spool`, `read_log` and `open_terminal`. One Zod schema is the only list of their fields. Docker implements the four with the folders of section 1.1 and Docker's log.
- **Facts it reports about an execution:** admitted or refused; *never started* (and why: refused, given up, fenced), *possibly started*, *running*, or *over*; when over, how: *success*, *failure*, or *unknown* (nothing trustworthy says how, for example around a restart of Docker), whether it had ended before our signal, and the runner's own recorded reason for ending it, if any (`log_limit`, disk, `timeout`, no sign of life), which wins over a success; result, log and spool complete up to a record, or lost. The engine uses only these; the raw exit code is shown but decides nothing by itself. Socket folders, renames, capabilities, subpaths, log rotation, disk pressure and the machine's own addresses are the backend's business.
- A test fails the build if `core`, the engine or the migrations of `app.db` import the Docker backend. There is no generic transport and no list of capabilities in v1.
- **What every backend must promise,** whatever the platform does:

| Promise | How it is reached |
|---|---|
| At most one start per launch | Docker: one `start` per container. Elsewhere: a **grant**, given once per execution and epoch, to the first instance that asks, in one transaction, before any code of the user runs. A grant with an uncertain reply counts as "possibly started" |
| Stop is a fence | After it, no further start is sent and no grant given. One sent before may still take effect, so the execution counts as possibly running until it is proven quiet |
| Quiet is proven, never assumed | The runtime says the process ended, or the infrastructure confirms that the machine is gone. For Docker on this machine, its own answer that a journaled container id doesn't exist is such proof (section 1, rule 4). A lost connection, a timeout or an object missing from a list proves nothing |
| Files, spool and logs are collected first | Before a workspace, session or machine is given up. A loss is recorded for each of them by itself: a missing log is reported apart from how the process ended, and section 3 decides what that means for the result; a missing session means going on from our record, and only a missing workspace withdraws Resume, in the same transaction |
| Only the hosts that section 7 allows this execution; the agent can't reach the shim | Checked from inside, and closed if the check fails |

