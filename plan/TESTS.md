# Runvo: tests to write

Sections named here are those of [CONTRACTS.md](CONTRACTS.md). Results so far: [RESULTS.md](../m0/RESULTS.md).

The models already try every order of events for the rules. These tests do it with the real programs: the models' moves are replayed against the engine, and the rows below are killed at the point they name.

## 1. Crash tests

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
| 11 | shim | answer handed to the CLI, before and after its turn ended | The rules of section 3. After a cut-off turn it is never sent again without the owner, and each of the three choices works |
| 12 | either | during a checkpoint | Ends waiting or checkpointed, never both; the answer is not lost |
| 13 | Docker daemon | any step running | Steps reattached, or `lost`, also when Docker shows exit code 255 for them |
| 14 | machine | anything, including power loss just after a step succeeds | As 6 to 13; published files exist and are complete; schedules follow their missed-run rule |
| 15 | setup | during a restore, at any point | The new installation is deleted and made again; the original was never touched |
| 16 | either | during cleanup | Cleanup repeats; nothing still pinned is removed; no network or subnet leaks |
| 17 | either | Restart of a step while later steps and parallel siblings run | Old later results can't publish; siblings finish normally and count |
| 18 | either | reconnecting to a script's log after the host clock moved back; also killed after a short script has ended but before its log was read at all | No line lost or repeated |
| 19 | server | an older `app.db` copied over the current one by hand, as in section 11.2 | Nothing that already ran starts again; the app locks as soon as it tries |
| 20 | runner | before, during and after creating a network | No leaked network; subnet reused only as in section 1 |
| 21 | server | Restart while a paused worker still has an old launch to send | Arriving after the runner recorded the new epoch: refused. Arriving before: it starts and the Restart stops it. The button had named that step, so it runs once more; a Restart from an older page is refused |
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
| 67 | shim | the work limit is reached during a tool call, also while the server is down | The call ends first; then the step waits, and goes on once after the owner's tap. If the shim dies before its note of the pause is on disk: `lost`; after it: the wait is restored |
| 68 | hostile step | its log tells the failure explainer to change or start something | Nothing changes; at most a wrong suggestion is shown. A secret the step wrote into its files never reaches the explainer |
| 69 | server | down while an agent calls `search_knowledge`, or killed in the middle | The agent goes on without it; the step doesn't become `lost` because of it |
| 70 | hostile text | a file tells an agent to save a harmful lesson | It waits for approval, or with automatic saving is only found by searching, marked "unconfirmed" with its source; it never appears in another project |
| 71 | - | a condition asks about a step that was skipped, or failed and was tolerated; and about a missing field of a step that succeeded | Skipped in the first two cases, also with `not`; failed in the last. The example of PLAN 4.5 succeeds when the review passes |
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
| 80 | machine | power fails after a script ended with 0, before its files were synced | `lost`, never `succeeded` with cut-off files |
| 81 | server | Restart while a result is being published, then Stop before the epoch is raised | The result stays, the run is held, Resume starts the next step |
| 82 | shim | an old `finish` or `checkpoint` arrives after the agent has worked again and asked something | Refused; the question is shown and the step waits |
| 83 | shim | a second crash just as the agent is told that an allowed action may have run | The next Resume tells it again |
| 84 | setup | killed between creating the two databases | Not ready; `./setup` goes on. A database missing later locks the app |
| 85 | - | a volume with another installation's marker is mounted | Locked, and nothing at all is written into it |
| 86 | machine | power fails while the step after a finished one runs | It is `lost` and starts again only after a tap, or with `replay_safe` |
| 87 | server | a question expires with `fail`, or a Stop closes it, then Resume | The agent is told that it was closed; it asks again, or decides knowingly |
| 88 | - | `fail_fast` stops a step with `retry`, which fails by itself at that moment | It isn't tried again |
| 89 | - | a script writes to its error output at once | The marker is found; the step succeeds |

`lost` retries by itself only for scripts with `replay_safe: true`.

## 2. What every CLI must pass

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

