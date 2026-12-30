# What to try

Each entry gives the route, the action and what to check. Use the in-memory worlds.

`/` — Home or first use.
Set up the empty world, sign in, or open a project or recent run in day.
The right page opens and a signed-out visitor sees no owner data.

`/` — Home → Overview in day.
Open Pause everything, pause with a note, then use Go on.
The pause and note are visible, and the pause clears when work goes on.

`/` — Home → Overview in day.
Open Stop everything, cancel, then reopen and confirm.
Cancel leaves work alone. Confirm stops live work and pauses new automatic starts.

`/` — Home → Projects in day.
Create a stand-in project and open it from Home.
The new project appears once and opens to its own page.

`/` — Home → Settings in day.
Sign out, reload Home, then sign back in with the stand-in owner's password.
The signed-out page hides projects and runs. They return after sign-in.

`/keys` — Settings → Keys.
Create a stand-in limited key and revoke it.
The chosen access is shown and revocation removes access.

`/connections-and-secrets` — Settings → Connections and secrets.
Save a stand-in connection or secret, edit its scope, then remove it.
The name and scope are shown and the saved value stays hidden.

`/recovery-key` — Settings → Recovery key.
Open and dismiss the key flow using stand-in data.
The recovery instructions are readable and a saved key cannot be revealed again.

`/backups` — Settings → Backups.
Inspect history and open the restore instructions.
The state and the next action remain clear.

`/about` — Settings → About.
Read build details, including at phone width.
Long versions wrap and the page stays readable.

`/go-live` — Settings → Go live on a standby installation.
Read the confirmation before proceeding.
Going live requires the owner's confirmation.

`/notifications` — Settings → Notifications.
Change notification choices and reload.
The displayed state agrees with the saved choices and browser permission.

`/inbox` — Main menu → Inbox.
Open a question, an approval, a limit or a suggested lesson in day or much.
The correct item opens and the result survives a reload.

`/chat` — Main menu → Chat, or open conversation.
Start a chat, choose a model, type a draft and reload with the keyboard open.
The menu, message box and send action are reachable even with a notice above them.

`/chat` — Main menu → Chat → Conversations in day.
Search for the stand-in conversation, open it and use Delete. Cancel, then reopen and confirm Delete conversation.
Cancel keeps the conversation. Confirm removes it from the list after a reload.

`/chat` — Open an existing conversation in day.
Open Keyboard shortcuts, dismiss it, then send a message and queue another while it runs.
The shortcuts can be reached by keyboard, and editing or removing a queued message changes only that message.

`/agents` — Main menu → Agents.
Inspect signed-in and signed-out agents and pick a main model.
Account, usage and model choices belong to the right agent.

`/agents/saved` — Agents → Saved agents.
Find a saved agent and open it or start a new one.
The list and controls are usable at phone width.

`/agents/saved/new` — Saved agents → New.
Enter sample instructions and save.
The new agent appears once and reopens with the saved instructions.

`/agents/saved/view/$name` — Open Proof reader in Saved agents.
Inspect versions, edit and save.
The new version appears without losing the old one.

`/agents/tools` — Agents → Tools.
Open the add-tool form and examine the login options.
The form explains what must be supplied and stays usable.

`/agents/tools/sign-in/$terminalId` — Open a tool's sign-in terminal.
Visit it during sign-in and again after it ends.
The terminal has a way back and expired sessions give a clear message.

`/agents/skills` — Agents → Skills.
Add or edit a sample skill and reopen it.
The list and editor show the saved text.

`/agents/knowledge` — Agents → Knowledge.
Search and open a lesson, then inspect its history.
Search results match the query and history belongs to the selected lesson.

`/projects/$projectId/knowledge` — Project → Knowledge.
Add a sample project lesson and inspect its scope.
It reopens in the right project with the saved text.

`/projects/$projectId/knowledge/learning/$execution` — Open learning details from a project run.
Inspect the step's knowledge activity.
The page identifies the execution and explains empty activity.

`/agents/ideas` — Agents → Ideas.
Filter ideas and open one.
The selection and state are visible.

`/projects/$projectId/ideas` — Project → Ideas.
Open the fold-out route finder in day and inspect its details.
Its state and pipeline choices belong to this project.

`/agents/memories` — Open the older Agents memories address.
Follow the page or redirect.
Existing bookmarks still lead to the relevant knowledge.

`/projects/$projectId/memories` — Open the older project memories address.
Follow the page or redirect.
The destination keeps the project scope.

`/agents/sign-in/$terminalId` — Agents → Sign in.
Open the terminal for the signed-out stand-in agent, then return.
The terminal and return action stay reachable and no real login is used.

`/projects/$projectId` — Home → Lantern Trail Editions.
Find a pipeline or run in much and open it.
Long and right-to-left names remain readable and the link opens the right item.

`/projects/$projectId` — Home → Lantern Trail Editions in day.
Pause this project with a note, open another project, then go on in Lantern Trail Editions.
Only Lantern Trail Editions is paused and its banner clears when it goes on.

`/projects/$projectId/setup` — Project → Set up.
Change workflow choices, preview and go back.
Choices survive navigation and the preview shows the expected pipelines.

`/projects/$projectId/setup` — Project → Set up → Checks.
Enable Let agents try the app before a merge, supply a start command and localhost address, and preview validation.
The preview shows the browser steps and the start command and address survive going back.

`/projects/$projectId/pipelines/new` — Project → New pipeline.
Choose an example and switch between form and YAML.
The same pipeline appears in both views and can be saved.

`/projects/$projectId/pipelines/$pipelineId/edit` — Pipeline → Edit.
Change a step and check or save it.
Validation points to the right field and the saved version increments once.

`/projects/$projectId/pipelines/$pipelineId/copy` — Pipeline → Copy.
Rename and save the copy.
The original and copy open as separate pipelines.

`/projects/$projectId/pipelines/$pipelineId` — Open pipeline.
Inspect versions, starts and triggers, and start with stand-in inputs.
The right version and inputs appear in the new run.

`/projects/$projectId/pipelines/$pipelineId` — Project → Pipeline → Start with inputs.
Save a set of stand-in inputs, reload, use the saved values, then delete that preset.
Only the selected preset fills the fields and only that preset is removed.

`/projects/$projectId/pipelines/$pipelineId` — Open a disposable copy of a pipeline.
Open Delete, cancel, then delete the copy and return to the project.
Cancel keeps the copy. Confirm removes it from the list and its past runs stay.

`/runs/$runId` — Open run or follow a project run link.
Pick a step, inspect logs, preview an artifact, and reload or go back.
The selection stays understandable and an interrupted artifact reports an error.

`/runs/$runId` — Open a run waiting for approval in day.
Read the approval and answer it, then reload the run.
The answer appears once and the run shows what happened next.

`/runs/$runId` — Open a running stand-in run.
Open Stop, cancel, then stop it and open Restart.
Cancel leaves it running, Stop ends live work, and restarting opens a new run.
