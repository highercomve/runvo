<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.svg">
  <img alt="Runvo" src="brand/logo.svg" height="48">
</picture>

Runvo is a software factory for your own computer: it runs pipelines of scripts and AI agents in Docker. See [one night with it](https://highercomve.github.io/runvo/).

AI agents can work for hours, but somebody still has to watch them: they stop to ask, the computer restarts in the middle of a step, and the agent that wrote the code is the one saying that it works. Runvo sends the question to you, never runs a step twice by surprise, and lets another agent and real tests check the work.

## Quick start

You need [Docker](https://docs.docker.com/engine/install/) with Docker Compose, Git, and your own subscription for at least one of Claude, Codex or Antigravity. For your phone you also need a free [Tailscale](https://tailscale.com) account.

### 1. Install and start

```sh
git clone https://github.com/highercomve/runvo.git
cd runvo
./setup    # builds the images, the first time takes a few minutes
./start    # prints the address, for example http://localhost:8080
```

Get your setup code with `./start logs server`, open the address in your browser, and enter the code with a name and a password of at least 12 characters. The code works for 15 minutes. The first page then shows what comes next: save your recovery key, make a project, run an example.

### 2. Sign in to the agents

You don't have to install Claude Code, Codex or Antigravity on your computer: Runvo brings them in its own containers. They use your subscriptions, not API keys.

Open **Agents** and choose **Sign in** beside each one that you have. A terminal opens in the page, with a button for the sign-in link above it.

| Agent | What you do |
|---|---|
| **Claude** | Open the link, allow access, copy the code you get, and paste it into the terminal in Runvo |
| **Codex** | Open the link and enter the code that Runvo shows above the terminal |
| **Antigravity** | Open the link, choose your Google account, copy the code you get, and paste it into the terminal in Runvo |

The agent then says **Ready** and lists its models. One of the three is enough to begin.

To use **Chat**, also choose your **Main agent** at the top of the same page and sign in there. Chat has a sign-in of its own, so that it never waits for a pipeline. If steps should use `gh` or `glab`, sign in to them under **Agents → Tools**.

### 3. Connect your phone with Tailscale

Tailscale gives Runvo a private address that only your own devices can open. It runs in Runvo's container, so nothing has to be installed on the computer.

1. Run `./start` again, open the sign-in link that it prints, and choose your Tailscale account.
2. In Tailscale, turn on **MagicDNS** and **HTTPS Certificates** on the [DNS page](https://login.tailscale.com/admin/dns), and allow **Serve** if `./start` prints a link for it.
3. Run `./start` once more. It prints your private address, such as `https://runvo.<your network>.ts.net`.
4. Install Tailscale on your phone, sign in with the same account, and open that address.

If it doesn't open, see [Private address with Tailscale](#private-address-with-tailscale).

### 4. Use the desktop app

The desktop app is optional. It is a window around the same pages, with a tray icon and notifications of your system. Everything also works in the browser. It has been tried on Linux (x64) so far.

You need [Bun](https://bun.sh) and these system packages:

| System | Packages |
|---|---|
| Debian, Ubuntu | `libwebkit2gtk-4.1-0 libayatana-appindicator3-1 libnotify-bin libglib2.0-bin` |
| Arch | `webkit2gtk-4.1 libayatana-appindicator libnotify glib2` |

1. Install Hutch, the tool that builds the app. Then open a new terminal.

   ```sh
   curl -fsSL https://hutch.blackboard.sh/hutch/install.sh | sh -s -- --version 0.31.0
   ```

2. Build the app in the `runvo` folder:

   ```sh
   bun install
   cd apps/desktop
   hutch electrobun build --env=dev
   ```

3. Open it. `RUNVO_FOLDER` is the folder where you ran `./setup`:

   ```sh
   RUNVO_FOLDER=~/runvo build/dev-linux-x64/Runvo-dev/bin/launcher
   ```

If Runvo isn't running yet, the app starts it. Closing the window leaves the icon in the tray, with **Open Runvo**, **Quit** and **Stop Runvo and quit**. After **Quit**, Runvo goes on running, so your phone and your schedules still work.

For notifications, sign in and choose **Inbox → Notifications → Turn on**. To open a Runvo on another computer, give its address instead of a folder: `RUNVO_ADDRESS=https://runvo.<your network>.ts.net`. After an update of Runvo, build the app again. More is in [apps/desktop](apps/desktop/README.md).

### 5. If you want more

- **Start pipelines from GitHub or GitLab:** `./hooks on` opens a public address for their messages only. See [Start pipelines from GitHub](#start-pipelines-from-github).
- **Use Runvo in the terminal**, or let Claude Code, Codex and Antigravity use it: see [Use the command line](#use-the-command-line).
- **Update:** run `git pull`, then `./update`. See [Update](#update).

## How it works

A pipeline is a list of steps in one YAML file. A step is a script, an AI agent or an approval, and steps can run side by side:

```yaml
version: 1
name: Build and release
inputs:
  task: { type: string, required: true }
steps:
  - id: build
    type: agent
    agent: claude
    prompt: "${{ inputs.task }}"
  - id: checks
    parallel:
      - { id: review, type: agent, agent: codex, prompt: "Find what is wrong." }
      - { id: tests, type: script, image: "node:24", run: npm test }
  - id: ok
    type: approval
    message: Release this?
  - id: release
    type: script
    image: "node:24"
    run: ./release.sh
```

```mermaid
flowchart LR
  you["You: browser, phone, command line"] --> server["Server: pages, rules, SQLite"]
  server --> runner["Runner: the only program that can use Docker"]
  runner --> step["One container for each step"]
  step --> proxy["Proxy: only allowed hosts"]
  proxy --> internet["Internet"]
```

- **The server can't use Docker.** It faces the web, and Docker access means control of the whole computer. The runner has that access, but no network port, and it takes only a few fixed requests.
- **Written down first, then started.** The runner notes that it is about to start a container before it asks Docker. After a crash it knows whether the step can have started, and never starts the same container again.
- **Unclear means ask.** If nobody can know how a step ended, Runvo shows it as "unclear" and waits for you.
- **Rules are separate from everything else.** What happens next in a run is calculated without a database, a clock or Docker, so tests can try every order of clicks, crashes and late messages.

### When a script cannot run its check

If a prerequisite is unavailable, print one short line that names it and exit with code `75`.
For example:

```sh
printf '%s\n' 'Chromium is missing. Install the browser and try again.' >&2
exit 75
```

Runvo shows **Couldn’t check** and the script’s last line. If the step allows retries, Runvo
tries again after one minute and, if needed, five minutes later, within the step’s retry limit.
Use the check’s usual failure code when the check ran and found a problem. In conditions and run
triggers, use `couldnt_check` to match the unavailable result.

For an unattended agent step, set `on_work_limit: fail` alongside `max_tool_calls`. Runvo
reports how many tool calls the step used and ends it when it reaches the limit.

### Where to start reading

| To see | Look at |
|---|---|
| What happens next in a run, and which buttons there are | [packages/core/src/runs](packages/core/src/runs) |
| How a container is started at most once | [packages/runner/src/start/runner.ts](packages/runner/src/start/runner.ts), the function `start` |
| How the server carries the rules out | [packages/services/src/runs](packages/services/src/runs) |
| The packages, and which may use which | [plan/LAYERS.md](plan/LAYERS.md) |
| What must always hold | [LAWS.md](LAWS.md), checked against the models in [plan/model](plan/model) |
| Tests that stop the programs at the worst moment | [tests/crash](tests/crash) |
| The pipelines that build and check Runvo itself | [plan/pipelines](plan/pipelines) |

## Start Runvo

1. Get Runvo and run setup in its folder:

   ```sh
   git clone https://github.com/highercomve/runvo.git
   cd runvo
   ./setup
   ```

   This creates an installation id, picks a free local port and a Tailscale name, builds the images (recording the helper image id in `.runvo.env`), marks the volumes, and creates the databases. If setup is interrupted, run `./setup` again to finish it.

2. Start the app:

   ```sh
   ./start
   ```

   `./start` prints the local address (for example `http://localhost:8080`), which works right away, and waits up to a minute for Tailscale to print its sign-in link or private address. When the private address is ready, it saves `RUNVO_PRIVATE_ADDRESS` in `.runvo.env`. After an owner account exists, it restarts the server. During first-time setup, run `./start` again after entering the code to enable the private address.

3. On first start (before an owner account exists), view the setup code with:

   ```sh
   ./start logs server
   ```

   Open the local address and enter the setup code shown in the log (valid for 15 minutes).
   If it expires, run `./start stop`, then `./start` to get a new code.

You can run more than one Runvo installation on the same Docker host. Each gets its own id, volumes, local port, and Tailscale name (`runvo`, `runvo-2`, and so on). Copying an installation folder and starting the copy is refused so two instances never share the same volumes.

**About** under **Settings** on the overview shows which version of everything is running; `runvo version` shows the same on the command line.

## Back up and restore

Open **Backups** from the overview to see the last attempt, disk space, and the command to restore each file. Runvo backs up daily at 04:00 in your time zone once you confirm a recovery key. Choose **Off**, **Daily**, or **Weekly on Monday**, or use **Back up now**. Runvo catches up once after downtime and skips writing another archive when the contents are the same.

Backups are compressed with zstd, checked and saved in `backups/` beside the installation. Runvo keeps the newest three automatic backups and one from each of the previous two weeks when available. The automatic limit is 2 GB by default and at most one tenth of the disk’s free space. If the newest automatic backup alone exceeds the limit, Runvo keeps it and pauses automatic backups. The overview links to a failed or overdue backup. Devices with notifications enabled get one alert while the problem persists.

To put the folder on another disk, create the directory and run `./setup backup-folder /path/to/backups`, then `./start` to use it. The server gets access to that directory. Existing backup files stay where they are. For an older shell backup already in the chosen folder, give Runvo read access with `sudo chgrp 2000 -- /path/to/backup.rvb && chmod g+r -- /path/to/backup.rvb` if the page shows “Seal unknown.”

Run `./backup` to save to `backups/`, or `./backup <folder>` to choose a destination for that command. It works while Runvo is running or stopped and reports whether the file is sealed. After a successful update, `./update` keeps its newest three backups in the configured folder. Runvo keeps manual backups until you remove them.

Backups include the skills saved in the app. They leave out agent logins and the runner’s `agent-shared` cache. Keep the backup file and your recovery key somewhere safe.

To restore, copy the file to a fresh Runvo folder and run the command from **Backups**, or use `./setup --from <backup-file>`. Enter the recovery key when asked. For a backup without a seal, read the warning before continuing. Then run `./start`. The restored copy starts in standby, with schedules and automatic backups paused. Turn off the original with `./setup stop <installation-id>`, then open **Go live** in the restored copy and confirm the original is off.

## Steps and the internet

Steps can only reach allowed hosts over **HTTPS on port 443**. Plain `http://` requests through the proxy are refused with `405 Method Not Allowed`.

## Use code from a repository

To let a pipeline check out code, add the repository address (`https://host/owner/name`) under **Repositories Runvo may use** on the project page. For a private repository, first save a token under **Connections and secrets** (GitHub or GitLab, with permission to read that repository) and use the name of that connection instead of `public`. Then set `workspace` in your pipeline YAML:

```yaml
version: 1
name: Test a repository
workspace:
  connection: public
  repo: "https://github.com/owner/repo"
  ref: main
steps:
  - id: check
    type: script
    image: alpine:3
    run: ls -la
```

## Use a secret

Save it under **Connections and secrets**, for one project or for all. A step gets only the secrets it names, as environment variables:

```yaml
steps:
  - id: publish
    type: script
    image: alpine:3
    secrets: [API_TOKEN]
    run: ./publish.sh
```

The value is encrypted, never shown again, and hidden in logs, results and the names of saved files. Your script can still send it anywhere it may connect to, so give it only to steps you trust. The content of files that a step saves is not changed: don't write a secret into them.

## Save your recovery key

Open **Recovery key** in the app and save the key somewhere outside this computer. It seals your backups, and only with it does a restored copy get your secrets back. Runvo shows it once.

## Private address with Tailscale

You need a free Tailscale account. Nothing has to be installed on the computer, because Tailscale runs in Runvo's own container. It works beside a Tailscale already installed there, even with another account.

The app starts even before you sign in to Tailscale. Until then, it listens on localhost only.

1. **Choose the account.** A personal one is best. If you share your network with others, limit the app's address to your own devices in Tailscale's access rules.
2. **Sign in.** Open the link printed by `./start` (or run `./start logs tailscale`) and confirm you are using the right account.
3. **Allow Serve and HTTPS.** Enable *Serve* with HTTPS certificates in Tailscale. Then open the [DNS page](https://login.tailscale.com/admin/dns) and turn on **MagicDNS** and **HTTPS Certificates** if they are off.
4. **On your phone,** install Tailscale, sign in with the same account, and switch it on.
5. **Open the private address:** `https://runvo.<your network>.ts.net` (or `runvo-2` for a second installation). The first time can take a few seconds while the certificate is created.
   - If you see `DNS_PROBE_FINISHED_NXDOMAIN`, check that MagicDNS is on and Tailscale is turned on for your phone. Toggle Tailscale off and on, or set Android's *Private DNS* to Automatic.

## Start pipelines from GitHub

GitHub must reach Runvo to say that something happened. `./hooks on` opens a public address for that with Tailscale Funnel. Only `/hooks/` answers there; the app stays private.

1. Run `./hooks on` and open the link it shows. This adds a computer named `runvo-hooks` to your Tailscale account. Allow Funnel if Tailscale asks. The first start can take a few minutes.
2. In the Tailscale admin console, choose **Disable key expiry** for `runvo-hooks`. Otherwise it stops when its key expires, by default after 180 days.
3. Under **Connections and secrets**, save a GitHub token that can read the repository.
4. On the pipeline's page, add a GitHub trigger: the repository, the events and which values go into which inputs.
5. Runvo then shows an address and a secret, once. In GitHub, open the repository's **Settings → Webhooks → Add webhook**, paste both and choose `application/json`. Pick **Let me select individual events** and tick the ones that Runvo names beside the address, for example **Pull requests**; others start nothing. The trigger shows **Connected** after GitHub's test call.

For **GitLab**, save a GitLab connection with the site's address and a token that can read the project, and add a GitLab trigger with the whole project path, such as `group/subgroup/project`. In GitLab, open the project's **Settings → Webhooks**, paste the address, put Runvo's secret into **Secret token** and tick the triggers that Runvo names. The trigger shows **Connected** after the first call, for example from GitLab's **Test** button.

`./hooks off` closes the public address and signs `runvo-hooks` out.

## Use the command line

To build the program (needs [Bun](https://bun.sh)), run this in the project folder and then move the file to where your programs are. Don't name another folder in `--outfile`: Bun 1.3.5 then writes a broken file.

```sh
bun install
bun build --compile apps/cli/src/main.ts --outfile runvo
mv runvo ~/.local/bin/
```

Create a limited key in the web app under **Keys**, then connect once (the key is stored in `~/.config/runvo/` with mode `600`):

```sh
runvo connect https://runvo.<your network>.ts.net
```

You can also pass the key on standard input:

```sh
runvo connect https://runvo.<your network>.ts.net < key.txt
```

Common commands:

```sh
runvo projects
runvo pipelines [project]
runvo check pipeline.yaml
runvo start <pipeline> --input name=value --watch
runvo runs [project]
runvo watch <run>
runvo stop <run>
runvo resume <run>
runvo restart <run>
runvo version
```

Add `--json` for scripts, or `--help` for all options. While watching, `Ctrl+C` only stops watching; the run keeps going on the server.

The exit code is 0 only if the command worked, and with `watch` or `--watch` only if the run succeeded. While Runvo or the project is paused, a key can stop runs, but not start, resume or restart them. Without `https://`, only `http://localhost` is accepted, so that nobody can read your key on the way.

### Use Runvo from Claude Code, Codex or another agent

In **Keys**, choose **Use everything**. Choose **All projects** for shared settings and server-wide operations, or pick the projects the agent should manage. Connect once from the agent's computer. Use your server's private address in place of the example.

```sh
runvo connect https://runvo.example.ts.net
```

For Claude Code

```sh
claude mcp add --transport stdio --scope user runvo -- runvo mcp
```

For Codex

```sh
codex mcp add runvo -- runvo mcp
```

For any other MCP client, register a **stdio** server with command `runvo` and argument `mcp`. For a client that reads JSON configuration

```json
{
  "mcpServers": {
    "runvo": { "command": "runvo", "args": ["mcp"] }
  }
}
```

Ask the agent to use `find_operations` and `describe_operation`, then `read` or `change`. Give a change a UUID in `requestId` and reuse it if the reply is lost. For a delete, set `confirm` to the target's name. For Stop everything, use `"everything"`. To include an attachment, pass its base64 bytes as `data` to `change` with `chat.upload`. Read pipeline YAML with `pipeline.get` or fetch artifact bytes with `get_artifact`.

The same operations work in a terminal.

```sh
runvo operations schedule
runvo describe trigger.switch
runvo call project.list
runvo call project.save '{"name":"Example"}'
```

The owner handles permissions, approvals, work limits, Continue anyway, knowledge decisions, checked tool images, credentials, key rights, account security and going live. The agent can start a provider sign-in and give the owner a link to finish. Keys with the earlier rights continue to use the original tools.

## Run on a cloud machine

To run Runvo on a single cloud VM (private through Tailscale), or to move your installation there from your computer, follow [docs/cloud.md](docs/cloud.md).

## Update

From your installation folder, get the new version and run the update.

```sh
git pull
./update
```

Runvo builds the new images, waits for active work to finish, and holds new launches in the queue. Use `./update --stop-runs` to stop active work and proceed. You can also update a stopped installation. Afterwards **About** shows the new version, its commit and the time of the update.

When the databases need to change, Runvo enters maintenance and saves a backup in `backups/`. Confirm a key on the **Recovery key** page before updating. To proceed with an unsealed backup, use `./update --without-recovery-key`. A restore from that backup cannot recover saved secrets or verify the backup's authenticity.

Run `./update` again after a crash or power loss. Press Ctrl+C or run `./update cancel` to cancel before the app database changes. After that, finish with `./update`. To go back to an earlier version, restore the backup into a new installation.

### Deploy Runvo with your approval

Runvo can update itself after your yes. A pipeline collects the proof and asks you. A small program on your computer, outside Runvo's containers, first tries the update on a throwaway copy, and after your approval does the real one. It works on Linux with systemd and is off until you switch it on.

Set it up once:

1. In the installation folder, run `bun install --frozen-lockfile`. Keep that folder clean: no changed files.
2. In Runvo, save `plan/pipelines/deploy.yml` as a pipeline. Add `https://github.com/highercomve/runvo` under **Repositories Runvo may use**.
3. Under **Connections and secrets**, save the secret `GITHUB_TOKEN` for that project. It must be able to read the repository. In the pipeline, `DEPLOY_STATUS_PUBLISHER` is the GitHub name that `gh` uses on this computer. `gh auth status` shows it, and that account must be allowed to write commit statuses. Change it if yours is another one. Don’t save it as a secret: Runvo would then hide that word everywhere.
4. Under **Keys**, create a key with **Read only** for that project, with **Propose pipelines** off.
5. Run `loginctl enable-linger`, so that the program also runs while you are signed out. Then run `./deployer on` in the installation folder. It asks for the key and for the pipeline's id, which is the last part of the pipeline page's address.

To deploy, start **Deploy Runvo**. Leave the commit empty for the newest `main`. After the trial update the run shows the proof and asks you. When you approve, Runvo restarts and is away for a few minutes. The result is in `.runvo/deploys.log`, and **About** shows the new version.

`./deployer status` shows whether the program runs. `./deployer off` removes it and its saved key. It never restores a backup by itself.

## Forgot your password

While Runvo is running, run `./setup password` in your installation folder. It asks for a new password twice and signs out all browsers; keys, projects, runs and secrets stay.

## Chat with your main agent

On **Agents**, choose Claude, Codex or Antigravity under **Main agent**. Sign in for Chat, then select a model and effort from the CLI and save. Open **Chat** from the main menu and start a conversation.

Write in the box at the bottom. **Enter** sends, **Shift+Enter** begins a new line; on a phone Enter begins a new line. What you haven't sent stays in this browser, also after a reload.

Messages wait in order while the agent works. They stand above the box with **Send now**, **Edit** and **Remove**. **Send now** (Ctrl+Enter in the box) ends the running turn and starts this message; the others stay in order behind it. The red **Stop** button, or Escape twice in an empty box, ends the turn and marks waiting messages **Not sent**. Use **Send** beside such a message to try it again, or **Remove** to discard it.

Ask about failed runs, start a pipeline, or ask the agent to draft pipeline YAML. The agent can read Runvo directly. For changes it puts a card in the conversation with the values Runvo will use. Review the card and choose **Do it** or **No**. Starts show a live run card, and the agent can follow up when the run ends or needs you. Runvo hides text from untrusted runs, runs marked Run as trusted, and events by strangers.

**Do it without asking** lets the agent make eligible changes in the current conversation immediately. A web page or a log the agent reads could trick it into making a change. Deletes, app-wide settings, and **Stop everything** still ask. A step that may already have run needs a fresh press before it can run again. Approvals, permissions and work limits for a run use the same decisions as the Inbox.

When the agent asks a question, choose an answer or enter your own. Use number keys to select choices. On a focused choice, Enter selects it. Use **Next question** or **Send answers** to continue. You can also reply in the message box.

**Secrets:** use the key beside the paperclip, or answer a **Secret request** card from Claude, Codex or Antigravity. Enter values in the protected fields and choose **Give it** or **No**. Chat can offer to move a detected token or password out of the message box.

- **Use once here** gives the agent file paths for the current turn or the next one. The files live in container memory and expire when the turn ends, when you stop it, or after 15 minutes. Runvo masks known values in the output it records. A value the agent prints can reach its provider. After a turn with a temporary secret, the container closes and the agent’s own session is deleted. The next turn starts from Runvo’s masked conversation record.
- **Save in Runvo** stores the value in the selected project's vault and tells the agent only the name. The card marks replacements. If there are several fields, the saved secret is a JSON object keyed by field name.
- The agent waits up to five minutes. An open card expires after 24 hours. If a temporary answer is lost, the card says **Ask again**. Give answers in Runvo. Telegram, Slack and email cannot receive them.
- To send these notices to a webhook, enable **Also for secret requests in Chat or the Inbox** on its address. The message gives a link to Runvo.
- From `runvo mcp`, a **Use everything** key can call `request_secret` to ask you to save a new credential in the Inbox. The program gets the saved name after you approve it. The tool waits up to 50 seconds. If it returns an open request, use `get_secret_request` with the returned ID or retry with the original `requestId`.

**Model:** press the model beside **Send** to choose another agent, model or effort for this conversation. It counts from your next message. Another model of the same agent goes on in the same session. Another agent begins a new session with the record of the conversation. **Use for new conversations** also changes the choice on the Agents page.

**Attachments:** use the paperclip, paste, or drop files on the conversation. On a phone you can also take a picture. A message can have 20 files, together up to 100 MB: pictures (PNG, JPEG, GIF, WebP) up to 10 MB each, other files up to 50 MB. The agent finds them in its folder under `attachments/` and sees pictures directly. Only you can open them, after signing in. They are part of backups and are removed with their message, with the conversation or after 90 days; files that you never send are removed after 24 hours.

Chat history is kept for 90 days. The files and the session of the agent stay as long as the conversation is used: they are removed 90 days after its last message, or when you delete it. A restore keeps the conversation history. Sign in for Chat again on the restored installation.

## Logs and stop

View logs:

```sh
./start logs
```

Stop Runvo:

```sh
./start stop
```

## Make an image for your tool

Build and push a Linux image for the runner's architecture. Put the static programs directly in `/tools`. In **Agents → Tools → Add a tool**, enter the registry image and command names. Runvo checks the programs offline and shows the digest for approval. To update a tag, check it again and approve the new digest.

This Dockerfile provides `jq` without a login. The checksums are from the [jq 1.8.1 release](https://github.com/jqlang/jq/releases/tag/jq-1.8.1).

```dockerfile
FROM --platform=$BUILDPLATFORM alpine:3.23 AS download
ARG TARGETARCH
RUN apk add --no-cache curl && mkdir /tools && \
    case "$TARGETARCH" in \
      amd64) checksum=020468de7539ce70ef1bceaf7cde2e8c4f2ca6c3afb84642aabc5c97d9fc2a0d ;; \
      arm64) checksum=6bc62f25981328edd3cfcfe6fe51b073f2d7e7710d7ef7fcdac28d4e384fc3d4 ;; \
      *) exit 1 ;; \
    esac && \
    curl -fsSL "https://github.com/jqlang/jq/releases/download/jq-1.8.1/jq-linux-$TARGETARCH" -o /tools/jq && \
    echo "$checksum  /tools/jq" | sha256sum -c - && chmod 755 /tools/jq
FROM scratch
COPY --from=download /tools /tools
```

Push it as, for example, `registry.example.com/tools/jq:1`. Add it as `jq` with **No login** and empty host lists, then use `tools: [jq]` in a step.

To see how a tool with a login is packaged, this example uses the GitHub CLI under the separate name `github-user`. The CLI's `api user` command uses the [authenticated user endpoint](https://docs.github.com/en/rest/users/users#get-the-authenticated-user).

```dockerfile
FROM --platform=$BUILDPLATFORM alpine:3.23 AS download
ARG TARGETARCH
RUN apk add --no-cache curl && mkdir /tools && \
    case "$TARGETARCH" in \
      amd64) checksum=5dcc4e282b9c22c0d31c217805976448c966cfc56c20157c78385a8a62c93cf0 ;; \
      arm64) checksum=c554878f62506c88464ef94474322d899dfb30468bb234f23e2355e8e1613cb2 ;; \
      *) exit 1 ;; \
    esac && \
    release="gh_2.85.0_linux_$TARGETARCH" && \
    curl -fsSL "https://github.com/cli/cli/releases/download/v2.85.0/$release.tar.gz" -o /tmp/gh.tgz && \
    echo "$checksum  /tmp/gh.tgz" | sha256sum -c - && \
    tar -xzf /tmp/gh.tgz -C /tools --strip-components=2 "$release/bin/gh" && \
    mv /tools/gh /tools/github-user
FROM scratch
COPY --from=download /tools /tools
```

Use `github-user` for the name and command. Choose **Command in the terminal** and enter these two command lists.

```json
["github-user", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--skip-ssh-key", "--insecure-storage", "--with-token"]
["github-user", "api", "user", "--jq", ".login"]
```

Use **Folder in the home** with `.config/gh`, leave **Login changes by itself** off, and enter `github.com api.github.com` in both host lists. After approving the image, add a named login. Paste the token, press Enter and Ctrl-D, then accept the displayed account. Use this example and the built-in `gh` in separate steps because both programs read GitHub CLI settings.

## Try the app before a merge

Install Chromium with `bunx playwright install --with-deps chromium`. Then use the real app with stand-in data:

```sh
bun run try start day
bun run try size phone
bun run try open new-chat
bun run try record start
bun run try click "New conversation"
bun run try look
bun run try picture chat
bun run try record stop
bun run try problems
bun run try stop
```

Choose `empty` for first use, `day` for the usual data, or `much` for large lists, a long conversation and an update notice. In `empty`, use `type "Setup code" @setup` to fill the stand-in code. The session closes after 15 idle minutes.

Use `open /path`, or the shortcuts `home`, `new-chat`, `project`, `pipeline`, `run` and `conversation`. Use `open new-tab /path` and `open tab 1` for two tabs. `click` takes a label or a `css=` selector and accepts `--double`. Use `type "text"` for the focused field or `type "field label" "text"` to fill one. Use `press Tab`, `press Back`, `press Reload` or another Playwright key, and `wait "text"` for visible text.

`size` also accepts `tablet`, `desktop` or `412x780`. Use `dark` or `light`, `keyboard on|off`, `network slow|offline|normal`, `server stop|start` and `time` for the last command. `server update` shows the page what a person sees during an update and leaves its notice there until the page is loaded again. Pictures and videos go to the run's artifacts or to `test-results/try` locally.

`problems` lists page errors, elements wider than the screen, controls and menus that can't be reached or are covered, and at phone and tablet sizes buttons under 44 px. To see whether a fault was there before your change, use `stop`, then `start day --base main` and repeat the steps: it runs the app of that commit with this tool and the same data.

Use the [page map](tests/try/map.md) to choose what to exercise. Runvo's validation requires four browser reviews with pictures and video for changes that can affect pages. For another web project, use **Try to break it** under pipeline examples or enable **Let agents try the app before a merge** in guided setup. The app starts in Playwright's image, which has Node and npm, so let the start command install everything else, for example `npm ci && npm start`. It has 8 minutes until the app must answer. In either validation pipeline, set the `evidence_origin` input default to your Runvo address for links from GitHub.

## Run the tests

You need [Bun](https://bun.sh) 1.5.

```sh
bun install
bun run check                         # types, lint and layers
bun test packages/core tests/models   # the rules, in about two minutes
```

The crash tests stop the real programs and look at what is left. They need Docker and a small image from this repository. They run in containers of their own and remove them afterwards.

```sh
docker build -t runvo-helper-test -f docker/Dockerfile.helper docker
RUNVO_DOCKER=1 bun test tests/crash/runner.test.ts -t "row 5 "
```

Leave out `-t "row 5 "` to run the whole file. What each row must prove is in [plan/TESTS.md](plan/TESTS.md).

## License

Runvo is free for personal and other noncommercial use under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). You may use, change and share it. Commercial use needs written permission from the owner.
