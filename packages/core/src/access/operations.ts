import type { Action } from "../types";

type Kind = "read" | "change" | "delete";

type Operation = {
  description: string;
  kind: Kind;
  owner?: { reason: string; path: string };
  handoff?: string;
  ownerForSomeInputs?: boolean;
};

const read = (description: string): Operation => ({ description, kind: "read" });

const change = (description: string, ownerForSomeInputs = false): Operation => ({
  description,
  kind: "change",
  ownerForSomeInputs,
});

const remove = (description: string): Operation => ({ description, kind: "delete" });

const owner = (kind: Kind, reason: string, path: string): Operation => ({
  description: reason,
  kind,
  owner: { reason, path },
});

const handoff = (description: string, path: string): Operation => ({
  description,
  kind: "change",
  handoff: path,
});

export const runOwnerDecisions = {
  continue_anyway: "The owner approves continuing after a failure.",
  next_model:
    "The owner answers whether to keep working with a different model after the quota stops a step.",
  accept_explanation: "The owner approves using a failure explanation as evidence for learning.",
} as const;

export function runOwnerDecision(button: string): string | undefined {
  return Object.hasOwn(runOwnerDecisions, button)
    ? runOwnerDecisions[button as keyof typeof runOwnerDecisions]
    : undefined;
}

/** Every action has an agent-facing decision. This is also the full-key allowlist. */
export const operationCatalog = {
  "project.list": read("List projects this key can see."),
  "project.setup": read("Read the choices and current state of guided setup."),
  "project.setup_look": read("Look up a repository for guided setup."),
  "project.setup_preview": read("Preview the changes guided setup will make."),
  "project.setup_save": change("Save guided setup for a project."),
  "project.save": change("Create or rename a project."),
  "project.delete": remove("Delete a project by ID."),
  "project.footer.save": change("Save the footer that Runvo adds to comments and descriptions."),
  "project.footer.dismiss": change("Dismiss the offer to set a project footer."),
  "project.trusted_repos.get": read("List the repositories trusted by a project."),
  "project.trusted_repos.set": change("Set the repositories trusted by a project."),
  "pipeline.list": read("List pipelines in a project or across visible projects."),
  "pipeline.get": read("Read a pipeline and its YAML, including an earlier version."),
  "pipeline.check": read("Validate pipeline YAML."),
  "pipeline.catalog": read(
    "List the agents, tools, secrets and connections available to a pipeline.",
  ),
  "pipeline.propose": change("Send YAML to the owner's Inbox for review."),
  "pipeline.proposal": read("Read a YAML proposal and its status."),
  "pipeline.proposals": read("List pipeline proposals awaiting review."),
  "pipeline.decide_proposal": owner(
    "change",
    "The owner reviews pipeline proposals. Save your own pipeline directly with pipeline.save.",
    "/inbox",
  ),
  "pipeline.save": change(
    "Save pipeline YAML, and optionally switch the pipeline on or off with the on field.",
  ),
  "pipeline.delete": remove("Delete a pipeline by ID and version."),
  "pipeline.examples": read("List example pipelines and their YAML."),
  "pipeline.save_inputs": change("Save or remove a named set of pipeline inputs."),
  "start.now": change("Start a pipeline with inputs."),
  "start.get": read("Read the status of a start request."),
  "start.held": read("List held starts that can be reviewed."),
  "start.release": remove("Start or discard held requests."),
  "run.list": read("List recent runs by project, pipeline or state."),
  "run.get": read("Read the full view and available buttons for a trusted run."),
  "run.press": change(
    "Stop, resume, restart or retry a run or step, or request a failure explanation. The owner approves Continue anyway, switching models after a quota stop, and accepting an explanation for learning.",
    true,
  ),
  "run.log": read("Read lines of a trusted run log from a position."),
  "run.page": read("Read a page of run log or activity."),
  "run.inspect": read("Read run steps, status and questions, with unsafe text hidden."),
  "run.activity": read("Read the known activity of an agent attempt."),
  "run.given": read("Read what a step received."),
  "run.files": read("List artifacts of a trusted run, with download links."),
  "inbox.list": read("List open questions and decisions in the Inbox."),
  "inbox.ignore": owner(
    "change",
    "Ignore unclear steps in the Inbox (mark as read). The owner confirms this.",
    "/inbox",
  ),
  "inbox.move_back": owner(
    "change",
    "Mark ignored Inbox entries unread by moving them back to the open list. The owner confirms this.",
    "/inbox",
  ),
  "inbox.get": read("Read the details of an Inbox item."),
  "inbox.answer": change("Answer an ordinary question from an agent."),
  "inbox.permit": owner("change", "A permission is decided by the owner.", "/inbox"),
  "inbox.approve": owner("change", "An approval is decided by the owner.", "/inbox"),
  "inbox.allow_more_work": owner("change", "A work limit is decided by the owner.", "/inbox"),
  "inbox.finish": change("Tell an interactive step it can finish."),
  "agent.list": read("List agent CLIs and their signed-in accounts."),
  "agent.usage": read("Read an account's usage and quota."),
  "agent.refresh_usage": change("Ask an agent provider for fresh account usage."),
  "agent.choices": read("List the models and efforts offered by an agent account."),
  "agent.sign_in": handoff("Start agent sign-in for the owner to finish.", "/agents/sign-in/"),
  "agent.accept": owner("change", "The owner accepts the agent sign-in.", "/agents"),
  "agent.sign_out": change("Sign an agent account out."),
  "agent.model_lists": read("List named model fallback lists."),
  "agent.save_model_list": change("Create or edit a named model list."),
  "agent.delete_model_list": remove("Delete a named model list."),
  "agent.saved": read("List saved agent definitions and versions."),
  "agent.save": change("Create or edit a saved agent definition."),
  "agent.archive": change("Archive a saved agent."),
  "agent.delete": remove("Delete a saved agent by name."),
  "agent.update_pipelines": change("Update selected pipelines to use a saved agent version."),
  "skill.list": read("List available skills and their revisions."),
  "skill.get": read("Read the files of a skill."),
  "skill.save": change("Create a skill from files or edit its current revision."),
  "skill.switch": change("Turn a skill on or off."),
  "skill.delete": remove("Delete a skill and its unused files."),
  "trigger.text_review": owner("change", "Only the owner reviews text from strangers.", "/inbox"),
  "trigger.decide_text": owner(
    "change",
    "Only the owner can approve text from strangers.",
    "/inbox",
  ),
  "trigger.list": read("List triggers and schedules."),
  "trigger.save": change(
    "Create or edit a schedule or run trigger, or edit a web call or repository trigger. The owner creates or replaces trigger credentials.",
    true,
  ),
  "trigger.check": change("Check the trigger's provider and recover missed events when possible."),
  "trigger.ack_gap": change("Acknowledge the displayed gap in trigger history."),
  "trigger.delete": remove("Delete a trigger or schedule."),
  "trigger.switch": change("Turn a trigger or schedule on or off."),
  "connection.list": read("List connections with their names, hosts and status."),
  "connection.save": owner(
    "change",
    "The owner enters the connection token.",
    "/connections-and-secrets",
  ),
  "connection.test": change("Check a connection using its stored sign-in."),
  "connection.switch": change("Turn a connection on or off."),
  "connection.delete": owner(
    "delete",
    "Deleting a connection also deletes its stored token.",
    "/connections-and-secrets",
  ),
  "secret.save": owner("change", "The owner enters the secret value.", "/connections-and-secrets"),
  "secret.list": read("List secret names and where they are used."),
  "secret.switch": change("Turn a stored secret on or off."),
  "secret.delete": owner("delete", "The owner deletes secrets.", "/connections-and-secrets"),
  "tool.list": read("List tool logins and their status."),
  "tool.names": read("List installed tool names."),
  "tool.definitions": read("List tool definitions and versions."),
  "tool.prepare": change("Check a tool definition and prepare its installation."),
  "tool.install": owner(
    "change",
    "Only the owner can approve a checked tool image.",
    "/agents/tools",
  ),
  "tool.enable": change("Enable or disable an installed tool definition."),
  "tool.remove": remove("Remove an installed tool definition."),
  "tool.save": change("Create or edit a tool login's name, host and project assignments."),
  "tool.sign_in": handoff(
    "Start tool sign-in for the owner to finish in the terminal.",
    "/agents/tools/sign-in/",
  ),
  "tool.accept": owner("change", "The owner accepts the tool sign-in.", "/agents/tools"),
  "tool.test": change("Test a tool login using its stored sign-in."),
  "tool.switch_off": change("Switch off a tool login."),
  "tool.delete": remove("Delete a tool login."),
  "knowledge.search": read("Search knowledge by words, status or project."),
  "knowledge.learning": read("Read a project's learning schedule and status."),
  "knowledge.learning_save": change("Save settings for scheduled learning in a project."),
  "knowledge.learning_start": change("Start a project's learning run."),
  "knowledge.learning_log": read("Read the log for a project's learning run."),
  "knowledge.get": read("Read a knowledge entry, its versions and sources."),
  "knowledge.save": change("Create or edit a knowledge suggestion for owner review."),
  "knowledge.decide": owner(
    "change",
    "Only the owner approves or declines knowledge.",
    "/agents/knowledge",
  ),
  "knowledge.export": read("Download a ZIP of knowledge entries for a scope."),
  "knowledge.link": change("Link two knowledge entries."),
  "knowledge.ideas": read("List ideas and their trials in a project or globally."),
  "knowledge.idea_start": change("Start a pipeline to try an approved idea."),
  "knowledge.idea_link": change("Link a completed run and a published change to an idea."),
  "knowledge.idea_done": change("Mark an idea done or reopen it."),
  "knowledge.idea_answer": change("Record an outcome for a trial of an idea."),
  "knowledge.idea_compare": read("Compare pipeline results before and after an idea."),
  "chat.secret_give": owner("change", "The owner gives a secret in Chat.", "/chat"),
  "chat.secret_answer": owner("change", "The owner decides a secret request.", "/chat"),
  "chat.secret_inbox": owner("read", "Read secret requests in the Inbox.", "/inbox"),
  "secret.request": change("Request that the owner save a secret in the Inbox."),
  "secret.request_status": read("Read the state of a secret request made by this key."),
  "chat.settings": read("Read the main agent's settings and available accounts."),
  "chat.configure": change("Choose the default main agent, model and effort."),
  "chat.preference": change("Mark a model as a favourite or keep its effort."),
  "chat.choose": change("Choose the model and effort for a conversation."),
  "chat.rename": change("Set a conversation's title."),
  "chat.upload": change("Reserve an attachment for a conversation."),
  "chat.drop_file": remove("Remove an unsent conversation attachment."),
  "chat.get": read("Read a conversation with the main agent."),
  "chat.activity": read("Read the details of one main agent activity."),
  "chat.pending": change("Send, edit, move or remove a queued chat message."),
  "chat.delete": remove("Delete a conversation by ID and title."),
  "chat.list": read("List recent conversations with the main agent."),
  "chat.open": change("Open or create a conversation with the main agent."),
  "chat.send": change("Send a message to the main agent."),
  "chat.stop_turn": change("Stop the current turn of a conversation."),
  "chat.without_asking": owner(
    "change",
    "Only the owner lets the main agent change things without asking.",
    "/chat",
  ),
  "chat.answer_owner": owner("change", "The owner answers questions from the main agent.", "/chat"),
  "chat.decide_proposal": owner(
    "change",
    "The owner decides proposals from the main agent.",
    "/inbox",
  ),
  "notification.webhook_list": read("List webhook notifications configured for a project."),
  "notification.webhook_save": change(
    "Save a webhook notification's name and filters. The owner manages its address, signing key and network access.",
    true,
  ),
  "notification.webhook_switch": change("Turn a project webhook notification on or off."),
  "notification.webhook_delete": owner(
    "delete",
    "Only the owner can delete a webhook's saved credentials.",
    "/projects",
  ),
  "notification.webhook_test": change("Send a test notification to a configured webhook."),
  "notification.telegram_status": read("Read Telegram settings and connection status."),
  "notification.telegram_save": change(
    "Change Telegram project and notification preferences. The owner enters the bot token.",
    true,
  ),
  "notification.telegram_switch": change("Turn Telegram notifications on or off."),
  "notification.telegram_remove": owner(
    "delete",
    "Removing Telegram deletes its stored token.",
    "/notifications",
  ),
  "notification.telegram_unlink": remove("Unlink the Telegram chat."),
  "notification.telegram_test": change("Send a test Telegram notification."),
  "notification.status": read("Read browser notification status for a device."),
  "notification.prepare": owner(
    "change",
    "Prepare browser notifications on the receiving device.",
    "/notifications",
  ),
  "notification.enable": owner(
    "change",
    "Subscribe with the device receiving browser notifications.",
    "/notifications",
  ),
  "notification.disable": change("Turn off browser notifications on a device."),
  "notification.desktop_status": read("Check whether this desktop has a notification key."),
  "notification.desktop_switch": owner(
    "change",
    "Only the owner turns on desktop notifications.",
    "/inbox",
  ),
  "notification.desktop_read": read("Read this desktop’s notification messages."),
  "notification.test": change("Send a test browser notification to a device."),
  "person.set_up": owner("change", "The owner enters the setup code and password.", "/"),
  "person.me": read("Read the connected owner's name and ID."),
  "person.sign_in": owner("change", "The owner signs in with a passkey or password.", "/"),
  "person.sign_out": owner("change", "The owner chooses which app sessions to end.", "/"),
  "person.pair": owner("change", "The owner pairs their device or chat app.", "/"),
  "person.keys": read("List the owner's keys and their scopes."),
  "person.make_key": owner("change", "Only the owner creates keys and grants rights.", "/keys"),
  "person.revoke_key": owner("delete", "Only the owner changes who can use a key.", "/keys"),
  "system.status": read("Read whether Runvo is ready, paused, locked or stopping."),
  "system.about": read("Read Runvo and component versions."),
  "system.pause": change("Pause or unpause a project or the whole app."),
  "system.stop_everything": remove("Stop all work across Runvo."),
  "system.space_to_free": read("Preview the space that can be freed."),
  "system.free_up_space": remove("Remove unused run files using the current space preview."),
  "system.settings": read("Read the app preferences."),
  "system.save_settings": change("Change app preferences such as concurrency and file retention."),
  "system.backups": read("List stored backups and the current backup schedule."),
  "system.backup_settings": change("Change the backup schedule and storage budget."),
  "system.backup_now": change("Take a backup now using the saved settings."),
  "system.backup": change("Make a backup and return its file details."),
  "system.standby": read("Read the restore and standby status."),
  "system.go_live": owner(
    "change",
    "The owner confirms that the original server is off.",
    "/go-live",
  ),
  "system.recovery_make": owner(
    "change",
    "The owner creates and keeps the recovery key.",
    "/recovery-key",
  ),
  "system.recovery_confirm": owner(
    "change",
    "The owner confirms the recovery key.",
    "/recovery-key",
  ),
  "system.audit": read("Read the audit trail."),
} satisfies Record<Action, Operation>;
