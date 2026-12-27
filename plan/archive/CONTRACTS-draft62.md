# Harnessnitor: technical contracts

Companion to [PLAN.md](PLAN.md). These are the rules the code and its tests must follow. "Tested" means tried on this machine on
2026-12-25 (Docker 29.10.1, Bun 1.3.5) in throwaway containers. Everything else is a design that M0 or M1 must prove.

## 0. Who decides

Where two parts could act at the same moment, exactly one of them decides, and the other follows its recorded answer.

| Question | Decided by | How the other side learns |
|---|---|---|
| State of runs, steps, questions, approvals | Server, in one `app.db` transaction | - |
| May this container still start? | Runner, in one `runner.db` transaction | Its reply. A Stop or Restart counts only after the runner has confirmed it |
| Which came first, the next message or the checkpoint? | Shim, which handles commands one at a time | Its reply, also after a reconnect |
| When does a waiting step wake up? | Server, by calculating the step's state (section 3) after every event | The job's id is the checkpoint's id, so it can't happen twice |
| Is this code trusted? | Server, from its own list and its own check | - |

## 1. Runner protocol

In v1 there is one worker: the runner beside the app. "The runner", its journal, a confirmed epoch, the lock and update mode always mean *the worker that holds the execution*.

The runner is the only process with the Docker socket. It has its own small journal, `runner.db` (SQLite, `synchronous=FULL`),
because Docker's state alone can't tell "never asked" from "asked, no reply".

**Identity.** Every container belongs to one *execution*: `(owner, generation)`, where the owner is an attempt, run, start request, conversation, login slot, another execution or the runner itself (see
the table of kinds). Every id in the system is random (UUIDv7), so ids never repeat, not even after a restore. Name `hn-<execution id>`, never reused.
**Everything in Docker belongs to one installation.** A setup command, run once before the first start, creates a random **installation id** and writes it to a file outside all volumes, next to the compose file.
The id is part of the compose project's name, so `docker compose up` in one folder can never replace the services of another. Development and
production have different ids. `./setup` and the start script `./start` refuse if a project with this id already runs from another folder. (Calling `docker compose up` directly in a copied folder would replace the
original's services by the same ones, on the same volumes; nothing runs twice.) The id is in the name of every volume (data, keys, journal, workspaces, `harness-run`, `agent-shared`, `tool-logins` and each `agent-home-<cli>`; names in this document leave it
out), in a marker file inside each volume, and on the label of every container and network the runner creates. The rules:

- Server and runner compare the id with the marker of every volume they mount. If one differs or is missing, they start **locked** (section 11.2): the runner only stops this installation's executions, and the server only shows pages and makes backups. Only `./setup` writes markers, and only into empty volumes; an update that brings new volumes runs it too.
- Each holds an exclusive file lock on its own volume (data, journal) for as long as it runs, and doesn't start without it. So a copied folder with the same id can't run beside the original on the same Docker.
- The compose file puts the id on the services too (server, runner, proxies, Tailscale), with `role=service`; what the runner creates has `role=execution`. The runner starts, changes, stops and removes only containers and networks with
  its own id **and** `role=execution`, so no sweep or mass stop can hit a service or another installation. The one exception: it connects this installation's own proxy to the networks it creates, and disconnects it. It may *list* the ids and roles of everything with our label (`list_installations`); going live after a restore uses that to see an
  original that is still up, even if it's idle.
- The id never changes, and a backup is always restored into an installation with a new id (section 11). Development, production and restored copies can share one Docker without ever sharing files or logins.

Restart policy of executions is always `no`. After creation, everything uses the immutable container id.

**Requests** carry an operation id and are idempotent:

| Request | Purpose |
|---|---|
| `launch`, `stop`, `raise_epoch`, `block`, `lock` | Steps and other executions. `lock` is for the whole installation (section 11.2) and can't be undone: after it the runner starts nothing, also after a restart, except collectors. `block` names a version of a login, secret or connection that may not be used any more (section 5); every launch names the versions it uses, checkouts and source checks too. A `launch` also carries the **start key**, see below |
| `inspect`, `list`, `tail`, `usage`, `list_installations` | Read only |
| `prepare_image` | Pulls an image, resolves its name to a digest (of the list for all processor types, where there is one) and reports its declared volumes and user. Runs outside the queue |
| `set_allowed_images` | The full list of approved digests, sent at every connection and change |
| `collect`, `copy`, `publish` | Files, through the containers in the table of kinds |
| `delete_files` | Done by the runner itself, without a container (below) |
| `auth_session`, `clean_login`, `use_login` | Logins. `use_login` names the folder that a slot uses from now on. It passes through the queue of section 1 like a Stop: later launches that name an older folder are refused, executions that already use it go on |
| `cleanup` | After results are saved |
| `update_mode` | Section 11.3 |

The step's epoch (section 4) is checked **only for `launch` and `publish`**. All other requests name exact execution ids and work for old epochs too; otherwise the logs of a replaced execution could never be saved.

**Start key.** The server gives every start request one key when it saves it, for the whole run. The key is unique in both databases and kept for good in both, so a second run with the same key can't exist. **Every** launch of the run carries it together with the run's id, and the runner refuses any launch whose start key belongs to another run.

| Started by | Key |
|---|---|
| Event with the sender's own id (GitHub `X-GitHub-Delivery`, GitLab `webhook-id`, or `Idempotency-Key` before GitLab 19, mail account + Gmail's own message id `X-GM-MSGID`, HTTP `Idempotency-Key`) | Trigger + that id. An event found through the API (PLAN 7) is only ever held, and is matched with deliveries in both directions; so an event can have two keys: the sender's id and this second one. **The transaction that creates a run claims both**, so whichever comes second finds the run instead of making another. **Something created** (issue, PR/MR, comment) matches by trigger, kind and object id alone, whatever was edited since. **Something changed** matches by the commit for pushes and by the update time otherwise; if that doesn't match but the same object already started a run from the held list, the delivery is held too, with a link to that run |
| HTTP request without an id | A new random id. Two such requests are always two runs, and the trigger's page says so |
| Schedule | Schedule + planned time |
| Chat, in the app too | A command such as `/run`: the id of the message, saved with its resolved inputs before anything else, so a second delivery uses the same values. A button: the button's id. The main agent: the message it is answering + pipeline + inputs, so one message can start several different runs |
| The app's pages | An id the page makes for each start, and replaces after a confirmed start or a changed input. A repeated click or a lost reply doesn't start twice |

**Pause.** The transaction that would create a run from a schedule, an event, a start by the main agent without a button, the learner or an automatic explanation, so for every start that no person tapped, reads the pause switches in that same transaction. If one applies, an event is marked `held` instead, keeping its start key. The same check is made **right after an event matched its trigger**, before any commit, source check or approval, so a paused app does no work for it; a held event that the owner starts goes on from there. An event counts as paused if a pause applied when it was **saved**, even if it is matched only later. An event already past that point is caught by the same check in the transaction that would open an approval for it, and in the one that creates the run. A schedule moves on without catching up. A due time counts as paused if a pause applied **at that time**, even if the app was off then or the pause has ended since: pauses are stored with their beginning and end, and every due time is compared with them when it is worked off. Paused comes before `run_once`. The end of a pause, by hand or by time, is one transaction per switch that also creates its one message; a second switch that is still on keeps holding. **Stop everything** is one transaction: it sets the pause and, for every run that isn't over, the owner's wish to stop, with a stop job for each execution. That covers **every** execution that works for the owner, also those without a run: source checks, account checks, sign-ins. Only collecting and cleaning go on. Start requests that have no run yet, also those waiting for an approval, are cancelled in the same transaction, whoever made them; their jobs check that before they create anything. Such a run shows "stopping", and becomes `stopped` and gives back its `concurrency` key only when all its executions are proven quiet (section 4). It also ends every turn of the main agent as failed, drops the messages waiting in its conversations and stops their containers; the owner's next message starts a new turn. A `launch` still on its way is either refused by that fence or was sent before it and is then stopped (section 1, rules 1 to 3). "Everything stopped" is shown only after every fence is confirmed and every execution is quiet. A start of the owner stores that it was made during a pause. The end time is
compared when it matters, not only by a timer, so a restart can't miss it. Starting a held event works out trust and commit again, as they are at that moment.

What the owner starts on purpose again is a new request with a new key: "run again", an interrupted run, or an event from the held list after a restore.

**A refusal isn't an outcome.** When the runner refuses a launch because of update mode, a changed login folder or a full disk, it stores nothing under the launch's key, and it doesn't count as a try. The server keeps the job and asks again later.

**Every launch is remembered.** A launch carries a fixed key: for steps run, step, epoch, attempt number, generation; for every other kind of container its owner from the table of kinds, and the generation. Epoch and start key go only with launches that belong to a step or a run. The runner keeps every key with its outcome for good, also after cleanup; it is one small row per launch.
A repeated launch therefore never starts anything: it returns the recorded outcome. If that outcome is "ended and cleaned up", or the start key belongs to **another run**, the server first reads `app.db` again, since the request may come from a worker that was delayed. If the database still
says that this work hasn't been done, then the two databases don't belong together, for example because somebody copied an old `app.db` back: **the app locks itself** (section 11). Together, these two rules cover first steps and later ones.

**The key fact:** creating a container runs nothing. Only `start` does. So a late `create` is harmless litter, and the rules protect `start`.

1. **One gate for everything that can start or forbid a start.** Sending a `start`, `stop`, `raise_epoch`, `block`, `lock` and entering update mode all pass through a
   single queue in the runner, one at a time. An entry holds the queue from its check, through its journal entry and the Docker call, until Docker replies or 10 seconds
   pass. So a fence of any scope is recorded either before a start is checked, which refuses it, or after it was sent, which then sees and stops it. A fence is
   confirmed to the server only after that. After a timeout the start counts as sent with no reply, and the table below applies. Slow work, such as copying
   files, creating containers or waiting for a process to end, happens outside the queue. For one owner the queue is never a bottleneck.
2. At most **one `start` is ever sent per container**, whatever happened to the reply.
3. **Stop is a fence.** It is written to the journal first and is permanent for that execution. It can always be written, also with a full disk (section 6). If the write fails anyway (a broken disk), the runner signals the container, doesn't confirm the Stop, and admits no launch at all any more. **After every connection the server first sends its lock, if there is one, and all Stops, epochs and blocks that aren't confirmed yet, and the runner admits launches only when it has recorded them**, so a restart of the runner can't forget one. No `create` or `start` is sent after it, and a
   container that appears later is removed, never adopted. A launch request that arrives after the fence is refused.
4. An execution is **quiet** only when no `start` was ever sent, or its container was inspected as exited, or its removal was confirmed (its id
   no longer exists, so a late `start` for that id fails).
5. Workspace, account slot and session stay reserved until the execution is quiet. While Docker can't be reached, nothing is released
   and nothing new starts.
6. The runner reconciles its journal with Docker before it accepts any request. **At every boot it first fences every execution whose `start` was never sent**; the server launches the next generation.
   So nothing created before a crash is started after it.

| Journal says | Docker shows | Action |
|---|---|---|
| Stop fence, no start sent | anything | Quiet at once. Remove the container if it exists or appears |
| Stop fence, start sent | running | SIGTERM, grace, SIGKILL, inspect |
| Stop fence, start sent | still `created` | Remove, confirm removal; the attempt ends by its recorded ending, marked "may have run" |
| create sent, no reply, no fence (runner still running) | anything | Give up this execution (fence it) and let the sweep remove what appears; the server may launch the next generation |
| no fence, start sent, no reply | started at least once | It ran. Follow it, or collect its result |
| no fence, start sent, no reply | still `created` after 30 s | **It may still run.** Fence, remove, confirm removal, then report `lost`, never "not started" |
| start sent, Docker answered with an error | not running, never started | Fence, remove; the attempt is `failed` with Docker's message |
| start sent | Docker answers that this container id doesn't exist | `lost`, and quiet |
| anything | Docker unavailable | Wait; change nothing |

**Networks** follow the same rules. The intent, a random network name and the subnet are journaled before the network is created. A network
that appears late carries our label, has no live execution, and is removed by the sweep. Its subnet returns to the pool only after Docker confirms the
network's removal, or after its name has been absent from two sweeps 10 minutes apart. Reusing one too early is still safe: Docker refuses overlapping
subnets, and the runner then takes another. An execution abandoned at this stage never had a container and is quiet.

Containers are always removed together with their anonymous volumes.

**Cleanup** runs from journaled jobs, once the execution is quiet and has a **final disposition** from the server: `saved` (result, output and logs are stored) or `dropped` (its epoch is no longer wanted; **its logs are stored to the last record**, its
result isn't used). If the rest of a log is gone for good, because its container no longer exists or its log can't be read, what there is gets stored with a visible "the rest is missing" record, and that counts as stored. Raising an epoch doesn't give a disposition: the server first saves the rest of the logs, then sends it. Then it removes container, network and subnet
reservation, then unreferenced workspace generations (section 4). A periodic sweep removes containers and networks that carry this
installation's id but that its journal doesn't know. Exited containers that the journal knows are kept until they have a disposition.

**Access.** The runner's unix socket is in a volume mounted only in the server and the runner, mode 0660 for their shared group, and the
runner checks the caller's user id. It accepts only images on its allowlist (our agent images by digest, plus script images by digest that the owner
approved: a pipeline with a new image shows its full, unresolved name and a "Fetch image" button; only that tap contacts the registry; then the digest is shown, and approving the pipeline approves it. A newer image under the same
name is a new approval), builds all mounts itself from ids, and never accepts a path, capability or Docker option from the server.

**Kinds of container.** All use the same journal and rules. Every kind is built from its own fixed template.

| Kind | Belongs to | User | Network | Mounts | May be repeated |
|---|---|---|---|---|---|
| Agent step | attempt | shim root, agent 1000 | proxy | own workspace, output, login slot, own private folders, shared (read-only), the tools it names with their logins (section 5.1) | no |
| Script step | attempt | 1000 | proxy | own workspace, output, the tools it names with their logins (section 5.1) | no |
| Main agent | conversation | shim root, agent 1000 | proxy: any public host or the owner's list; a closed conversation only its provider hosts (section 6) | current `main/login/…` (a closed conversation: `main/closed/…`), own `main/private/<conversation>/`, shared (read-only), in a normal conversation `gh` and `glab` with the main agent's own logins | no |
| Checkout and source check | start request or run | 1000 | proxy, that Git host only | an empty destination | yes |
| Collector, copier | execution, login slot | 1000 | none | one source read-only, one destination | yes |
| Login cleaner | login slot | 1000 | none | that login folder | yes |
| Address reader | runner | 1000 | the host's own, read only use, no mounts | none | yes |
| Question to a CLI (model list, account) | login slot | 1000 | proxy, its provider hosts only | that CLI's login as for a step, nothing else | yes |
| Account check ("who am I") | tool login | 1000 | proxy, that tool's hosts | the tool and that login (writable only if it renews itself, and then under its lease) | yes |
| Helper agent: explainer, learner | its own small run | shim root, agent 1000 | proxy, its provider hosts only | only its input (read-only) and output, the login slot | no |
| Sign-in | login slot, tool login | bridge root, CLI 1000 | proxy, sign-in hosts only | a new login folder; for a tool, the tool (read-only) | no |

All steps use user 1000, so files pass from one step to the next without ownership problems. Script images run as that user too; tools that need
root to install belong in the image. The runner itself runs as root in its container: it holds the Docker socket, which is equal to root anyway, and it must
create the folders below. The server runs as its own user id (2000), never root and never 1000; it
refuses to start otherwise.

**Reading what a step wrote.** Steps are hostile writers: a result can be a link to somewhere else, a pipe or a huge file. Outputs, artifacts,
saved sessions and workspaces are therefore read only by the collector or copier, only after the execution is quiet. These containers mount nothing but that step's files
and the destination, so a link can't lead to anything of value. The collector accepts regular files only, never follows links, and applies size limits while
reading. The copier keeps links as links. **Deleting and repairing access rights is done by the runner itself**, as root, with plain file calls that never follow a link and never leave the folder from the journal, only for executions proven quiet. *Tested in M0:* on a disk without a free file entry Docker can stop a container but not create one, so a container that deletes could never free the disk. Some tools make folders read-only, so before anything is copied or removed, the runner first gives the owner of the ended attempt's files access to every folder again. It never
touches a published generation. What still can't be read fails the step with the path. The server only ever opens the collected copies.

### 1.1 How the server reaches a step

The runner creates a folder per execution in the `harness-run` volume and mounts only that folder in the step. In v1 the server's Docker backend mounts the
volume; the engine asks the backend (section 12.1). The folder belongs to root, group `harness`, mode 2750; the shim's control socket and spool inside it have that group, so the
server can use and read them, also after a crash. The server's user is in that group; the
agent's user is not. The shim checks the server's user id and a random token that belongs to this execution, kept by the server so that it can
reconnect after a restart. No port is opened, and the step's network is
not involved. *Tested:* a socket on a shared volume works between containers without a network, and other user ids are refused. With these exact permissions and only the three privileges of section 6, the server connected and the agent could not.

### 1.2 Sign-in sessions

`auth_session(account slot)` starts a different kind of container: the CLI's image, a terminal, no workspace, no skills or memories, no control
tools, and network access to that provider's sign-in hosts only. A small terminal bridge in the image serves it over the folder of 1.1, and
the server relays it to the browser over a WebSocket (same Origin and session checks as every private action).

- Scoped to one account slot: `steps/login-<n>`, `main/login`, `main/closed`, or a tool login. It signs in to a **new folder**, so it never touches a login in use. The folder is empty, or, when adding another provider
  to a CLI that supports several (pi, OpenCode), starts as a copy of the slot's login, taken while no execution uses that slot; launches on the slot wait until the sign-in has ended. The same goes for renewing one of its providers. Such CLIs always use one login per slot. The copy is cleaned before it is used; if that fails, the folder starts empty and the page says that the other providers need a new
  sign-in too. When the CLI
  reports success, the app first checks which account it is (below). Only when it is the same one, or the owner has confirmed another, `use_login` makes the folder the current one, and new launches on that slot use it. If the owner rejects it, the new folder is removed and the old login stays as it was. After a switch, the old folder is removed when its last execution is quiet. If the folder a slot points
  to doesn't exist, the slot counts as "sign in again".
- **The same account.** Every attempt stores the account it was started with. A `launch` names the exact login folder (its random id) that the server checked for that account, and the runner mounts that folder and no other. If the slot has moved on to another folder in
the meantime, the runner refuses, and the server checks again. If the account is a different one, the step waits for the owner. After signing in, the app asks the CLI which account it is. If it isn't the one this slot had before, or the CLI can't say, the owner must confirm before anything uses it, and steps that were waiting don't go on by themselves. "Run as trusted" approvals name the
  exact login folder and the versions of the secrets, and must be given again if one is replaced, also by a new sign-in of the same account, since it can have more rights. A renewal inside the folder changes nothing.
- **It survives losing the browser.** Phones close connections when you switch to another tab to approve the sign-in. The terminal keeps running, and
  opening the page again reattaches and redraws the screen. It ends when the CLI finishes, the owner closes it, or after 15 minutes.
- One at a time per slot. Its content is never stored in logs.

## 2. Engine crash table

Each row is a test: kill the process at that point, restart, check the result. A milestone tests its rows with the features that exist by then, and again when later milestones add to them
(row 14, for example: scripts in M1a, schedules in M1b, agents in M2).

| # | Killed | At this point | Required result |
|---|---|---|---|
| 1 | server | after saving an event, before 202 | Sender retries; the unique key finds the event; one run (HTTP callers without an id excepted) |
| 2 | server | after 202, before the run exists | The dispatch job creates it |
| 3 | server | after the launch job commits, before the request | Job is retried with the same operation id |
| 4 | runner | before, during and after `create` | Section 1 table; at most one generation starts the script |
| 5 | runner | before, during and after `start` | Section 1 table; the script's marker file shows it ran at most once |
| 6 | server | step running | Reattach; no lost or repeated log records |
| 7 | server | container exited, result not saved | Collected from the kept container |
| 8 | server | output copied, transaction not committed | Copied again; next step starts once |
| 9 | either | during Stop, also when a script had just exited | Ends stopped, or with its real result if it finished first; next generation waits until quiet |
| 10 | server | answer saved, not forwarded; also when the turn ends at the same moment | Forwarded once; the step doesn't finish without it |
| 11 | shim | answer handed to the CLI, before and after its turn ended | The rules of "Delivery of a message" (section 3). After a cut-off turn it is never sent again without the owner, and each of the three choices works |
| 12 | either | during a checkpoint | Ends waiting or checkpointed, never both; the answer is not lost |
| 13 | Docker daemon | any step running | Steps reattached, or `lost`, also when Docker shows exit code 255 for them |
| 14 | machine | anything, including power loss just after a step succeeds | As 6 to 13; published files exist and are complete; schedules follow their missed-run rule |
| 15 | setup | during a restore, at any point | The new installation is deleted and made again; the original was never touched |
| 16 | either | during cleanup | Cleanup repeats; nothing still pinned is removed; no network or subnet leaks |
| 17 | either | Restart of a step while later steps and parallel siblings run | Old later results can't publish; siblings finish normally and count |
| 18 | either | reconnecting to a script's log after the host clock moved back; also killed after a short script has ended but before its log was read at all | No line lost or repeated |
| 19 | server | an older `app.db` copied over the current one by hand, as in section 11.2 | Nothing that already ran starts again; the app locks as soon as it tries |
| 20 | runner | before, during and after creating a network | No leaked network; subnet reused only as in section 1 |
| 21 | server | Restart while a paused worker still has an old launch to send | Arriving after the runner recorded the new epoch: refused. Arriving before: it starts, the Restart stops it, and the owner is asked before that step runs again. The same if its start got no reply and its container is gone |
| 22 | hostile step | output or artifact is a link, a pipe, a device or endless | Refused; nothing outside the step's files is ever read |
| 41 | shim | right after `ask_human` has returned | The question is in the Inbox once. A chat app may show it twice if the app crashed while sending; both copies lead to the same question |
| 42 | - | a CLI hangs at its start, while loading a session, or in a turn; a script never ends, a Git host doesn't answer | Its limit ends it, the owner is told, slot and `concurrency` key are free |
| 43 | server | a script has exited with 0 and its log is still being read | `collecting`, then `succeeded`; never started again |
| 44 | - | a parallel member with `continue_on_error` fails, also the one with `publish` | The next step runs once, with the status and the right files |
| 45 | server | while a result is published, before and after the rename; also when an artifact can't be written and publishing is taken back | The files exist in exactly one of the two places, are never cleaned up, and are published once, or are back in the attempt's place for Resume |
| 46 | shim | an idle container disappears while a question waits, also for a CLI whose sessions can't be searched | The step goes on waiting, and the answer wakes it once |
| 47 | - | a resumed container hangs or crashes while loading its session, after earlier outside effects of the step | The same attempt goes on, at last without the session; nothing is done again from the start |
| 48 | shim | a CLI starts a turn that no message asked for, as `finish` (M2a) or a checkpoint (M2b) comes | It waits for the end of that turn |
| 49 | server | an answer was `handed`, then server and container die before the server knew | Read from the spool; `lost`, and Resume asks the owner about that answer |
| 50 | server | down for hours while a permission waits | The wait doesn't use up the step's `timeout` |
| 51 | - | the last member of a group fails with `retry` and `continue_on_error` | The next step starts once, after the last try |
| 52 | server | Restart of a step exactly while its result is published | The next step doesn't start from the old result; if a launch was already on its way, as in row 21 |
| 53 | server | a permission was allowed, and the server dies before or after telling the shim | The CLI gets the decision exactly once |
| 54 | - | a CLI doesn't take a permission decision | `lost` after 2 minutes; an allowed action is shown as in doubt |
| 55 | shim | a turn has ended but never appears in the saved session, then a checkpoint | The step goes on from our record, not from the old session |
| 56 | - | a container vanishes with part of its log unread, then Restart, cleanup and an update | The gap is shown; cleanup and update finish |
| 57 | - | an answer or decision comes, and the waiting container hangs before taking it | Message: the step goes on in a new container, once. Permission: `lost` after 2 minutes |
| 58 | server | a backup while steps are writing logs, then a restore | Database and logs agree; nothing appears that the database doesn't know |
| 59 | machine | power fails in the middle of a turn, after a tool call and its result were recorded; then Resume | The agent is told about the call and every message of that turn, from the session or from our record |
| 60 | server | launches wait during a long update | They start afterwards; no try is used up |
| 61 | server | an older `app.db` is copied back while a step runs, so it is behind the number beside the log | Nothing is cut off; the app locks |
| 62 | - | a step fills the disk with temporary files while its log isn't stored yet | The temporary files go first; the rest of the log is stored, or marked as missing |
| 63 | - | a session is lost after hours of work | The step goes on from the shortened record |
| 64 | server | an approval step is answered from two channels at once; killed before and after saving | The first answer counts, the other gets "too late"; the next step starts once |
| 65 | server | while a `when` is decided, before and after saving | Decided once per epoch and stored with the next job; the step runs or is skipped, never both |
| 66 | server | "Continue anyway" and Restart of the same step at the same moment | One of them wins; the next step runs once. With a sibling stopped by `fail_fast`, the decision is kept and the page names the sibling, which still needs Resume |
| 67 | shim | the work limit is reached during a tool call, also while the server is down | The call ends first; then the step waits, and goes on once after the owner's tap. If the shim dies before `paused_work_limit` is on disk: `lost`; after it: the wait is restored |
| 68 | hostile step | its log tells the failure explainer to change or start something | Nothing changes; at most a wrong suggestion is shown. A secret the step wrote into its files never reaches the explainer |
| 69 | server | down while an agent calls `search_knowledge`, or killed in the middle | The agent goes on without it; the step doesn't become `lost` because of it |
| 70 | hostile text | a file tells an agent to save a harmful lesson | It waits for approval, or with automatic saving is only found by searching, marked "unconfirmed" with its source; it never appears in another project |
| 71 | - | a condition asks about a step that was skipped, or failed and was tolerated; and about a missing field of a step that succeeded | Skipped in the first two cases, also with `not`; failed in the last. The example of PLAN 4.5 succeeds when the review passes |
| 72 | - | *(removed: the app no longer pushes fixes itself)* | - |
| 73 | server | a pause is switched on or off exactly as a schedule is due, also when its end time passes while the app is down | The run is created before the pause, or not at all; after the end each schedule goes on with its next time, and one message is sent |
| 74 | server | events arrive during a pause, some twice; killed before and after the pause ends, and while the owner starts several held ones | Each event is held once and starts at most one run; none starts by itself |
| 75 | server | "Stop everything" while runs are being created, launched and queued, and during a turn of the main agent, killed at every point | The pause is on and every run that existed is marked, or neither. A start already sent may run until its stop; nothing starts after its fence, and the page doesn't say "stopped" before that |
| 76 | proxy | restarts during a normal and a closed conversation | Each gets exactly its own rules back; before that neither has a network |
| 77 | hostile text | a stranger's PR title, branch name or log asks the main agent to send something out | A normal conversation doesn't get the text of the event or run; a closed one has no internet, web search, `gh` or `glab`; it can't propose or start anything, also when the owner is asked to press a button |
| 78 | server | `/run review website` arrives twice, and the saved inputs change in between | One run, with the values of the first |
| 79 | - | a comment by the owner's account with a forged old date, written by a step | It waits for "I wrote this" |
| 23 | shim | a permission is waiting | The attempt is `lost`; after Resume the agent asks again; the old approval does nothing |
| 24 | server | the last wait ends just before the crash; also while the container is still closing, and just after | The step resumes exactly once, with every answer |
| 25 | proxy | killed or replaced while steps run or wait | No access until the runner has restored its rules; then steps continue |
| 26 | - | a step fills the last block or the last inode between two measurements | It is stopped, both databases still commit, results are collected once there is room |
| 27 | server | during an update: with launches waiting, during the drain, during a database change | Each database is either unchanged or fully changed; the app starts or says which version it needs |
| 28 | server | a cleaner is running when a step wants the same login | The step waits for the cleaner; the login survives |
| 29 | server | quota or sign-in wait of a step without any question ends | The agent gets "Continue."; the step doesn't finish early |
| 30 | runner | the login cleaner fails or is killed | The slot stays reserved until a cleaning succeeds or the owner signs in again |
| 31 | runner | `runner.db` is lost or has no installation id | Locked; every execution of this installation is stopped |
| 32 | - | a turn ends with a provider error, again and again | Retries, then `failed` with Resume; the slot is free |
| 33 | runner | killed while it stops a step with a full disk, before and after the signal, with Docker still running | The stop is finished after the restart |
| 34 | server | Restart while an old execution has just finished | The old result is dropped, its log is complete, its container and network are cleaned up |
| 35 | server | a permission or question expires, just as the owner answers, with `fail` and with `continue`; one of two questions expires | One of the two wins; with `fail` the attempt ends `failed` (tested without `retry` and `continue_on_error`: nothing after it starts); with `continue` the step wakes once, with every answer |
| 36 | - | a second installation on the same Docker starts, restores a backup, cleans up | The first one's containers, volumes and logins are untouched |
| 37 | - | an agent image, CLI or step that crashes at every start or in every turn; a CLI that always reports a used-up window | The limit of section 3 is reached, the owner is asked; the slot is free |
| 38 | server | Stop of a run just as a step completes; Resume of a tolerated failure, while a sibling runs and after followers have run | No next step after a Stop; followers run once per epoch, and again only after the owner was told |
| 39 | - | the installation folder is copied and started again on the same Docker | The second one doesn't start |
| 40 | server | a start from chat or a page is saved, but the confirmation is lost and it is sent again | One run |

`lost` retries by itself only for scripts with `replay_safe: true`.

## 3. Waiting and waking up

An agent works in **turns**: it gets a message, works, and ends its turn. Everything here follows from one choice: **a question never keeps a tool call open.**
`ask_human` first writes the question with its id to the shim's spool, synced to disk, and then returns at once with "Your question was sent. Finish what you can, then end your turn. The answer will come as the next message." So there is a single way to deliver
an answer, whether seconds or days later: as the next message.

A CLI's own question feature is switched off, or answered by the shim with "use ask_human".

| Waiting for | When | Container | Wakes when | Next message |
|---|---|---|---|---|
| **Permission** | During a turn; the CLI holds the request, which has no tool time limit | Stays until decided | The owner allows or denies | None; the CLI gets the decision and the turn goes on |
| **Question** | The turn has ended and answers are missing | Stays 10 minutes (setting), then checkpoint | **All** questions are settled: answered, or expired with `on_timeout: continue` | All answers, in the order asked |
| **The owner's decision** (Finish in an `interactive` step) | No turn is active | Like a question | The owner taps Finish or writes | What the owner wrote. Finish needs no message: with a live container it goes to the shim (below); otherwise, if no message is due, the server stores the Finish, and the row "Finished" applies: same checks, same publishing |
| **Sign-in** | The CLI reports an expired login | Checkpoint at once | The slot has a newer login for the same account, or for another one that the owner confirmed (section 1.2) and, in a "run as trusted" run, approved again; at once if it already has | "Continue." |
| **Quota** | The CLI reports a used-up window | Checkpoint at once | The reset time has passed, or the owner taps "Try now" (which ends the wait inside the same attempt) | "Continue." |
| **Work limit** | The attempt has made `max_tool_calls` tool calls | Checkpoint at once | The owner taps "Go on", which allows the same amount again | "Continue." |

If several apply, the step wakes when none is left, with one message that contains everything.

**Work limit.** The shim counts tool calls and writes the count to its spool, so it works without the server, and going on keeps the count.

1. When the limit is reached, calls that are running go on to their end, limited only by `timeout`; a call that waits for a permission waits for the owner as usual. Extra calls are neither held back nor refused, because in Codex that hides or cancels the running ones (M0).
2. As soon as every started call has its result, the shim interrupts the turn and writes `paused_work_limit`, with the message ids and calls, to its spool, synced to disk.
3. An agent that keeps starting calls before the last one ends never gives such a moment (M0: 24 calls with a limit of 10). So if it has started 25 further calls, or has started any further call and 2 minutes have passed since the limit (time with an open permission doesn't count, and while one is open the shim waits for it), the shim interrupts anyway and ends all processes of the agent user, since in Codex running commands go on after an interrupt (M0).
   Calls without a result are then in doubt.

It is a turn that ended early, like a used-up quota, not `cancelled`: there is no ending, and the table "When an agent may go on by itself" applies: with every result there, the owner is asked; with a call in doubt, the attempt is `lost`. **The record decides after a crash:** with it, the wait is restored; without it, the turn was cut off and the attempt is `lost`. "Go on" stores one grant with its own id, so tapping twice adds the amount once.
Until checkpoints exist (M2b), the container stays open. A CLI that doesn't report its tool calls has no work limit, and its page says that only `timeout` protects it. Resume and Restart start at zero.

**Cancelling a turn** exists only in the main agent's chat; a step is stopped as a whole. The turn is interrupted, then every process of the agent user is ended, and the CLI loads its session again for the next message.

**Approval steps** have no container, so the tables below don't apply. The attempt goes from `pending` to `waiting_input` when the step is due, in the transaction that opens the approval. The answer, the step's result and the next step's job are one transaction, the first valid answer wins, and there is nothing to deliver. What
was shown is stored with its hash; the button carries the approval's id, and an answer to an older one gets "too late". `interaction.timeout` closes it with reason `expired`. The same transaction that takes an answer compares it with the stored deadline: after it, the answer is "too late" and the expiry applies, even if the app was off at that moment and its timer hasn't run yet. This holds for every question, permission and approval. An expired approval, and a rejected one without `on_reject: continue`, ends `failed` in a way that no rule tolerates: not `retry`, not `continue_on_error`, not "continue anyway". Restarting it asks again. With `on_reject: continue` a tapped rejection ends it `succeeded` and its output is kept; an expired approval always ends `failed`. A Stop closes it. Raising the epoch replaces it, and it is asked again. After a restore it is interrupted like any unfinished run.

**Everything the agent is told is a stored message.** The first prompt, answers, "Continue.", the owner's Resume and a request to correct the output are all rows in one ordered list,
each with its own delivery state (below). A quota, sign-in or work-limit wait creates its "Continue." message in the transaction that opens the wait, where the table "When an agent may go on by itself" asks for one. For messages other than answers, an uncertain delivery needs no rule of its own: the turn
was then cut off, and the step is `lost` or continues with the next "Continue."

**Endings from outside.** A Stop, a used-up `timeout`, an expired wait that can't go on (sign-in, quota, work limit, Finish, or a question or permission with `on_timeout: fail`), `log_limit`, a disk stop and being **replaced** (its epoch was raised) are all recorded as an ending *before* the runner is told to stop the execution. (The runner decides disk and log stops itself, and the shim an agent's `timeout` and the limit of its spool, also while the server is down;
their own record of the reason counts as the ending, and the server copies it.) An ending is final: it closes all open requests of the step, and later
answers get "too late". Two things can race with it, and one transaction decides each: an answer or decision recorded first cancels an expiry; and a result that was complete before the stop arrived wins over it ("complete" means that the table below would already say "Finished"
without the ending, or that a script had exited by itself. For an agent the shim decides, since it handles Stop, messages and `finish` one at a time: if the last turn had ended normally and nothing was due when the Stop reached it, it writes "was finished", otherwise "stopped"; without a live shim its spool shows the same. For a script the runner looks at the container once more right before the signal and writes what it saw into its journal: "already ended", or "signal about to be sent". That is written once per execution; after a crash the runner follows what is written and sends an outstanding signal, it doesn't look again. In the first case the script's own exit counts; in the second it doesn't, whatever happens next: the attempt ends by its recorded ending (`stopped`, `failed: timeout` and so on), marked "may have finished". This also holds while its log is still being read; the log rules of section 8 still apply afterwards, so
`log_limit` always wins. A step with an open or expired request is never complete).
**With `on_timeout: continue`**, which is for questions and permissions only, the transaction that closes an expired question stores "No answer in time. Decide yourself." as its answer, so it is delivered and wakes the step like any other. An expired permission is stored as a denial and sent like a decision of the owner; it goes on blocking the step until the shim has confirmed it or
the container is gone. In both cases an answer that was stored first wins, and a later one gets "too late". Every other expired wait ends the step as `failed`, with Resume offered.
**After a Stop, a completed step is saved, but nothing follows from it**: every transaction that would create a next step, a retry or a going on first checks whether the owner has stopped the run **or this step**. A stopped step holds the barrier until the owner resumes or restarts it. If its result had won and was saved as a success, Resume makes no new attempt: once the run has its `concurrency` key again, one transaction clears the Stop and lets the barrier decide.
**An attempt that ended stays ended**, whether as `succeeded`, `stopped`, `failed`, `replaced` or `lost`. **Resume always makes a new attempt** in a new epoch: it takes over the old one's working copy and session, and starts with a Resume message. Everything the owner wrote that is `recorded` (never handed over, or returned to that state) moves to it as well, and after `lost` so do questions that are still open; they go on blocking the step. If an ending had closed questions, the Resume message says so, and the agent asks again if it still needs to. There are two
kinds of automatic try, and only the first can be on without a setting:

- **Going on**: the same attempt with a new execution, on the same files, session and unsent messages. Used after waits, for "Continue.", and when an execution ended while no turn was active and the due message had not been `handed`. It repeats nothing. If loading the session fails twice, the next try goes on as `checkpointed_without_session`.
- **Starting clean**: a new attempt in a new epoch with fresh files, like Restart. Only with `retry` or `replay_safe`.

- **If an answer was still uncertain** (`handed`, neither `applied` nor `settled`) or an allowed permission may have run, Resume first asks the owner what to do about it ("After a crash", below). An ending never hides that doubt.
- **Resume, Restart and switching to another agent always raise the epoch** of that step and of every step that depends on it, whether or not they have started. So an old result of the step stops counting at once, and what follows waits for the new one. If a later step had already started,
  the button says that it will run again.

**When a turn has ended**, the shim ends every process of the agent user that wasn't there when the turn began, except our own tool server, so nothing started with `&` works on while the step waits or the owner reads "paused". *Tested in M0* with Claude and Codex: the CLI works normally in the next turn. If one doesn't, it is loaded again from its session.

**When a turn is active:** from the moment the shim writes `handed`, **or sees any model or tool activity that no message started**, until it reports the end of the turn. Some CLIs can start working again by themselves, for example when a background command ends. So background tasks, monitors, timers and scheduled wake-ups are
switched off in every step CLI (for Claude, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` and `CLAUDE_CODE_DISABLE_CRON`), and if it happens anyway, the shim refuses a checkpoint or finish until that turn has ended. Turn ends are matched to message ids, so the end of such a turn never counts as the end of another. That report also says how the turn ended (normally, cancelled, sign-in, quota, error; `cancelled` always comes with an ending) and whether each message
was found in the session. If the container ends while a turn is active, the turn was **cut off**. Rows that speak of how a turn ended apply only after such a report or once the container is quiet.

**State is calculated, never set by hand.** After every event the server calculates it in one transaction. This table is for agent steps; the first row that fits counts:

| Facts | State |
|---|---|
| An **ending** is recorded, and no result was complete before it (see "Endings from outside"; if one was, the row "Finished" applies) | Once quiet: `stopped` for a Stop (including `fail_fast` and `cancel_previous`), `replaced` without Resume when its epoch was raised, `failed` with its reason for all others. No automatic retry after `stopped` or `replaced` |
| A launch was sent, its shim hasn't reported that it is ready, and the execution isn't over | `starting` |
| A turn is active and a permission is open | `waiting_input` |
| A turn is active | `running` |
| The last turn was cut off, or ended early (error, quota, sign-in, work limit) and the agent may not go on by itself (see below) | `lost`: the attempt has ended. If an answer was uncertain, Resume first asks what to do with it (below). Answers that arrive later are kept for the next attempt |
| The last turn ended with an error (for example, the provider is overloaded), and this error hasn't been dealt with yet | In one transaction: uses up one try of *going on* (5 in a row, below; `retry` has nothing to do with it), sets the time of the next one, and adds the message that the table "When an agent may go on by itself" asks for. With no try left: `failed`, with Resume offered |
| Any wait is open (question, sign-in, also of a tool before any launch, a tool login in use, quota, work limit, the owner's decision) | `waiting_input` |
| The next try has a time, and it hasn't come yet | `waiting_input`; the slot is free |
| The last execution ended without a checkpoint, no turn was active, and the message that was due was never `handed` (for example, the image or the CLI crashes or hangs at the start, or a waiting container hangs when the answer comes) | Try again within the limit below; then `failed`, with Resume offered |
| Any message is `recorded` | With a shim that is ready and idle: send them all as one command. Without a container: `pending`, while the step waits for a slot or is being prepared, at the first launch and at every later one |
| None of these, and the last turn ended normally | Finished: check the output. If it needs the one correction, add that request. Otherwise send `finish` to the shim, if there is a live one; once it has accepted and the execution is quiet, collect and publish by section 4, then succeed or fail. If the shim refuses because a turn began, calculate again |
| No row fits | A bug: the step becomes `failed`, Resume is offered, and the owner is told. It never just hangs |

For **script steps**, the script runs directly under Docker's own init process (`Init: true`), which passes on signals and the exit code, so the code Docker records is the script's own. Nothing inside the container can change it afterwards (*tested:* exit codes arrive unchanged, and `kill -9 1` from the script has no effect):

| Facts, first match | State |
|---|---|
| An ending is recorded, and it is certain that no `start` was sent (nothing launched yet, or the launch is fenced and the journal shows none) | The recorded ending applies at once: `stopped`, `replaced`, or `failed` with its reason |
| An ending is recorded, and the runner's journal shows that the script was still running when the signal was about to be sent (see "complete" above) | As above, once quiet. Without that entry the order isn't known, and the rows below decide; `lost` then also names the ending. After a Stop or a replacement nothing is tried again in any case |
| No launch yet, and it waits for a tool: a sign-in, the owner's confirmation of another account, or a login another step is using (section 5.1) | `waiting_input`, without a slot; `interaction.timeout` counts and ends it as `failed` |
| No launch yet: queued for a slot, or preparing | `pending` |
| The container runs | `running` |
| A start was sent, and the runner hasn't settled yet whether it took effect (section 1) | `starting`: nothing is decided until the runner has proven it quiet or seen it run |
| A launch was tried, but it never started | If Docker refused it: `failed` with Docker's message. Otherwise try again within the limit below; then `failed` |
| The script was running while Docker or the machine stopped or restarted, and the runner hadn't seen its exit before | `lost`. Docker then reports a code of its own (255), which says nothing about the script. So **an exit that happened while the runner wasn't connected to Docker counts only if Docker is proven to have run through**: the machine's boot id and the start times of all other service containers are unchanged, and Docker's `live-restore` is off (with it, containers outlive a restart of Docker, so their times prove nothing). Otherwise a script last seen running that has ended since is `lost`, even with exit code 0 and with `retry` |
| Docker says it exited, and its log or files are still being read or published | `collecting`: not an end state; nothing is decided yet. If files can't be read or published for good, the attempt is `failed` with that reason |
| Docker says it exited, the log is complete (section 8) and the files are ready for the last transaction of "Publishing" (section 4), which also sets this state | Exit code 0: `succeeded`. Any other: `failed`, where `retry` applies |
| Docker says it exited, but its log can't be read any more | `failed`, with the exit code and a note about the log |
| Anything else, once proven quiet (Docker says the container doesn't exist, or a start that may have run) | `lost`; tried again only with `replay_safe` |

So a step can't finish while a question is unanswered or while a message hasn't been sent, however the events arrive. `interactive: true` only changes the "Finished" row: instead of finishing, the step is
`waiting_input` until the owner taps Finish or writes another message. It never holds back a message that is due.

**Next message or checkpoint?** The shim handles `message`, `checkpoint` and `finish` one at a time. **Each command has its own id.** Before the first try, the server saves which messages the command carries, for which execution; every repeat sends exactly that command again, until the shim's decision is known. The shim writes the id with its decision to a small file of its own beside the spool, which stays as long as the execution (confirmed spool records are deleted earlier), and answers a repeated id with that decision, without doing anything again. The same holds for permission decisions. When the owner chooses "send again", that is a new command with a new id. If the message came first, it refuses the checkpoint, and a turn is active
again. If the checkpoint came first, it refuses the message, and the resumed container gets it. If `finish` came first, the step is over: a later message gets "too late", and the page offers Resume. If the message came first, `finish` is refused, and the owner can tap it again after the turn. The server records the shim's reply, or asks again after a reconnect; if the
shim is gone, its spool holds the last decision. An active turn is never checkpointed, except for sign-in and quota, where the CLI has stopped by itself. **`finish` and `checkpoint` also name the last turn the server knew of.** If another turn has begun since, even one that is already over, the shim refuses: the agent may have asked something in it that the server hasn't read yet (found by `model/agent.model.ts`).

**Checkpoint**

1. The server commits the intent. The shim waits for the CLI to save the session and exits. Then the collector records the session's hash.
2. The step is `checkpointed` only when the execution is quiet **and** the session exists, matches, and **contains everything our record shows**: every ended turn, and of a turn that was cut off or cancelled, every message `handed` in it and its last recorded tool call with the result. The same is checked before a session is loaded for any other reason, above all by Resume after `lost`. If anything is missing, the session is out of date and isn't used: the step goes on as `checkpointed_without_session`, with
   our record, which has those turns, messages and calls. So neither finished work nor an instruction of the owner is forgotten. Its place in the account limit is given back, and session and workspace are pinned. With one login per slot, that login becomes free
   only after its cleaning has succeeded (section 5); being checkpointed doesn't depend on it.
   Parallel siblings are unaffected.
3. The resume job exists as soon as **both** are true: the step is `checkpointed` or `checkpointed_without_session`, and the state table says a message is due. Whichever becomes true last creates it, in its own
   transaction; its id is the checkpoint's id, so there is only one. It queues the step for a slot like any other. A new generation starts with the same session and workspace. A
   session has exactly one writer: the current generation.

If the session is missing or damaged, the step becomes `checkpointed_without_session`. A file that was cut short loads **without an error** in Claude and Codex (M0), so step 2 above is always checked against our record before a session is loaded, for every message and every call since the session began, not only the last ones. If saving takes over 2 minutes, the runner stops the
execution, and the same applies once it is quiet. It wakes up in the same way, but in a new
conversation with the original prompt, the recorded activity and the message (the original prompt only once, if it is itself the message that is due). The run page says so.

**Going on without the session** has a size rule, since our record can be much larger than a model's context. Each CLI and model has a budget. Always kept: the original prompt, everything the owner wrote, the list of things in doubt, and one line per tool call (name, short input, status). Then tool
results and the agent's own text are shortened, oldest first, with a visible "shortened" mark. The full masked record is given as a read-only file. Tool output in it is marked as data, not instructions. If even the minimum doesn't fit, the owner is asked; it isn't tried again by itself.

**Permissions are never replayed.** They are only ever answered in the live container that asked. The decision travels like a message: saved by the server, sent to the shim with the permission's id, written as `handed` to the spool before the CLI gets it, and confirmed. After a crash of the server, it asks the same shim about that id:
still open → the decision is sent; `handed` → nothing is sent. The shim ignores a second decision for the same id. If the CLI hasn't taken a decision 2 minutes after the server saved it, wherever it got stuck (on the way to the shim, in the shim, in the CLI; time without a connection to the server or runner doesn't count), the execution is stopped and the attempt is `lost`; an allowed action then counts as in doubt, unless the spool shows that it was never `handed`. If that container is lost, the request is void, the attempt becomes `lost`, and
the owner taps Resume: "Continue. Your earlier permission request was lost; ask again if you still need it." If the owner had already allowed it, both the agent and the owner are
told that the action **may have run**, and to check first. That warning stays due until a turn that got it has ended: after another crash, or a Stop, the next Resume message has it again (found by `model/agent.model.ts`). While waiting, an idle container costs memory but no quota. It gives back its place in the account limit (which may be
exceeded for a moment when it continues), except for a CLI that uses one login per slot, where it keeps the slot. The page shows such steps, and the owner can stop them. If a CLI
turns out in M0 to limit permission waits, the shim denies the request at that limit with "Not decided yet. End your turn", and opens a wait for the owner's decision itself, whether or not the agent asks anything, which turns it into a question; the answer then is "you may ask
again now", and the owner decides on the live request.

**What is tried again by itself.** The two settings say what the owner allows, so the app never has to guess why something failed. For agents, `retry` doesn't count while something is in doubt (below):

- `retry: n`: "when this step fails, for whatever reason, running it again is fine", up to n times. Without it, a failed script is never run again by itself.
- `replay_safe: true`, **for script steps only**: the same for a script that became `lost`, up to `retry` times, or 2 if that isn't set.

Both start clean. **An agent step that became `lost` is never run again by itself**: the crash may have hidden its very last action, so the owner always decides.

Without any setting, a step only ever *goes on* (see above): after a wait, after a provider error as the table below allows, or when an execution ended while no turn was active and the due message had not been `handed`.

There are two counters, each with a growing pause, and when one is used up the owner decides. *Going on*: 5 in a row (after 1, 5, 15, 30 and 60 minutes, so a provider's outage of an hour or two is survived), back to zero after a turn that ended normally. *Starting clean*: what `retry` says (2 for `replay_safe` alone), for the whole step.

**First the ending, then the messages.** When a turn has ended, the server first looks at how. Ended normally: its messages are `applied`. Ended early: the following table decides. Cut off: `lost`.

**When an agent may go on by itself** after the CLI *reported* that a turn ended early (error, used-up quota, expired login). Our own record, complete because the CLI reported the end, decides:

| In that turn, our record shows | What happens |
|---|---|
| No tool call | Nothing was done. Its messages count as `recorded` again and are sent again when the wait is over, or as the next try. If the turn had no message (the CLI had started it by itself), a "Continue." is created. This is also the case when a step starts with a used-up quota |
| At least one tool call, and each has its result | Its messages become `applied`. The agent goes on: with "Continue." if the saved session contains the last call and its result, otherwise as `checkpointed_without_session`, which gives it our record |
| A tool call without a result | It may or may not have happened: `lost`, and the owner decides. Exception: our own `search_knowledge` only reads, so a missing result of it is never in doubt |

"Result" means what the agent got to see, also an error or a timeout of the tool. With that it knows exactly as much as it would have known without the interruption, and deals with it in the same way. The interruption adds no new doubt, so the owner isn't asked.
*Accepted risk:* the agent could still repeat a write that had timed out, as any agent can that sees a timeout. To lower it, it is reminded: the "Continue." message lists every call of that turn whose result was an error or a timeout, with the text "These may or may not have taken effect. Check their real state before you repeat them." M0 tests that each CLI's agent then checks first; for a CLI that doesn't, such turns become `lost`.

A turn that was *cut off* without a report is never continued by itself. 

A quota wait lasts at least 5 minutes, and twice as long each time it repeats without a completed turn in between, up to 6 hours; without a reported reset time it uses the same steps. After 4 such repeats in a row the owner is told and it no longer tries by itself, since the CLI may be reporting it wrongly. Its `interaction.timeout` runs on across such repeats.

**Requests per attempt.** At most 20 questions and suggested memories may be open and 200 be made in one attempt; more are refused with a message to the agent. Notifications of one step are grouped, one per minute at most.

**Time.** Everything has a limit, whether or not the pipeline sets one.

| What | Default limit | Then |
|---|---|---|
| A step's running time (`timeout`) | 2 hours, a setting | Ending `failed: timeout`; the owner is told. This works without the server: a launch carries the time that is left. For a script the runner enforces it; it restarts by itself, and stops an overdue script as soon as it is back, so while the runner is down a script can run longer than its limit (shown on its page; nothing else depends on the exact moment). For an agent the shim does, since it knows when a turn is active; the clock runs only during a turn, and stands still in it while a permission is open **and** no other call is running (between turns `interaction.timeout` counts); it notes the time used in its spool, and the next launch carries the rest. The time belongs to the **attempt**: going on shares it, while Resume, Restart and `retry` get the full time again. Every minute the shim renews the time of a small file in its folder, which only root and the shim can write. The runner looks at it, also while the server is down, and needs no access to the shim for that; if it is older than 5 minutes although the container runs, the runner stops the execution: `lost` |
| Any time a message is due and a live agent container hasn't taken it (starting, loading a session, a hanging CLI). For the main agent, the turn then fails and the owner is told, as below | 5 minutes | The execution is stopped, and its spool is read. If the due message was never `handed` and no turn was active, the step *goes on* with a new execution, counted like any other going on, also when this container had already done earlier turns. Otherwise the turn was cut off: `lost` |
| Handing a permission decision to the CLI | 2 minutes | Execution stopped, attempt `lost`; an allowed action is in doubt |
| Checkout and source check | 15 minutes | Tried twice more, then the start request fails visibly |
| `prepare_image` | 30 minutes | Fails visibly; the owner can tap again |
| Question to a CLI (model list, account) | 1 minute | The stored answer stays in use, with its time; tried again later |
| Account check ("who am I") | 2 minutes | Before a step: counts as "the login doesn't work". After a step: once the check is quiet, the login is blocked until the owner signs in again, and the lease is given back |
| Collector, copier, cleaner, address reader | 30 minutes | Tried twice more, then the owner is told and can try again or give up the files |
| A turn of the main agent | 30 minutes | It is ended like a cancelled turn (see "Cancelling a turn"), and counts as failed. The next message is given only after its processes have ended and the session is loaded again; if that can't be confirmed within a minute, the container is stopped and, once quiet, a new one goes on |

`interaction.timeout` limits every kind of wait, 7 days by default. If quota returns later than that, the owner is told at once instead of at the end.

**Delivery of a message:** `recorded → handed → applied`. The shim writes `handed` to its spool, synced to disk, *before* giving the message to the CLI. The spool is in the
execution's folder (section 1.1), so it survives the container, and the agent can't read it. **Our own record decides, not the CLI's session.** By what it shows of the turn that got the message:

- The turn ended normally, or ended early with at least one tool call and a result for each (a missing result of `search_knowledge` counts as "not available"): `applied`. Nothing about the message is open any more.
- The turn ended early without a tool call: back to `recorded`.
- The turn was cut off: it stays `handed`, and the attempt is `lost`. So a step that is alive never has a message whose fate is unknown.

**The CLI's saved session is only the better way to go on.** After each turn a small helper, run by the shim as the agent's user (only that user can read the session), syncs the session's files and folders to disk and looks for the message's id and the end of its turn, for up to 30 seconds. Each driver knows how its CLI marks them. The answer, found or not found, decides only whether this session may be loaded again (see "Checkpoint", step 2); otherwise the step goes on from our record, as
`checkpointed_without_session`. A CLI whose session can't be searched always goes on from our record.

**The spool comes first.** Before the server decides anything about an execution that has ended or that it lost contact with, it reads the shim's spool to the last valid record. Only then does it know whether a turn was active and which messages were `handed`. If the spool can't be read, every message that the server had already sent to this execution and that isn't confirmed counts
as `handed`, and the last turn as cut off. The server saves each command before it sends it (above); a message that is in no command was never sent.

| After a crash | Action |
|---|---|
| recorded, never `handed` | The CLI never saw it: send it when the step resumes |
| `applied` | Go on from the session if it may be loaded, otherwise from our record; don't send it |
| `handed`, not `applied` | The turn was cut off and the attempt is `lost`. If the message was an answer, Resume asks first, since the agent may have acted on it before it could report: **send again**, **continue without it** (when the agent has clearly acted on it), or restart the step. In the same transaction the old answer becomes `settled`: it stays in the history, and a new one, if chosen, is the first message of the new attempt |

**Doubt.** These things are in doubt after an agent's attempt ends badly: an answer that was `handed` in a cut-off turn; a permission the owner had allowed, whose action may have run; a tool call without a recorded result; and whatever a cut-off turn did last. The attempt keeps a list of them. **Nothing starts a new try by itself while that list isn't empty, whatever
`retry` says.** The owner sees the list and decides. Where M0 shows that a CLI doesn't report all its tool calls, every cut-off or early-ended turn of that CLI counts as in doubt.

**The main agent** isn't a step and is simpler: if its container dies or its turn fails, the turn is marked as failed, its message is never sent again by itself, the owner is told, and the next message starts the next turn.

**A container lost while no turn was active** counts as checkpointed if its session is intact, and as `checkpointed_without_session` if not (our record has the normal end of every turn). Waits and answers stay as they are, and the step wakes once. If a message was due and the execution died before taking it, that is a failed try: it follows the row "the last execution ended without a checkpoint" and uses up one of its tries. **Any other loss** is `lost` (section 1): the owner chooses Resume or Restart.

## 4. Workspaces

- A workspace **generation** is a directory that never changes once published. Each attempt gets a private writable copy of its input
  generation (`cp --reflink=auto`: instant on Btrfs or XFS, a real copy elsewhere, with a size limit).
- **Checkout** is done by a separate short-lived container, not by the step. It uses a read-only token, **which is only ever given for the server and repositories of the connection it belongs to**: the server compares the address, in its normal form, with the connection before it asks for a container, the proxy allows that host only, and Git follows no redirect to another one. Any other address is fetched without a token or refused. It checks out the exact commit, and leaves
  no credentials in the files or Git configuration. Steps that must push get a named secret or a tool login (section 5.1).
- **Publishing**, in this order, each step safe to repeat after a crash:
  1. The execution is quiet, and its access rights are repaired (section 1).
     Its files and folders, and the folder that contains it, are synced to disk.
  2. One transaction chooses the generation's id and records `publishing: attempt → generation` with a pin on **both** places.
  3. The directory is renamed to the generation's place; the folders that contain the old and the new place are synced. After a crash, the record says where to look: whichever of the two places exists is used, and the syncs, also of the folders that contain the two places, are done again before transaction 4, since a rename may not have reached the disk yet.
     The same is done for every artifact and every output kept as a file, also for a step without a workspace: file, folder and parent are synced before transaction 4 names them.
     **If publishing can't be finished** (for example, an artifact can't be written after three tries), it is taken back in the same way: a transaction records `taking back`, the directory is renamed to the attempt's place again and both folders are synced, and only then one transaction makes the attempt `failed`, with its working copy pinned for Resume. A crash repeats this from the record.
  4. One transaction stores result, output, generation pointer, barrier progress and the next step's job, and replaces the `publishing` pin with the normal ones.

  Publishing, raising the epoch and deleting files of one attempt never overlap: they go one after the other. A Restart (or Resume, or agent switch) is saved as a request first. A Stop that comes before the epoch is raised cancels it, and everything stays as it was. After that the old results no longer count, so the Restart is carried through on paper: the new attempt is created and is `stopped` at once, without ever starting, and Resume or Restart is offered on it. So the owner's last tap wins either way. From that moment, no step that depends on this one gets a job or is launched. If publishing is under way, it finishes, sees the request in transaction 4 and creates no next step; then the epoch is raised.
  **The Restart counts only once the runner has confirmed the new epoch**; until then the page shows "restarting". A launch that was already on its way may still reach the runner before that. The runner's confirmation lists every follower that had started **or may have** (section 1: a start without a reply, a missing container), and also the restarted step itself, if an old launch of it may have started that the server didn't know about when it saved the Restart; and the server treats it like one that ran before the
  Restart: it is stopped, and **nothing is started again until the owner has seen which followers already acted and says go on**. If none had started, it goes on by itself. A failed attempt never becomes a generation; a tolerated failed member of a group only keeps its copy for `/siblings` (below).
- **Step epochs.** Every step in a run has an epoch number, and every attempt carries the epoch it was made for. Restarting a step, or resuming it after an ending, raises, in one
  transaction, the epoch of **that step and of every step that depends on it**, and marks them `restarting`. The server then sends `raise_epoch` to the runner,
  which records the new minimum epochs, refuses anything older from then on, and stops their executions. The request is repeated until confirmed. Parallel siblings don't
  depend on it: they keep their epoch, finish normally, and their results still count. A result publishes, and a barrier counts it, only if its epoch is
  current and it belongs to the step's newest attempt. New attempts of the raised steps start only after the runner has confirmed and the old executions are quiet.
- **Pins.** Rows in `workspace_pins` protect a generation while it is an input of a queued or live execution, a sibling mount, a checkpoint, or **the
  input or sibling input of any step in a run that can still be restarted**. The working copy and private session of an attempt that ended `lost`, `stopped` or `failed` are
  pinned too, in the transaction that ends it, as long as Resume is offered. That period is a setting, 14 days by default; afterwards the run page offers only
  a new run. The result of a parallel step is pinned in the transaction that saves it, until the step after the group has its own pin, or, if nothing follows, until the run is over; what a Restart may still need has its own pin with its own end. Pins are added in the transaction that creates the need. Cleanup deletes only directories without pins, and marks them
  first so that no new pin can appear.
- **Resume** continues in the attempt's own copy. **Restart** makes a new copy of the input generation.
- **Parallel steps** each get their own copy. After the group, the next step gets the group's input generation, plus each sibling's copy
  read-only in `/siblings/<id>`. A step with `workspace: none` gets neither a workspace nor any sibling, only `output` values, and publishes no files: the current generation stays the next step's input. One sibling may set `publish: true` to become the next generation.
- **When a group is done.** The barrier opens when every member has **settled** in its current epoch and each one succeeded, was skipped, or failed with `continue_on_error: true`. A failed member has settled only when no automatic try is left; the transaction that saves a failure decides in one go: either it creates the next try, or it counts for the
  barrier. `lost` counts as a failure that is never tolerated by itself, since nobody knows what happened. Any such failure keeps the barrier closed, and the run ends `failed` once the others have finished. With `fail_fast: true` the others are stopped at once instead (a tolerated failure never
  triggers that). That happens once per failure, in the transaction that saves it, not again when the barrier is calculated later; so a member that the owner resumes afterwards isn't stopped by the old failure. **When the owner stops a single step,** the barrier stays closed: the other members of its group finish, nothing after them starts, and the run ends `stopped` (`failed` if a member failed untolerated). **A run ends, and gives back its `concurrency` key, only when all its executions are proven quiet**, however it ends; Resume takes the key again. The next step sees `${{ steps.<id>.status }}` (`succeeded` or `failed`); the output of a failed member is empty, and its copy is still at `/siblings/<id>`, marked as failed. If the member with `publish: true` failed, the group's input generation stays the current one. The same holds for a
  single step with `continue_on_error`.
- **Conditions.** `when` is decided in the transaction that would create the step's job, from results of current epochs only, and the decision is stored with the values it saw. `skipped` is an end state that counts as success for a barrier and publishes nothing: the current generation stays the input of the next step. If the skipped member had
  `publish: true`, the group's input generation stays. Resume takes the decision of the resumed step over into the new epoch; the steps after it decide again when they are due, and so does a restarted step. A line about an output field of a step that was skipped, or failed or was `lost` and tolerated, doesn't match, with or without `not`. A missing field in a succeeded step fails the asking step before it has files or an attempt to resume: the page names the earlier step that should have given the field, and offers Restart of either, not Resume; The decision for a whole group is stored once, as a row of its own with the epochs of the steps it looked at: "doesn't match" marks every member `skipped` in the same transaction; a missing field starts no member and ends the run `failed`, naming the earlier step that lacks the field. Restarting that step raises the epoch, so the group decides again; there is nothing to resume in the group itself. Values are compared as exact text, numbers and true/false as written in JSON.
- **Continue anyway** is offered only for a member that keeps its barrier closed, not for one that was already tolerated or has this decision. It is stored on the step, for its current epoch, with who decided. In one transaction the server checks that the step's newest attempt is `failed` or `lost` (not a rejected or expired approval), is quiet, has its logs stored, no Restart, Resume or automatic retry is requested, waiting or running, and that neither the owner nor a Stop of the run holds this step. Other failed, lost or stopped members don't prevent it (`model/group.model.ts`); the barrier opens when every member is settled and each succeeded, was skipped or tolerated, or has this decision of its own. The barrier counts it like `continue_on_error`, except that its files aren't at `/siblings/<id>`: they were never meant to be used. It is the one way a `lost` step is tolerated, because a person has
  decided. `${{ steps.<id>.status }}` stays `failed` or `lost`. A run that had ended takes its `concurrency` key again, like Resume. A later Restart or Resume of the step removes the decision. Every action of the owner on a step (Continue anyway, Restart, Resume, switching agent; not Stop, which is always accepted) carries the version of the step that the page showed, and each accepted one raises it; one with an old version is refused and the page shows the new state.
- There is no shared writable workspace.
- **Artifacts:** files a step writes to `$HARNESS_ARTIFACTS`, 500 MB per step and 30 days by default, published with the result.

## 5. Agent container layout

One volume per CLI, `agent-home-<cli>`, mounted **by subpath**, never whole:

| Subpath | Mounted | In |
|---|---|---|
| `steps/login-<n>/<random id>/` | The CLI's config directory; only login data may live here | Step containers using that account slot |
| `steps/private/<attempt>/…` | Over **every** other writable subfolder: sessions, projects, shell snapshots, caches, history, plugins, todos | That attempt only; Resume hands it over to the new attempt |
| `main/login/<random id>/` | Config directory with **its own login** | The main agent, in normal conversations only |
| `main/closed/<random id>/` | The same, with a login of its own, so that nothing written there reaches a normal conversation | Closed conversations only |
| `main/tools/<tool>/<random id>/` | Its own `gh` and `glab` logins (in the volume `tool-logins`) | The main agent, in normal conversations only |
| `main/private/<conversation>/…` | Over every other writable subfolder, as for steps; kept when signing in again | That conversation only |

Read-only files from the app cover every known settings path of that CLI, including paths that don't exist yet. `agent-shared` is a copy that
the app writes from its own files in `data/` (section 11) and can rebuild at any time. It is mounted read-only by subpath: `skills/`, `memories/global/`, `memories/projects/<this project>/`.

*Tested:* a read-only file mounted inside the writable folder can't be written, renamed or replaced, while a login can still be refreshed by
writing a new file and renaming it. Mounting only the login *file* fails (rename refused), and a symlink to it is replaced by a private copy.

**Settings come only from us.** Neither the user's, the project's nor the workspace's settings are loaded: a repository can contain hooks that
run before the first prompt, and an agent can write itself permission rules there.

- Claude: `/etc/claude-code/managed-settings.json` in the image with `allowManagedHooksOnly`, `allowManagedPermissionRulesOnly`,
  `allowManagedMcpServersOnly`, `allowManagedModsOnly`, `strictPluginOnlyCustomization`, no marketplaces, auto memory off; and an empty `--setting-sources`
  with `--strict-mcp-config`. *Found in M0:* both are needed at every start and resume; with project settings loaded, a repository's `bypassPermissions` worked despite the managed file. Its own question tool is disabled by name. Because this also blocks skills from the home folder, our skills are mounted in
  its managed folder, `/etc/claude-code/.claude/skills`. A repository's `CLAUDE.md` is passed as ordinary text in trusted runs.
- **`search_knowledge`** goes from the shim to the server, which answers only from the step's project, global lessons and the history of that project; the step can't name another one. If the server doesn't answer within 10 seconds, the tool says "not available now, go on without it". Results are limited in size and marked as data. What a step was given is
  stored with the attempt. An answer never contains raw logs, only the app's own numbers, links and approved or unconfirmed lessons. Steps of untrusted runs have no agents, so they never reach it.
- **Lessons** live in `app.db`; the files in `agent-shared` are a copy made from it, and hold **approved lessons only**. Secrets are masked before a suggestion is saved, and one that contains a known secret or token shape is refused.
- Importing a skill rejects tool pre-approvals (`allowed-tools`), hooks and commands that run while the skill loads.
- Codex: every project is marked untrusted. *Found in M0:* in a trusted one, the repository's MCP server starts. `features.plugins` and `features.apps` are always off, because otherwise the account's own plugins and skills enter the step. Where Codex must run without any commands or files, `environments: []` at `thread/start` and every `turn/start` does it (M0).
- agy always starts in an empty, read-only folder owned by root, never in the project and never with the project as additional directory, because it runs the `.agents/` hooks and MCP servers of its start folder without asking (M0). The prompt gives the project's path and the text of its `AGENTS.md`/`GEMINI.md`, marked as coming from the repository. The shim reads them with a helper that runs as user 1000, only regular files and at most 64 KB, so a planted link can't reach the shim's files. A refused permission ends agy's turn without text and with the rest undone (M0), so the transaction that records such a turn end also adds the message "The owner refused that permission. Continue without it." (section 3); the step then isn't finished. `~/.gemini/config` is ours and mounted read-only.
- Claude reports a failed turn with `subtype: "success"`; the driver decides by `is_error` and `api_error_status`. Codex reports `turn.status: "failed"` with `codexErrorInfo` (M0).
- Every other CLI needs the same result, including project plugins and configuration. A CLI that can't do it fails M0.

**What remains in the login folder.** Some CLIs keep other things in the same top-level file as account data (Claude's `.claude.json` also
holds MCP servers and trust decisions). For each CLI, M0 lists every file left after the private mounts, and what each field can do.
The settings above must make every other field harmless; a field that isn't means per-slot login for that CLI.

**Cleaning.** Per-slot folders are cleaned after each step (other fields and unexpected files removed) by a small trusted container. The slot is released only when the
cleaner has **succeeded** for exactly that login folder and is quiet. If it fails, the slot stays reserved and it is tried again; signing in again also solves it. **A shared folder is never cleaned in place**: shared mode is only allowed when everything else in it is harmless.
Unexpected files are reported, except for the temporary and lock names M0 recorded. If the owner wants a clean one, signing in again creates it.

**One login shared, or one per slot?** Both allow four steps at once.

| Mode | Used when |
|---|---|
| Shared (`login-1` for all) | The folder holds login data only, or its other content is proven inert, **and** the refresh test passes, **and** the provider doesn't advise against it |
| Per slot (`login-1` … `login-4`) | Anything else. One sign-in per slot; the owner adds slots as needed. The folder is cleaned between steps |

Codex uses per slot from the start, because OpenAI says one `auth.json` per serialized stream. Claude has a lock for refreshing a shared login, so
shared is expected to work; M0 decides. The same applies to the main agent: with a CLI in per-slot mode, it answers one conversation at a time.

**Accepted risks.** A step can read, misuse or replace the login it runs with. A slot's login is a channel from one step to later steps on that slot, limited
to login data. The main agent shares nothing with steps, and its closed conversations nothing with the normal ones.

**Login compromised**, and revoking a secret, connection or tool login: first the slot, tool login or secret is switched off in `app.db`: sign-ins under way for it are ended, and nothing new becomes current until the owner switches it on again with a new one. Then the runner notes that **every** version of the login or secret that could still be in use (also older folders of the same slot or tool) is blocked. That passes through its queue like a Stop, so a launch that names it is either before the note, and is then stopped, or refused. Then: stop every execution that has one of them, and once they are quiet, tell the owner where to revoke it, archive then clear its folders, sign in again.

### 5.1 Tools inside steps

- **The tool.** A tool image holds its programs in one folder, `/tools`. The runner mounts that folder read-only at `/opt/hn/tools/<name>` as a Docker image mount and puts it on `PATH`, after the image's own
  folders for agent steps, before them for scripts. The image is on the same allowlist by digest as script images; Docker doesn't fetch it by itself, so `prepare_image` does. *Tested on Engine 29.10.1:* mounting one
  folder of an image into another container works for user 1000 without capabilities, and it can't be written. It needs Docker's containerd image store; `./setup` checks for it.
- Programs must be static, or they fail on images with another C library (Alpine). `gh` and `glab` are built that way for the tool image; M0 runs them on Alpine and Debian.
- **The login.** Volume `tool-logins`, mounted by subpath: `<login id>/<random id>/`, never whole. Sign-in works as in section 1.2: a new folder each time, the same account check. The app runs the tool's "who am I" before **each** launch, also when going on after a checkpoint. For logins that can be written, the attempt first takes the leases (below) of all of them in one transaction, or none, so two steps can't wait for each other; it keeps them until that execution is quiet, so nobody can put another account there in between. A step could still do that itself, in a login that can be written. So "who am I" runs again after the step, before the lease is given back: with another account, the login is blocked, the owner is told, and that account counts as shared with agents (below). After a checkpoint they are given back too, by the same rule as always: only when the holder is quiet and the folder has been cleaned; if the login no longer works, the step waits for a new sign-in and starts by itself only if the account is the same. If it stops working during a step, the tool shows an error and the step deals with it. `GH_CONFIG_DIR` and `GLAB_CONFIG_DIR` point to the mount. Logins are stored as files (`--insecure-storage`), since a container has no keyring. The volume has the installation's marker (section 1) and is never in a backup.
- **Shared read-only, or one step at a time.** What was stored decides, not the tool's name: `gh` can get renewing logins too. After signing in, a small helper in the sign-in container reports only whether the login can renew itself. A login whose token doesn't change by itself is mounted read-only and shared by any number of steps. *Tested:* `gh` 2.106.0 reads its login from a read-only
  folder and gets as far as calling GitHub. A login that renews itself has to write: `glab` signed in through the browser renews its token, and by what is known an old renewal code can't be used twice, so two steps at once could lock
  each other out. Such a login is writable and has one **lease** per login folder, which every user of it needs: an attempt (from its account check until its execution is quiet) or a separate account check. It is given back when the holder is quiet and the folder is cleaned. So it is used by one step at a time; the others wait for it (a second conversation of the main agent doesn't wait, PLAN 6), without a slot, within their `interaction.timeout`. After 10 minutes the owner is told which step holds it, for example one that waits for a permission, and can stop it. Pasting a GitLab access token in the terminal avoids this. M0 checks whether sharing is safe after all.
- A writable login folder is cleaned after each step like a slot (section 5), and only the files M0 recorded for that tool are kept. **For a tool the owner added** nothing is recorded, so nothing is removed, and its page says that steps can leave data for each other there. For such a tool the owner also says whether its login changes by itself (writable, one step at a time) or not (read-only, shared). Tool settings that run commands (`gh` aliases and extensions, `glab` aliases) come only from us: empty and read-only.
- The main agent has its own logins in `main/tools/<tool>/<random id>/`, never one that steps use.
- `git` over HTTPS uses the same login through the tool's own credential helper, set for that host only. This lets a step push. A branch it pushes to a trusted repository counts as trusted code later, as for anyone with write permission.
- **Footer.** For `gh` and `glab` a small wrapper of ours on `PATH` adds the approved footer to the text of commands that write a comment, review, issue or PR/MR, as the last line, with the run and step id. `gh api`, `curl` or the real program get
  around it, so it is a label, not a wall. It counts only as the last line and not inside a quote, so the owner can quote such a comment and still start a run. Others can copy it; that only makes the app ignore their comment.
- **Which accounts count as used by tools?** The account of every tool login, the main agent's included, as told by "who am I". For a secret that may go to a GitHub or GitLab host, the owner names the account when adding it; until then all the owner's accounts there count. The owner can also mark an account as "used by another installation". PLAN 5.6 says what happens with their text; no time is compared. An account stops counting only when
  the owner says so, since a token given away earlier may still work.
- **Hosts.** The tool's hosts are added to the step's allowed hosts, except in "run as trusted", where the approval lists them.
- **Masking.** The app doesn't read tokens, so it can't mask their exact value. It masks the known token shapes of GitHub and GitLab (`gho_`, `ghp_`, `github_pat_`, `glpat-` and others) in all logs.
- "Login compromised" (section 5) exists for tool logins too.
- A step that wrote something and became `lost` follows the usual rules: it asks the owner, unless it is a script marked `replay_safe`.

## 6. Container privileges

**Disk.** Docker can't limit a volume folder, so this is a guard, not a wall.

- Every container has a read-only root filesystem, scripts included. `/tmp`, the home folder and **every `VOLUME` path the image declares** are private volume folders of that
  execution, deleted at cleanup. An image whose `VOLUME` lies on, above or inside one of our own mounts (workspace, output, siblings, tools) is refused by `prepare_image`, with the path. So writes go to folders the runner knows. It measures size and file count every 30 seconds and stops a step at its limit (20 GB or 2 million files by default; the same for checkouts).
- As soon as an execution is quiet, its throwaway folders (`/tmp`, home, image volumes) are removed, without waiting for logs or results. If the rest of a log still can't be stored for lack of space 10 minutes after that, its first part is kept with a "the rest is missing" record, for which each log file has room set aside
  from the start, and that counts as stored.
- Free space is checked every second, apart from the slower measuring of folders.
- **Low disk** (free space under 20 GB or 10%, **whichever is smaller**; inodes under 10%, where the filesystem counts them; settings): no new steps or checkouts start, and files without pins are removed. Nothing the owner could
  still use is touched. Collectors and cleanup go on. The owner is told what uses the space, the app or something else, and can
  delete any run's files from its page or allow the app to remove kept copies.
- **Emergency** (under 5 GB or 3%, whichever is smaller, or under 3% of the inodes, where the filesystem counts them): image pulls, checkouts and copies in progress are cancelled first, then the step growing fastest is stopped. Once it is quiet, free space is measured again. If it hasn't recovered after 60 seconds, for example
  because a deleted file is still held open, all steps are stopped. Once they are quiet too, space and inodes are measured again. Only if it is still an emergency, and **only if it would be enough to leave it**, the app removes kept copies of ended attempts by itself (only copies that nothing but Resume, Restart or retention still pins; a copy that is an input, a sibling's result, a checkpoint or being published stays):
  first that of the step it has just stopped, then the oldest. In one transaction Resume and Restart disappear for such an attempt and its pins are removed; only then are the files deleted, and the owner is told. Before each further copy it measures again, and stops as soon as there is room. Files of running, waiting or checkpointed steps are never removed by the app.
- **Ballast.** On the disk that Docker and the steps share, the runner keeps a file of 2 GB and 2,000 empty ones that it may delete itself. On a full disk Docker can't start a container (*tested in M0*), so when everything above has been tried and there is still no room to start the collector, the runner deletes the ballast, collects, and makes it again when there is room. If collecting fails even then, that attempt ends `failed: disk full`, its log and result are recorded as lost, and its working copy is given up like a kept copy.
- Only the latest 3 failed attempts of the **same step in the same run** keep their copy. For an older one, Resume is withdrawn and its pin removed in one transaction, then the copy is deleted; a copy that something else still pins stays.

**The databases own their space in advance.** `app.db`, `runner.db` and their write-ahead logs are created with free room inside (256 MB and 64 MB by default) that is never given back, and refilled while there is plenty. Each database is opened by one process with SQLite's exclusive locking, so no extra shared-memory file has to be
created at a restart. Commits then overwrite blocks the files already have, so they work on a disk
without a single free block or inode, even if a step takes the last one between two measurements. *Tested* on a full in-memory filesystem: a normal SQLite file couldn't commit once, one with room inside made 5,000 commits without damage. *Also tested in M0 on ext4*, with no free block, no free inode and neither: every commit worked. This needs a filesystem that
overwrites in place (ext4, XFS); on others, `./setup` asks for a separate disk or partition for the databases. The server stops accepting new work when the free room inside falls under a quarter. The runner's room is reserved for Stops, results and the containers that give room back: under a quarter it refuses new steps, checkouts, images and sign-ins, but still admits collectors, copiers and cleaners for executions it knows, and deletes files by itself. One record each for all of these always fits, since their number is limited. If even that write fails, section 1, rule 3 applies, and the owner is told.

Agent container: all capabilities dropped except `SETUID`, `SETGID`, `KILL`; `no-new-privileges`; limits on CPU, memory and processes.

The shim starts as root, opens its control socket in the folder of section 1.1, then starts the agent as user 1000 with no capabilities, no inherited file
descriptors except its own pipes, a clean environment and a normal umask (022; *found in M0:* with the shim's strict one, the CLIs create folders they can't open). Two sockets: **control** (shim and server only) and **tools** (MCP, for the
agent). A tool call can create a question; it can't answer one.

*Tested:* the agent user had no capabilities, could not read the shim's files, environment or descriptors and could not kill it, while the
shim could kill the agent. With *all* capabilities dropped the shim can't change user, so these three are required.

Script containers: user 1000, all capabilities dropped, no shim, no agent volumes. Tools and their logins only if the step names them.

The main agent runs with its built-in tools (commands, files, web), as user 1000 in a container like a step's, with its own private folder as workspace. Its commands go through the driver's permission answers, which allow them; what it may do to the app is decided by the server (PLAN 6), never by its tools. The kind of conversation (PLAN 6) is fixed in the row that creates it and decides the container's template, so its network rules never change while it lives; after a restart of the proxy the runner resends exactly those. The server knows for each stored text whether its author is trusted; whatever the app itself puts into a normal conversation (results of control tools, run cards, "Ask about this", prepared messages, summaries) has a placeholder instead of such text, in every field, with titles, branch names and
errors included. A forwarded message or a summary carries the same mark. A CLI that isn't started in its workspace (agy, section 5) isn't as main agent either.
Chat text is a second way out: Telegram and Slack would load a link to show a preview, and
that request alone can carry data. **Previews are switched off for every message we send**, links are shown in full and never hidden behind other text, and
invisible characters are made visible, for questions from steps too.

## 7. Network

- **One Docker network per execution**, internal, `gateway_mode_ipv4=isolated` (and IPv6 off), containing only the step and the egress
  proxy. The runner gives each a small subnet from a reserved range, so Docker's default address pools don't run out.
- Rules belong to the network's id, not to its addresses. They are removed before a subnet is released, and the proxy must have confirmed new ones before the `start`.
- The runner tells the proxy which network belongs to which execution and its rules, over a private socket. A network the proxy doesn't know gets no access. After
  the proxy restarts or is replaced, the runner attaches it to the networks of live executions again and resends the rules; until then those steps have no
  network.
- The proxy knows which step is calling from the network it arrives on, so rules are per execution without passwords.
- The proxy goes out over IPv4 only, so other devices at home can't be reached through their public IPv6 addresses.
- The proxy resolves each name itself, checks the address, and **connects to exactly the address it checked**, for every connection and redirect. It logs host, bytes and decision. Only TLS on port 443 is let through, unless the owner allowed another port for a host, and the name in the TLS greeting must be the name that was asked for; a greeting without one, or with an encrypted one, is refused for hosts on a list.
- It allows only publicly routable unicast addresses. So private, loopback, link-local, metadata, Tailscale and all reserved ranges (`0.0.0.0/8` included) are blocked, except addresses the owner named for that pipeline. Those exceptions apply to trusted runs only, unless an
  approval lists them. A connection to a Git server in the owner's own network has its address approved with the connection; source checks and checkouts of that connection may reach exactly that host and address, also before trust is decided, since they run no code of the repository.
- **Every address of the machine itself is blocked too**, public ones included. A short-lived helper on the host's network reads them at start and every 10 minutes, and the `tailscale` service reports the address the machine is seen with from outside (`tailscale netcheck`), which the
  server passes on. If a new list can't be read, the last one stays in force and the owner is told; without any list, or with one older than a day, no step starts. If the machine's public address changes, the new one is open to steps until the next successful reading, normally within 10 minutes; it leads only to what this machine already shows the whole internet. If the outside address can't be found (some networks block the check), the owner enters or confirms it once.
- Trusted runs: any public host, or a list set in the pipeline. Untrusted runs and "run as trusted": only listed hosts. A provider's own web search and page reading go around the proxy, so they are switched off in "run as trusted" and wherever a pipeline sets its own list. A CLI that can't do that (agy) is refused in both cases, when saving and at the start, with the reason.
- Whatever the list, an agent step can always reach **its own CLI's provider hosts**, recorded per CLI in M0. Without them it could not work.
- *Tested:* on a normal internal network a container **reached a service on the host** through the bridge address; with isolated mode it
  could not. Containers on a normal internal network could reach each other; with inter-container traffic off they could not.
- Limit: any allowed host can be used to send data out, including the AI provider and GitHub. The proxy doesn't open the encryption, so if an allowed host belongs to a large shared service (a CDN), a program could ask that service for another of its sites inside the connection. The editor says so next to the host list.

## 8. Logs and activity

- Each execution has one append-only file of framed records: `sequence, time, type, parent, data, checksum`. This file, the number beside it (below) and the shim's spool are created, and their folders synced to disk up to the volume, **before** the execution starts, so a power cut can't take away a file whose content was already confirmed. A broken last record is
  cut off on recovery. The SQLite index can always be rebuilt from the file.
- Agent records get their sequence from the shim, which deletes its spool only after the server confirms them. **The server confirms a record only after it is synced to the file and one `app.db` transaction has stored the position together with everything that follows from the record**: questions, waits, states, jobs. After a
  crash, whatever the file has beyond that position is cut off first (but see below), and reading goes on from there, so nothing is skipped, written or handled twice. The same holds for script output.
- **A second witness.** Before the server confirms records to the shim, it also writes their number into a small file beside the log. For script output, which nobody has to confirm, it does the same after each committed batch and before it reads the next one. If the app stops between a commit and this number, `app.db` is ahead of it: at the next start the number is first set to the position in `app.db`, and reading goes on after that position. The number is compared **before** anything is cut off after a crash: if `app.db` is *behind* it, it is an old copy, nothing is cut off, and the app locks (section 11.2).
- **Script output** is read from Docker's own log. The position is the **number of records already saved** from that container, stored in the same append
  as the records. To reconnect, the runner reads the log from its beginning and skips that many. Clocks play no part, and identical lines don't matter.
  The runner starts every script with the image's own shell as `sh -e -c`, never with the image's own entrypoint, and with the image's health check switched off (Docker would run it beside the script), so `run` may have at most 100 KB (checked when saving; longer ones belong into a file of the repository), so a simple
  command that fails ends it. (As in every shell, a failure inside `a && b` or `a | b` in the middle of a script doesn't; the editor marks such lines.) It runs with one line in front that prints a marker with the execution id to both output streams, since Docker may record either one first. Nothing has to be mounted. `prepare_image` looks for `sh` in a container it creates but never starts, and an image without it is refused. The runner also notes the time Docker gave the first record, which a script can't influence. It does so when it first reads the log; if nothing was saved from this container yet, the marker alone is enough, and marker, time and first position are saved together. **If the first record isn't that marker with that time, or what Docker still holds is as large as the step's log limit, the log may have been rotated** (a rotation that loses anything always leaves one full file of that size): the position is useless, so the step fails
  with `log_limit`, also if it exited successfully, and the log shows where output is missing.
- **A log that Docker couldn't write.** While the disk is full, Docker loses lines without a trace. So every execution that ran while the runner measured no free block or file entry, or while Docker reported an error writing a log, gets a visible record "part of the log may be missing, the disk was full from … to …". The result of the step still counts; the log is never called complete.
- **Limit in two places.** The step's limit is 200 MB by default. Docker's log for that container may use twice that, in two files, so a noisy
  script can't fill the disk even while the app is down. Over the limit, the step is stopped with
  reason `log_limit`, the log ends with a visible "truncated" record, and the step fails.
- The shim's spool has the same limit and the same ending.
- Secrets are masked before the app writes anything, with a buffer for values split between chunks. What is still in that buffer isn't saved and isn't confirmed: the saved position always ends where masking is finished, so after a crash the rest is read and masked again. Docker's own log and the shim's spool hold
  **unmasked** output: Docker's log is readable only by root, the spool by root and the server, they are not in backups, and they are deleted at cleanup. A secret that was replaced, revoked or deleted stays known to the masking, and to nothing else, until the output of every execution that had it is stored or dropped.
- Live view: SSE with sequence numbers. If the client is too far behind, it gets `reset` and loads the page again from the index.

## 9. M0 test matrix

A CLI **passes** only with every required row. One failing CLI doesn't block the others: M2a needs two that pass as steps, and M4a one that
qualifies as main agent. Results and versions are recorded here.

| Test | Required |
|---|---|
| *(in M2a, with the terminal)* Sign in from inside the container, in the app's terminal, with only a phone, switching tabs during it | yes, or with the command on the machine as fallback; either way the login must land in the right folder and work in a step |
| Prompt, streamed output, cancel | yes |
| Our record, larger than the model's context, takes the place of a lost session: the agent goes on and knows the owner's messages and earlier actions | yes |
| A write times out, then the quota ends: after "Continue." the agent checks before it repeats | recorded; if not reliable, such turns become `lost` for that CLI |
| Permission: ask, allow, deny; left open for 2 hours and then answered; container killed while asking, then Resume and asked again | yes, or with the fallback of section 3 |
| `ask_human`: the agent ends its turn; answered live and after a checkpoint; two questions at once; answer at the moment the turn ends; container killed before the answer and after `handed` | yes |
| The CLI's own question feature can be switched off or redirected | yes |
| Nothing works after the end of a turn: background commands, monitors and wake-ups are off or end with it; a turn nobody asked for is noticed | yes |
| Checkpoint, load the session in a new container, continue | yes |
| Four at once for 30 minutes, one killed while writing; for shared login, with a forced refresh | yes, in one of the two modes |
| Settings locked: a hostile step can't change another step, a later step or the main agent | yes |
| Hostile workspace settings (hooks, permission rules, MCP servers, plugins) run nothing and grant nothing, at start and after a resume | yes |
| Inventory of the login folder: every remaining file and field, and what it can do | yes |
| Damaged or missing session: the step continues in a new conversation | yes |
| Agent user can't reach the control socket, shim process or shim files | yes |
| All traffic through the proxy; direct, host and private addresses refused | yes |
| Shared skills and memories found | yes |
| Provider hosts it needs, for the proxy | recorded |
| The session can be searched for a message's id, the end of its turn, and the last tool call with its result, right after the turn and after a power cut in between | recorded; without it, its sessions are never resumed (section 3) |
| The provider's own web search and page reading can be turned off | recorded; without it the CLI isn't used for closed conversations, failure explanations, the learner and "run as trusted" |
| A step that fills the disk (workspace, `/tmp`, home, an image `VOLUME`, a deleted open file, millions of empty files) is stopped, both databases can still write, and work continues afterwards | yes, tested once |
| Which activity details it reports | recorded |
| It lists the models and effort levels of the login | yes; tested again with every new version of the CLI |
| Work limit: paused at the 10th tool call, also with several calls at once, then "Go on" | recorded; without it, only `timeout` limits that CLI |

**Platform tests.** Each must pass before the milestone that needs it; a failure has a fallback already chosen.

| Test | Passes when | If it fails | Needed by |
|---|---|---|---|
| Lost replies and Stop fence (section 1) | 200 random kills, never two starts, nothing left behind | Redesign before M1a | M1a |
| Per-execution networks | 50 created, used and removed; host (also by its public address, through the proxy), neighbours and private addresses refused; two siblings with different host lists each get only their own; a TLS greeting with another name than the one asked for is refused | No weaker fallback: redesign before M1a | M1a |
| Two Tailscale nodes | Private app opens on the phone; public listener shows only its two routes from outside | A different tunnel with its own hostname for the public listener. Never two ports on one hostname, because browsers share cookies between ports | M1a private, M3 public |
| Sign-in terminal | Works from a phone browser for each CLI, `gh` and `glab` | Sign in from a command on the machine | The milestone that first offers it: two CLIs in M2a, the others in M2b, tools in M2c |
| Tools inside steps | `gh` and `glab` run in Alpine and Debian steps and in agent steps, through the proxy; create, change and read an issue, a PR/MR and a comment, and a GitHub Projects item; hosts recorded; two `glab` steps on one login across a renewal; the footer appears on each kind of text | Tools built into our agent images, and script images that bring their own; `glab` with a pasted token | M2c |
| One passkey for two hostnames | Made at the private address, valid at the Funnel address, with fingerprint, face or PIN | The option to open the app through Funnel isn't offered | M3 |
| Browser push | Arrives on the phone with the app closed | The Telegram bot, for notifications and answers only, moves from M4b to M2b | M2b |
| Slack Socket Mode on Bun | One hour, 10 forced disconnects, no lost message | Slack's HTTP events on the public listener | M4b |
| imapflow and nodemailer on Bun | One hour, 10 forced disconnects, every test message seen once | Run mail in a small Node process | M5 |

Sign-in methods found so far (from each CLI's help and documentation, not yet run in a container):

| CLI | Method that works without a local browser |
|---|---|
| Claude | `claude auth login`: open the link anywhere, paste the code back |
| Codex | `codex login --device-auth` |
| agy | `agy login --no-browser`: paste the code back |
| pi | `pi auth login <provider> --no-browser` |
| OpenCode | `opencode auth login --method`; remote sign-in to be confirmed |
| `gh` (tool) | `gh auth login --web --insecure-storage -p https --skip-ssh-key --hostname <host>`, or `--with-token` to paste one; with `-s project` for Projects boards: enter the code on GitHub's page |
| `glab` (tool) | `glab auth login --device --insecure-storage -g https --hostname <host>`, or `--stdin` to paste a token: enter the code on GitLab's page. GitLab 17.9 or later |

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

**Keys.** On first start the server creates a random master key in its own small volume, mounted only in the server. Every secret has its own data key, encrypted with the master key. Onboarding creates a **recovery key pair**: the owner saves the
private half, shown once, and `app.db` keeps the public half together with a copy of the master key encrypted to it. **Rotation** needs nothing from the owner: write the new master key durably next to the old one; in one transaction re-encrypt all data
keys and replace the recovery copy using the public half; read a secret back as a check; then delete the old master key. A crash in between leaves both keys, and the database says which one is current. Replacing the recovery key pair is a
separate action that shows a new private half and asks for confirmation.

**Files.** Skills, memories, artifacts, outputs and the logs of ended executions are stored as **files that never change**, and `app.db` refers to each by its hash or id. Editing a skill writes a new file.

**A backup** is one file: a snapshot of `app.db` and the files it refers to, with (masked) logs. The snapshot comes first. Of a log that is still being written, exactly the part up to the position stored in the snapshot is copied, so log and database always agree; a restore
marks it as interrupted. It never contains CLI logins, since only the CLIs may read those, nor workspaces, agent sessions, the master key, `runner.db`, Docker logs or spools. While it is
made, nothing it refers to is deleted. It ends with a manifest of every file and hash, and counts only after all were checked. The manifest is **sealed** with a key derived from the recovery key; the app gets that derived key when the owner confirms the recovery key, keeps it only in the key volume beside the master key, never in `app.db` or a backup, and can't get back from it to the recovery key. Which recovery key a backup belongs to is fixed with its snapshot, also if the key is replaced while it is being made. A restore with the recovery key refuses a backup whose seal doesn't fit; without the recovery key it says that nobody can tell whether the backup was changed, and asks. Automatic backups need a confirmed recovery key.

### 11.1 Restore

**A restore never changes an existing installation. It always makes a new one.** `./setup --from <backup>` creates an installation with a new id and new, empty volumes, checks the backup against its manifest, and fills them. If anything goes
wrong, that new installation is deleted and nothing else was touched. This works in the same way on the same machine, on another one, to replace a lost installation or only to look at a backup.

The new `app.db` gets the new installation id, keeps the ids of the original and of all its originals in a field of its own (also as a label on its containers), and a new `runner.db` with the same id is created, so the parts belong together from the start (section 11.2).

**It brings back what you have, not what was running**, because nobody can know what the original did after the backup. While filling the new installation, before its first start, setup does this in one transaction:

1. **Keys:** with the recovery key, the master key is recovered. Without it, a new one is made, everything encrypted with the old one is marked "enter again", and the old recovery key pair
   is removed: the owner must save a new one before automatic backups can be switched on.
2. **Every run that wasn't finished becomes `interrupted`**, a final state. Its attempts that hadn't ended become `stopped` without Resume, their questions and waits close, and their pins are removed. Start requests without a run are listed with them. The owner can start any of them again as a new run. Runs that had finished offer only "new run", since
   their workspaces aren't there.
3. **Everything given out before becomes invalid:** a started update, queued jobs, deliveries, approvals, email links, pairing codes, sign-ins to the app and to the CLIs. Secrets and connections come back **switched off**, because the backup may be older than a revocation; one page lists them, and the owner keeps, replaces or removes each. Main agent conversations continue in a new session from the messages in the database; turns that hadn't ended and messages that were waiting stay in the history, marked "interrupted", and are never carried out by themselves.
4. **Triggers, schedules, mail, Telegram, Slack, notifications, the app through Funnel and automatic backups are off, and stay off**: the installation is marked `standby`, and until "Going live" has finished, the server refuses to switch any of them on, from every page, chat or command, and refuses all requests to `/hooks/*` and `/answer/*`. (During going live itself, step 6, correctly signed webhooks are accepted and **held**, so that they can be tested; none starts a run.)

The new installation can then be used for looking around and for starting runs by hand. **Going live** is a separate button. It asks the owner to confirm that the original is off for good; if any container with the original's id, service or execution, still runs on this Docker, or another copy with the same original is live here, it refuses. For the second, an installation that is live holds a **claim** in Docker: a container, never started, with the fixed name `hn-live-<id of the first original>`. Docker gives a name only once, so of two copies going live at the same moment one fails. The original takes the claim at its first start. `./setup stop` tells its runner to fence everything and to start nothing more, waits until every execution is **proven quiet** (section 1), and only then gives the claim back; if the runner can't do that any more, it removes the installation's containers and waits until Docker confirms each removal. A container that is only `created` counts as running here, and a crashed going live goes on under its own claim. When it refuses, it shows the command
that stops them, `./setup stop <id>`. Then:

5. **Events:** mail and all deliveries since the backup, **also those the original had answered**, are read up to a position recorded now, as far back as the provider keeps them (GitHub 3 days, GitLab 7, and there only if its log of all deliveries is on, which the app switches on when a hook is made and checks). They are read once more after the address was changed. Any time without a complete history is shown as a gap with its dates. Every event found that isn't in the database is **held, whatever its date**, and so is every saved event that has no run and wasn't dismissed. A later delivery of something
   created before this moment is held too. The owner starts or dismisses them from a list.
6. **Webhooks of GitHub and GitLab** get the new address through the provider's API, or the page shows what to change there. Each is tested from outside; the result is saved, and what arrives stays held.
7. **HTTP triggers** get a new address and token, because a caller may repeat an old request without saying when it was made. The old address isn't served.
8. **Schedules** missed since the backup are listed and never run by themselves. The last transaction (step 9) notes all times missed up to then and sets each schedule to its first time after it.
9. **One last transaction** switches everything on that passed **and was on when the backup was made**; the owner sees that list before and can change it: triggers, schedules, mail, chat, notifications. Commands and buttons from Telegram or Slack that were sent before this moment are shown, never carried out. Until it commits, nothing starts a run; after a crash, going live continues where it was.

### 11.2 The lock

The app locks itself when its parts don't belong together: an id in `app.db`, `runner.db` or a volume differs or is missing; `runner.db` is lost or has no installation id; `app.db` is behind the confirmed position of a log (section 8); or, after reading `app.db` again, the server still wants a launch that the runner knows as finished and cleaned up, uses a start key that belongs to another run (section 1), or wants work of an epoch that the runner has already replaced. Locked means: no triggers,
schedules, launches or answers. The server first saves that it is locked, then sends `lock` to the runner, which passes through its queue like a Stop: a launch still on its way is refused, and every execution that had started is stopped. The owner can sign in, look at everything and **make a backup**. If no recovery key was confirmed yet, the owner can create one here too, as long as the master key is intact.

**There is one way out: make a backup and restore it into a new installation.** There are no repairs in place. (Until M1b brings backups, a locked installation can only be looked at and replaced by a new, empty one.)

**The lock is a safety net, not a proof.** Exchanging `app.db`, `runner.db` or a volume by hand isn't supported; the only way back to an older state is a restore. The app notices what the list above names. An old copy put back within moments of a crash, so that all numbers still fit, isn't noticed, and a message or question may then come twice.

**What a locked app shows.** If the id in `app.db` is this installation's, everything, and backups work. If `app.db` belongs to another installation, only what is wrong and what to do.

### 11.3 Updates

An update that changes a database goes through these steps. The current step is stored in both databases, so a crash continues it.

1. **Update mode.** It passes through the runner's single queue like a Stop, so every launch is either before it or refused, and counts only once the runner has confirmed it. As at every boot (rule 6), it fences every execution whose `start` was never sent, so a launch from before can't start later; the server launches the next generation afterwards. From now on, the runner starts only collectors, copiers and cleaners, for executions from before, the account check after a step that still holds a login, and the address reader; nothing else, also not other kinds that may be repeated. If such a check can't be done, the login is blocked until the owner signs in again.
2. **Empty the house.** No execution of any kind, scripts included, may be alive or waiting to be collected or cleaned up. The app shows what is still there, also steps waiting for a permission; the owner waits or stops them. When all is empty, the runner confirms it and from then on starts nothing at all until update mode ends.
3. **Restart in maintenance, then back up.** The server ends and starts again in a mode in which nothing of it runs but the update page: no jobs, schedules, mail or chat, and webhooks, HTTP triggers and answers get "503, try again later". So no earlier request or job can still write, and nothing that was acknowledged can be missing from the backup. It stays in this mode until step 5 or until the owner cancels. Afterwards it catches up as after any time the app was off: GitHub, GitLab and mail by PLAN 7, Telegram as far back as it keeps messages (24 hours). Slack may drop what was sent meanwhile, so the owner is told from when to when the app didn't listen, on each channel; open questions stay open. The backup needs a confirmed recovery key, so that going back later doesn't lose the secrets. Until here the owner can cancel, which simply ends update mode.
4. **Change the databases,** each in one transaction of its own, `runner.db` first. Changes to `runner.db` only add things that the previous version can leave out, so it can still read **and write** it; a test cancels an update at this point and then launches a step with the old version. If a change fails, that database stays as it was, and the owner starts the previous version again, and can cancel, which ends update mode, since `app.db` is unchanged and the previous version can work with `runner.db`. The transaction that changes `app.db` also stores the version it now needs. **That commit is the point of no return:** from then on, also if the new version crashes or fails its check, `./start` runs only that version or a newer one, and going back means restoring the backup of step 3 with the previous version.
5. **The new version starts,** checks that it can read both, ends update mode and leaves maintenance.

An update that changes no database does only steps 1, 2 and 5.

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

### 12.2 Remote workers (C1)

- The worker opens one TLS connection to the app. Its key pair is made there; the one-time code only gets the public key accepted. Each enrolment has an id of its own (its *incarnation*), stored with every assignment.
- **A lost connection isn't an ending.** Steps go on up to their own limits, which run on the worker's clock. Nothing starts in their place. When the worker is back, it first gets all fences that arose meanwhile, and only then new work. A worker that the owner declared gone is retired for good: if it returns, it must stop everything and enrol anew.
- **What a worker may say.** Only things about executions given to it. Trust checks of code, "who am I" checks and publishing happen on the app's own worker. Archives from a worker are unpacked like files from a hostile step: limits, no links out, no special files. "Cut off this worker" lists every secret and login it has held, to be revoked.
- **Files:** besides the workspace, also the agent's session, the spool, outputs, and what a `lost` attempt left. They arrive under a hash and count only for the current epoch.
- **Logins** are never copied. A login and its lease live on one worker, until the holder is quiet and cleaned, never released by time alone. A step whose logins live on different workers is refused when saving.
- Secrets are written to a file in memory for the step, not into the container's stored settings.
- Workers and app may have different versions: the protocol has a number, the app supports the previous one, and an offline worker updates when it returns.

### 12.3 Machines on demand (C2)

- A provider plugin: `create`, `list`, `destroy`. The intent, with name and label, is journaled first and counts against the limits until it is settled. EC2 takes our id as its idempotency token. DigitalOcean allows two machines with one name, so after a lost reply all machines with the label are listed for several minutes; one is kept, the others destroyed. What was created with it (disks, addresses) is tracked too.
- A machine is destroyed only after its files are collected, or at a deadline, which records the loss.
- After a restore, machines of the original are listed for the owner; nothing is destroyed by itself.
- The provider's key never reaches a worker.

### 12.4 Kubernetes (C3)

- Bare pods with `restartPolicy: Never`, no Jobs, because creating is starting and a controller may start again. A name is unique only while the pod exists, so the grant, bound to the pod's own id, gives the guarantee. A small program of ours, put in place by an init container, asks for it.
- Shim and agent stay in **one** container, as in Docker, since the shim starts the CLI and must be able to end its processes.
- A pod that was deleted by force, or whose node vanished from the list, may still be running. It counts as quiet only when the node's machine is confirmed gone.
- Needs a cluster whose network rules are enforced; that is checked from inside each pod before the grant. Pods may only be created from our own template. The app is one replica with a disk that only one pod can hold.
