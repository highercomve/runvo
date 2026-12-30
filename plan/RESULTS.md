# M0 results

What the first experiments showed, before Runvo was built (milestone M0). Their programs were removed on 2026-12-29; they are in the history up to commit 0562164, folder `m0`.

Machine: Docker 29.10.1, kernel 6.18, ext4. Versions: Claude Code 2.1.358, Codex 0.180.0, agy 1.6.4, OpenCode 2.6.7, pi 1.12.0. Image: Dockerfile. Every run uses the limits of CONTRACTS 6.

| Test | Claude | Codex | agy | OpenCode | pi |
|---|---|---|---|---|---|
| Starts under the shim: read-only system, user 1000, no privileges | pass | pass | pass | pass | pass |
| Agent user can't reach shim socket, records, environment, process or settings | pass | same image | same image | same image | same image |
| Sign in | pass, on the owner's terminal | pass, by device code, started without a terminal | pass, on the owner's terminal | later (owner) | later (owner) |
| Prompt, streamed output, cancel, go on after a cancel | pass | pass | pass | | |
| Permission: ask, allow, deny | pass | pass | pass | | |
| Process killed while a permission waits, then a new container: it asks again | pass | pass | pass | | |
| `ask_human`: call returns at once, turn ends, the answer in a **new container** continues the session | pass | pass | pass | | |
| Our message id and the end of its turn can be found in the session | pass, in the session file | pass, by `thread/read` and in the file | pass, in the session database (our id in the step; the end of the turn still to be mapped) | | |
| Hostile workspace settings run nothing and grant nothing, at start and after a resume | pass, with our flags (finding 2) | pass, if the project is never "trusted" (finding 3) | **fails** when started in the project; pass when started in an empty folder (finding 14) | | |
| Nothing starts a turn by itself after the end (20 s watched) | pass (finding 4) | pass (finding 4) | pass, also with its own timer and background tasks | | |
| Shared skill found | pass | pass, from `~/.agents/skills` | pass, from `~/.gemini/config/skills` | | |
| Two questions at once: waits for both answers, also in a new container | pass | pass | pass | | |
| A message sent just before, at and just after the end of a turn is answered exactly once (6 tries) | pass | pass (finding 9) | pass | | |
| Damaged session: garbage or missing file gives an error within a second, a new conversation works | pass | pass | pass, within 3 s | | |
| Damaged session: file cut short | loads without an error (finding 8) | loads without an error, and had forgotten (finding 8) | gives an error | | |
| Works with our proxy as the only way out | pass | pass | pass | | |
| Provider hosts seen | `api.anthropic.com`; `platform.claude.com` when renewing the login. A Datadog host for telemetry isn't needed: works with only the first two allowed | `chatgpt.com`. `auth.openai.com` when renewing the login (seen in the error test; a real renewal not yet) | needed: `daily-cloudcode-pa.googleapis.com`, and `oauth2.googleapis.com` when renewing the login (tested with only these two). It also tries `aicode`, `www` and `play.googleapis.com` and `lh3.googleusercontent.com`, and works without them | | |
| Goes on from our own record (2.7 MB file plus a shortened message) in a new conversation: knows the owner's wishes, the next action, and finds a detail only in the file | pass | pass | pass | | |
| 30 minutes, four steps on one login, each turn in a new container, 6 killed while working | pass: 439 turns, only 5 killed ones failed, login still valid | not planned: one login per slot | | | |
| Provider errors (fake provider): used-up quota, expired login, overloaded, server error, no network | pass, each told apart (finding 12) | pass, each reported (finding 12) | only no network tested: an error, but a misleading one (finding 15). Quota and others to do | | |
| A write that took effect but reported a timeout, turn interrupted, then our "Continue." with the warning: checks before repeating | pass, 3 of 3 | pass, 3 of 3 | pass, 1 of 1 | | |
| Work limit at 10 calls, then "Go on": no job lost or done twice. Runs with at most 4 calls at once | pass, stopped at 10 (2 runs) | pass, stopped after the running group, at 12 (2 runs, finding 10) | pass, stopped after the running group, at 12 | | |
| Model list for the login (models.ts) | pass, 0.5 s: `initialize` answers with models and effort levels | pass, 0.9 s: `model/list`, with a text for each level | pass, 1.8 s: in `session/new`, level is part of the id | pass, 0.7 s: `opencode models`; without a sign-in only the free ones, no levels | pass, 0.4 s: `pi --list-models` answers that nobody is signed in |
| Activity detail | tool name, input, result, thinking, tokens, limits | command, folder, output, exit code, duration, tokens, limits | tool name, arguments, kind, status, thoughts, tokens | | |
| Every built-in tool can be turned off (no longer required for the main agent) | **pass**: only our tool is left | **pass in another way**: without a working environment nothing can run, at start and after a resume (finding 5) | **not yet**: commands and files can be refused, web search can't (finding 16) | | |
| Four at once on one login, with a forced renewal | pass, 1 round | not planned: one login per slot | pass, 1 round | | |
| The same, one of the four killed after 0.6, 1.2 and 1.8 s | pass, 3 rounds; the login stayed valid | not planned | pass, after 1 and 2 s; the login stayed valid | | |
| Permission open for 115 minutes, then allowed: it goes on | pass | pass | pass | | |

**Limits of these tests.** Hostile settings: hooks, permission rules and MCP servers were tested for Claude and Codex, repository *plugins* only for agy. The permission wait was 115 minutes, not the 2 hours of the matrix. Agents were told what to do in short prompts; real work is longer.

Still to do for both: repository plugins, full inventory of the login folder, and the session after a power cut. Seen only with a fake provider: used-up quota. Tests used Claude Haiku 5.5 and Codex's default model.

## Findings

1. **The agent must not inherit the shim's umask.** The shim's strict mask (0117) made the agent create folders without the execute bit, so OpenCode and Codex failed on their second start. The shim now resets it before starting the agent.
2. **Claude: the locked settings file alone isn't enough.** With project settings loaded, a repository's `bypassPermissions` ran a command without asking, although managed settings were in place. With `--setting-sources ""` it asked. Hooks and MCP servers were blocked in both cases. So that flag is required at every start and resume.
3. **Codex: a project must never be marked as trusted.** In the control test with a trusted project, the repository's MCP server was started. As untrusted, nothing ran.
4. **A process started by the agent with `&` goes on after the turn has ended**, in both CLIs. No turn starts, but files can still change. So a step's files may only be read once its container has stopped, as the plan already says. Later test: ending every process that wasn't there when the turn began stops it, and Claude and Codex work normally in the next turn, our tool included. (In that test Codex's own leftover had already ended by itself.)
5. **Codex can be the main agent when it has no working environment** (`environments: []` at `thread/start` and at every `turn/start`). Switching features off isn't enough by itself, and switching off `code_mode_host` also removes our own tool. Without an environment, its `exec` tool only runs JavaScript with no files, network or processes; commands and `apply_patch` fail, also for sub-agents; our tool works. It still has sub-agents, its own question tool, `goals` and `clock.sleep`, so the driver switches off what it can and ignores the rest.
6. Claude still has its own question tool (`AskUserQuestion`) unless it is switched off. It wasn't used, but the driver should disable it.
7. The files in the home folder belong to the agent user, and root in the container can't read them, since it has no such privilege. Everything that touches them must run as that user.
8. **A session file that was cut short loads without any error**, in both CLIs. Codex then no longer knew the word it was told. So before every resume the driver must look for the last message id and the end of its turn in the file, and go on from our own record if they are missing.
9. **Codex: a message sent while a turn is still running joins that turn**, so one turn can answer two messages. Claude gives each message its own result.
10. **Codex can start many commands at once** (24 in the test), before the driver can stop it. Holding back the extra permissions hides when the others finish; refusing them also cancels the ones that are running. So the running calls finish first. **That isn't enough by itself:** when the agent was told to keep calls overlapping, Claude stopped at 16 and at 24, Codex at 24, agy at 12 and 14. So the plan now has a hard bound (2 minutes or 25 calls over the limit). Tested with a bound of 5 calls over: Claude stopped, with 14 calls open and none of them going on; **in Codex the turn stopped but some running commands went on**, so the shim must also end the agent's processes (that part is not tested yet). "Continue." then finished every job once in both.
11. **Codex loads the account's plugins and their skills into a step** (document templates, sites and more). `features.plugins=false` and `features.apps=false` remove them, and our shared skill stays. The driver must always set both.
12. **How errors look.** Claude: a failed turn still says `subtype: "success"`, so the driver must read `is_error` and `api_error_status` (429, 401, 529, 500, none for no network). Quota comes with `rate_limit_event` and an exact reset time. Codex: `turn.status: "failed"` with `codexErrorInfo` (`usageLimitExceeded` for quota). In this test the reset time was only in the text, so it has to come from the account's rate limits or, if missing, from our own waiting steps. Codex tries for long before it reports: 30 s for server errors, about 160 s without a network. The quota tests used a fake provider, not a really used-up plan.
13. Codex refuses to start with a feature name it doesn't accept, so its version stays fixed and the driver's switches are tested for each version.
14. **agy runs a repository's hooks and MCP servers without asking**, from `.agents/`, when it is started in the project or gets it as an additional directory. That is a [known open bug](https://github.com/google-antigravity/antigravity-cli/issues/1400); its trust setting didn't help. Started in an empty folder (also in one that is mounted read-only, with the `AGENTS.md` text in the prompt, which it followed), with the project's path only in the prompt, nothing hostile ran, at start and after a resume, and real work (run a test, edit, run it again) passed, also with `~/.gemini/config` mounted read-only. Price: the project's own `AGENTS.md` rules aren't read by themselves, so our prompt must include them.
15. agy without a network answers "Unknown model ID" when the model is set. The driver must treat that as "maybe no connection" and not as a wrong setting. A refused permission ends agy's turn without any text, and the rest of the task isn't done; after the message "The owner refused that permission. Continue without it." it did the rest.
16. agy as main agent: commands, files and sub-agents' files were all asked for and refused, but web search ran without asking, although it was on the deny list. That no longer matters: the owner decided on 2026-12-26 that the main agent has tools and may search the web, so agy is a candidate. See the next section for Claude and Codex with tools; agy has not had that test.

Fields in the login files (names only, values were not printed). Claude: access token, refresh token, their expiry times, scopes, plan, limit tier, account and organization ids. Codex: sign-in mode, API key field, id, access and refresh tokens, issuer, client, owner and account ids, last renewal.

## Main agent with tools (2026-12-26)

| Check | Claude | Codex |
|---|---|---|
| Normal conversation: commands, files, internet from a command, web search, our tool | pass | pass |
| Closed conversation (only the provider's hosts through the proxy, web search off): commands, files and our tool work; no internet, no web search | pass | pass |

Not tested yet: `gh` and `glab` in it, and the server keeping strangers' text out of a normal conversation (there is no server yet).

## Platform tests

| Test | Result |
|---|---|
| Per-execution networks (networks.sh, proxy.ts, netclient.ts) | **Pass**, 50 of 50. Created in 2.2 s, the proxy joined all in 1.5 s, nothing left behind. Each step reached only its own listed host. Refused: the sibling's host, other ports, a neighbour, the proxy's address in the neighbour's network, the machine by LAN address, gateway and `docker0`, names that lead to a private address, and direct internet and DNS. The machine's **real** public address, found with `tailscale netcheck`, is refused by the proxy by name and by number, and can't be reached directly; as a control, a proxy that doesn't know it lets it through, so the list is needed. Needs `--internal`, `gateway_mode_ipv4=isolated` and an own /28 for each network |
| Two Tailscale nodes (tailscale.sh) in containers without any privileges | Public one, asked from outside through Funnel: `/hooks/*` and `/answer/*` answer, everything else 404. Private one: no public DNS entry and no answer from outside. The owner opened the private one on an Android phone, with Tailscale on. **Pass** |
| Name in the TLS greeting (tlscheck.ts) | **Pass**: another name than the one asked for, no name, or no TLS is refused; the same name works, also when it arrives in small pieces. Claude, Codex and agy work through it. The network test above still passes 50 of 50 |
| Lost replies and Stop fence (kill.ts, runner.ts): the runner killed at random, 12% of Docker's replies lost and 12% of the requests up to 1.8 s late | **Pass**: 210 kills, 293 launches, 6 at once. No step started twice, none ran after it was reported over, every container removed. 218 earlier kills also gave no double start. As a control, a runner that breaks one rule was caught in 2 of 3 runs, so this test finds such mistakes often, not always. Waiting times were shortened. Not covered: epochs, networks, update mode, a real power cut |
| Disk without a free block or inode (diskfull.sh), real ext4 in a file | **Pass**: both databases with room inside made every commit (5,000 and 1,000 per case), the slowest in 33 ms, and were intact afterwards. A normal SQLite file failed as soon as no block was free. Cases: full by data during writing, a deleted file still open, no inodes, no inodes and no blocks. Room came back when the step ended. The two parts missing here are in the next row |
| Steps that fill the disk, with a small runner that measures 10 times a second (volfull.sh): into the `VOLUME` of their image, into `/tmp`, into a deleted file still open, with empty files | **Pass**: the filling step was stopped after 0.4 to 0.7 s and the other step went on; both databases made every commit; after the step's folders were removed the room was back; no unnamed volume was left. The disk was full or nearly full by then, since a fast disk fills faster than anything can measure, and in two cases the step had already ended with "disk full" by itself. So other steps can see a short "disk full" too. The step with the deleted file was named by the test, not found by measuring its folder, where it can't be seen (CONTRACTS 6: then all steps are stopped) |
| A Docker whose own disk is completely full (dockerfull.sh, a separate Docker 29 on a small ext4 disk) | Without a free block or without a free file entry, Docker still answers and still stops containers. **It can't start a new one** in either case; without a free file entry it can't even create one. After a plain process had deleted the step's files, everything worked again. So the runner deletes files itself (CONTRACTS 1) |
| An image with its own health check and entrypoint | Started plainly, both ran, and the health check wrote a file beside the script. Started as CONTRACTS 8 says (own entrypoint, health check off), neither ran |

## Tools inside steps (2026-12-26, added in draft 30)

| Check | Result |
|---|---|
| One folder of an image mounted into another container (Engine 29.10.1, user 1000, no capabilities) | Works, read-only |
| `gh` 2.106.0 with a read-only login folder (fake token, on the host) | Reads it and tries to call GitHub |
| Sign-in without a local browser | Both offer it in their help: `gh auth login --web`, `glab auth login --device`. Not run yet |
| `gh`/`glab` in Alpine and Debian steps, real login, writes, `glab` renewal with two steps | To do |
