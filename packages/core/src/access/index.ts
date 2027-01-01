import { operationCatalog, runOwnerDecision } from "./operations";

export * from "./operations";

import type { AccessRules, AccessTable, Action, Caller, Entry, Subject, Verdict } from "../types";

type Line = Partial<Record<Entry, Verdict>>;
const owner: Line = { app: "yes", public_app: "yes" };
const read: Line = { ...owner, cli: "yes", main_agent: "yes" };
const button: Line = { ...owner, main_agent: "needs_button" };
const inApp: Line = { ...owner, main_agent: "needs_button_in_app" };
const bots: Line = { telegram: "yes", slack: "yes" };

const table: AccessTable = {
  "project.list": read,
  "project.setup": read,
  "project.setup_look": read,
  "project.setup_preview": read,
  "project.setup_save": owner,
  "project.save": inApp,
  "project.footer.save": button,
  "project.footer.dismiss": button,
  "project.delete": inApp,
  "project.trusted_repos.get": { ...owner, cli: "yes", main_agent: "yes" },
  "project.trusted_repos.set": inApp,
  "pipeline.list": { ...read, ...bots },
  "pipeline.get": { ...read, ...bots },
  "pipeline.check": read,
  "pipeline.catalog": { ...owner, cli: "yes", main_agent: "yes" },
  "pipeline.propose": { cli: "yes" },
  "pipeline.proposal": { ...owner, cli: "yes" },
  "pipeline.proposals": owner,
  "pipeline.decide_proposal": owner,
  "pipeline.save": inApp,
  "pipeline.delete": inApp,
  "pipeline.examples": read,
  "pipeline.save_inputs": inApp,
  // Triggers and schedules don't come through the Door: they ask `Starts` for their own pipeline.
  "start.now": { ...button, ...bots, cli: "yes" },
  "start.waiting": read,
  "start.stop": owner,
  "start.get": { ...read, ...bots },
  "start.held": read,
  "start.release": button,
  "run.list": { ...read, ...bots },
  "run.get": { ...read, ...bots },
  "run.press": { ...button, ...bots, cli: "yes" },
  "run.log": read,
  "run.activity": read,
  "run.page": read,
  "run.inspect": read,
  "run.given": read,
  "run.files": read,
  "inbox.list": { ...read, ...bots },
  "inbox.ignore": inApp,
  "inbox.move_back": inApp,
  "inbox.get": { ...read, ...bots },
  "inbox.answer": { ...owner, ...bots, email_link: "yes" },
  "inbox.permit": { ...owner, ...bots },
  "inbox.approve": { ...owner, ...bots },
  "inbox.allow_more_work": { ...owner, ...bots },
  "inbox.finish": { ...owner, ...bots },
  "agent.list": read,
  "agent.choices": read,
  "agent.usage": { ...owner, main_agent: "yes" },
  "agent.refresh_usage": button,
  "agent.sign_in": owner,
  "agent.accept": owner,
  "agent.sign_out": owner,
  "agent.model_lists": { ...inApp, main_agent: "yes" },
  "agent.save_model_list": inApp,
  "agent.delete_model_list": inApp,
  "agent.saved": { ...owner, main_agent: "yes" },
  "agent.save": button,
  "agent.archive": button,
  "agent.delete": button,
  "agent.update_pipelines": button,
  "skill.list": { ...owner, main_agent: "yes" },
  "skill.get": { ...owner, main_agent: "yes" },
  "skill.save": button,
  "skill.switch": button,
  "skill.delete": button,
  "trigger.text_review": owner,
  "trigger.decide_text": owner,
  "trigger.list": read,
  "trigger.save": inApp,
  "trigger.check": inApp,
  "trigger.ack_gap": inApp,
  "trigger.delete": inApp,
  "trigger.switch": button,
  "connection.list": read,
  "connection.save": inApp,
  "connection.test": inApp,
  "connection.switch": inApp,
  "connection.delete": inApp,
  "secret.save": owner,
  "secret.list": owner,
  "secret.switch": owner,
  "secret.delete": owner,
  "tool.list": { ...owner, main_agent: "yes" },
  "tool.names": read,
  "tool.definitions": { ...owner, main_agent: "yes" },
  "tool.prepare": button,
  "tool.install": button,
  "tool.enable": button,
  "tool.remove": button,
  "tool.save": button,
  "tool.sign_in": owner,
  "tool.accept": owner,
  "tool.test": button,
  "tool.switch_off": button,
  "tool.delete": button,
  "knowledge.search": { ...owner, main_agent: "yes" },
  "knowledge.learning": { ...owner, main_agent: "yes" },
  "knowledge.learning_save": button,
  "knowledge.learning_start": button,
  "knowledge.learning_log": { ...owner, main_agent: "yes" },
  "knowledge.get": { ...owner, main_agent: "yes" },
  "knowledge.save": button,
  "knowledge.decide": owner,
  "knowledge.export": { ...owner, main_agent: "yes" },
  "knowledge.link": inApp,
  "knowledge.ideas": { ...owner, main_agent: "yes" },
  "knowledge.idea_start": button,
  "knowledge.idea_link": button,
  "knowledge.idea_done": owner,
  "knowledge.idea_answer": owner,
  "knowledge.idea_compare": { ...owner, main_agent: "yes" },
  "chat.secret_give": { app: "yes", public_app: "yes" },
  "chat.secret_answer": { app: "yes", public_app: "yes" },
  "chat.secret_inbox": { app: "yes", public_app: "yes" },
  "secret.request": {},
  "secret.request_status": {},
  "chat.settings": { ...owner, main_agent: "yes" },
  "chat.configure": button,
  "chat.preference": button,
  "chat.choose": button,
  "chat.rename": button,
  "chat.upload": { app: "yes", public_app: "yes" },
  "chat.drop_file": { app: "yes", public_app: "yes" },
  "chat.get": { app: "yes", public_app: "yes", main_agent: "yes" },
  "chat.activity": { app: "yes", public_app: "yes" },
  "chat.pending": { app: "yes", public_app: "yes" },
  "chat.delete": button,
  "chat.list": { app: "yes", public_app: "yes", main_agent: "yes" },
  "chat.open": { app: "yes", public_app: "yes" },
  "chat.send": { app: "yes", public_app: "yes" },
  "chat.stop_turn": button,
  "chat.without_asking": owner,
  "chat.answer_owner": owner,
  "chat.decide_proposal": owner,
  // On the public address there is only sign-in by passkey: no setup, no pairing.
  "notification.webhook_list": { ...owner, main_agent: "yes" },
  "notification.webhook_save": owner,
  "notification.webhook_switch": button,
  "notification.webhook_delete": button,
  "notification.webhook_test": button,
  "notification.telegram_status": owner,
  "notification.telegram_save": { app: "yes" },
  "notification.telegram_switch": { app: "yes" },
  "notification.telegram_remove": { app: "yes" },
  "notification.telegram_unlink": { app: "yes" },
  "notification.telegram_test": { app: "yes" },
  "notification.status": { ...owner, main_agent: "yes" },
  "notification.prepare": owner,
  "notification.enable": owner,
  "notification.disable": owner,
  "notification.desktop_status": owner,
  "notification.desktop_switch": owner,
  "notification.desktop_read": {},
  "notification.test": owner,
  "person.set_up": { app: "yes" },
  "person.me": { ...owner, cli: "yes" },
  "person.sign_in": owner,
  "person.sign_out": owner,
  "person.pair": { app: "yes" },
  "person.keys": owner,
  "person.make_key": owner,
  "person.revoke_key": owner,
  "system.status": { ...read, ...bots },
  // Never at the public address: which versions run is only for the owner.
  "system.about": { app: "yes", cli: "yes" },
  "system.pause": { ...button, ...bots },
  "system.stop_everything": { ...button, ...bots },
  "system.space_to_free": owner,
  "system.free_up_space": owner,
  "system.settings": { ...owner, main_agent: "yes" },
  "system.save_settings": inApp,
  "system.backups": { ...owner, main_agent: "yes" },
  "system.backup_settings": button,
  "system.backup_now": button,
  "system.backup": inApp,
  "system.standby": { ...owner, main_agent: "yes" },
  "system.go_live": owner,
  "system.recovery_make": owner,
  "system.recovery_confirm": owner,
  "system.audit": { ...owner, main_agent: "yes" },
};

/** The only changes the main agent may propose with a button in any channel. */
const small: Partial<Record<Action, string[]>> = {
  "pipeline.save": ["name", "prompt", "timeout", "retry", "interaction.timeout", "notify", "on"],
  "trigger.save": ["time", "on"],
};

/**
 * What a key for chosen projects may do without naming one: these answers contain only its
 * projects, or nothing of any project.
 */
const FOR_ANY_KEY: readonly Action[] = [
  "project.list",
  "pipeline.list",
  "pipeline.examples",
  "run.list",
  "start.waiting",
  "person.me",
  "system.status",
  "system.about",
  "tool.names",
];

// A person is the owner or nobody. A service acts only for the owner who set it up, and only from
// its own entry.
function isOwners({ actor, entry }: Caller, owner: Subject["owner"]): boolean {
  if (!owner) return false;
  if ("user" in actor) return actor.user === owner && entry !== "service";
  if (actor.setUpBy !== owner) return false;
  return entry === (actor.service === "main_agent" ? "main_agent" : "service");
}

const storageActions: readonly Action[] = [
  "system.space_to_free",
  "system.free_up_space",
  "system.backups",
  "system.backup_settings",
  "system.backup_now",
];

const entryOfSetupDenied = ({ entry, key }: Caller) =>
  entry === "main_agent" || (entry === "cli" && !key);

/** For `run.press`, `fields` names the button. */
function can(caller: Caller, action: Action, on: Subject): Verdict {
  if (caller.key && (action === "inbox.ignore" || action === "inbox.move_back")) return "no";
  if (!isOwners(caller, on.owner)) return "no";
  if (caller.key?.may === "desktop_notifications" || action === "notification.desktop_read") {
    return caller.entry === "cli" &&
      caller.key?.may === "desktop_notifications" &&
      action === "notification.desktop_read"
      ? "yes"
      : "no";
  }
  if (caller.entry === "cli" && caller.key?.may === "use_everything") {
    const key = caller.key;
    if (operationCatalog[action].owner || key.pipelines) return "no";
    if (action === "run.press" && on.fields?.some(runOwnerDecision)) return "no";
    if (key.projects === "all") return "yes";
    return on.project
      ? key.projects.includes(on.project)
        ? "yes"
        : "no"
      : ["project.list", "pipeline.list", "run.list", "start.waiting", "person.me"].includes(action)
        ? "yes"
        : "no";
  }
  if (action === "project.setup_save" && (caller.key || !("user" in caller.actor))) return "no";
  if (
    (action === "project.setup" ||
      action === "project.setup_look" ||
      action === "project.setup_preview") &&
    entryOfSetupDenied(caller)
  )
    return "no";
  const { entry } = caller;
  if (
    storageActions.includes(action) &&
    (caller.key || (!("user" in caller.actor) && entry !== "main_agent"))
  )
    return "no";
  if (
    action === "run.press" &&
    on.fields?.some(
      (field) =>
        field === "explain_failure" ||
        field === "stop_explanation" ||
        field === "accept_explanation" ||
        field === "fix_failure",
    )
  )
    return !caller.key && "user" in caller.actor && (entry === "app" || entry === "public_app")
      ? "yes"
      : "no";
  // "Continue anyway" is an approval: never for a program.
  if (
    action === "run.press" &&
    on.fields?.includes("continue_anyway") &&
    (entry === "cli" || entry === "main_agent")
  )
    return "no";
  if (action === "pipeline.propose" && !caller.key?.propose) return "no";
  if (entry === "cli" && caller.key) {
    if (caller.key.may === "read" && (action === "start.now" || action === "run.press"))
      return "no";
    if (
      caller.key.pipelines &&
      !(on.pipeline ? caller.key.pipelines.includes(on.pipeline) : FOR_ANY_KEY.includes(action))
    )
      return "no";
    if (
      caller.key.projects !== "all" &&
      !(on.project ? caller.key.projects.includes(on.project) : FOR_ANY_KEY.includes(action))
    )
      return "no";
  }
  const onlySmall = on.fields?.length && on.fields.every((field) => small[action]?.includes(field));
  if (entry === "main_agent" && onlySmall) return "needs_button";
  return table[action][entry] ?? "no";
}

export const accessRules: AccessRules = { table, can };
