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
  "project.footer.save": owner,
  "project.footer.dismiss": owner,
  "project.delete": inApp,
  "project.trusted_repos.get": { ...owner, cli: "yes" },
  "project.trusted_repos.set": inApp,
  "pipeline.list": { ...read, ...bots },
  "pipeline.get": { ...read, ...bots },
  "pipeline.check": read,
  "pipeline.catalog": { ...owner, cli: "yes" },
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
  "inbox.get": { ...read, ...bots },
  "inbox.answer": { ...button, ...bots, email_link: "yes" },
  "inbox.permit": { ...owner, ...bots },
  "inbox.approve": { ...owner, ...bots },
  "inbox.allow_more_work": { ...owner, ...bots },
  "inbox.finish": { ...owner, ...bots },
  "agent.list": read,
  "agent.choices": read,
  "agent.usage": owner,
  "agent.refresh_usage": owner,
  "agent.sign_in": inApp,
  "agent.accept": inApp,
  "agent.sign_out": inApp,
  "agent.model_lists": inApp,
  "agent.save_model_list": inApp,
  "agent.delete_model_list": inApp,
  "agent.saved": owner,
  "agent.save": owner,
  "agent.archive": owner,
  "agent.delete": owner,
  "agent.update_pipelines": owner,
  "skill.list": owner,
  "skill.get": owner,
  "skill.save": owner,
  "skill.switch": owner,
  "skill.delete": owner,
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
  "secret.save": inApp,
  "secret.list": owner,
  "secret.switch": inApp,
  "secret.delete": inApp,
  "tool.list": owner,
  "tool.names": read,
  "tool.definitions": owner,
  "tool.prepare": owner,
  "tool.install": owner,
  "tool.enable": owner,
  "tool.remove": owner,
  "tool.save": owner,
  "tool.sign_in": owner,
  "tool.accept": owner,
  "tool.test": owner,
  "tool.switch_off": owner,
  "tool.delete": owner,
  "knowledge.search": owner,
  "knowledge.learning": owner,
  "knowledge.learning_save": owner,
  "knowledge.learning_start": owner,
  "knowledge.learning_log": owner,
  "knowledge.get": owner,
  "knowledge.save": owner,
  "knowledge.decide": owner,
  "knowledge.export": owner,
  "knowledge.link": inApp,
  "knowledge.ideas": owner,
  "knowledge.idea_start": owner,
  "knowledge.idea_link": owner,
  "knowledge.idea_done": owner,
  "knowledge.idea_answer": owner,
  "knowledge.idea_compare": owner,
  "chat.settings": { app: "yes", public_app: "yes" },
  "chat.configure": { app: "yes", public_app: "yes" },
  "chat.preference": { app: "yes", public_app: "yes" },
  "chat.choose": { app: "yes", public_app: "yes" },
  "chat.rename": { app: "yes", public_app: "yes" },
  "chat.upload": { app: "yes", public_app: "yes" },
  "chat.drop_file": { app: "yes", public_app: "yes" },
  "chat.get": { app: "yes", public_app: "yes" },
  "chat.activity": { app: "yes", public_app: "yes" },
  "chat.pending": { app: "yes", public_app: "yes" },
  "chat.delete": { app: "yes", public_app: "yes" },
  "chat.list": { app: "yes", public_app: "yes" },
  "chat.open": { app: "yes", public_app: "yes" },
  "chat.send": { app: "yes", public_app: "yes" },
  "chat.stop_turn": { app: "yes", public_app: "yes" },
  "chat.decide_proposal": { ...owner, ...bots },
  // On the public address there is only sign-in by passkey: no setup, no pairing.
  "notification.webhook_list": owner,
  "notification.webhook_save": owner,
  "notification.webhook_switch": owner,
  "notification.webhook_delete": owner,
  "notification.webhook_test": owner,
  "notification.telegram_status": owner,
  "notification.telegram_save": { app: "yes" },
  "notification.telegram_switch": { app: "yes" },
  "notification.telegram_remove": { app: "yes" },
  "notification.telegram_unlink": { app: "yes" },
  "notification.telegram_test": { app: "yes" },
  "notification.status": owner,
  "notification.prepare": owner,
  "notification.enable": owner,
  "notification.disable": owner,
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
  "system.settings": owner,
  "system.save_settings": inApp,
  "system.backups": owner,
  "system.backup_settings": owner,
  "system.backup_now": owner,
  "system.backup": inApp,
  "system.standby": owner,
  "system.go_live": inApp,
  "system.recovery_make": owner,
  "system.recovery_confirm": owner,
  "system.audit": owner,
};

/** The only changes the main agent may propose with a button in any channel. */
const small: Partial<Record<Action, string[]>> = {
  "pipeline.save": ["name", "prompt", "timeout", "retry", "interaction.timeout", "notify", "on"],
  "trigger.save": ["time", "on"],
};

/** What a key for chosen projects may do without naming one: these answers contain only its projects, or nothing of any project. */
const FOR_ANY_KEY: readonly Action[] = ["project.list", "pipeline.list", "pipeline.examples", "run.list", "person.me", "system.status", "system.about", "tool.names"];

// A person is the owner or nobody. A service acts only for the owner who set it up, and only from its own entry.
function isOwners({ actor, entry }: Caller, owner: Subject["owner"]): boolean {
  if (!owner) return false;
  if ("user" in actor) return actor.user === owner && entry !== "service";
  if (actor.setUpBy !== owner) return false;
  return entry === (actor.service === "main_agent" ? "main_agent" : "service");
}

const entryOfSetupDenied = ({ entry, key }: Caller) => entry === "main_agent" || (entry === "cli" && !key);

/** For `run.press`, `fields` names the button. */
function can(caller: Caller, action: Action, on: Subject): Verdict {
  if (!isOwners(caller, on.owner)) return "no";
  if (caller.entry === "cli" && caller.key?.may === "use_everything") {
    const key = caller.key;
    if (operationCatalog[action].owner || key.pipelines) return "no";
    if (action === "run.press" && on.fields?.some(runOwnerDecision)) return "no";
    if (key.projects === "all") return "yes";
    return on.project ? (key.projects.includes(on.project) ? "yes" : "no") : ["project.list", "pipeline.list", "run.list", "person.me"].includes(action) ? "yes" : "no";
  }
  if (action === "project.setup_save" && (caller.key || !("user" in caller.actor))) return "no";
  if ((action === "project.setup" || action === "project.setup_look" || action === "project.setup_preview") && entryOfSetupDenied(caller)) return "no";
  const { entry } = caller;
  if (
    (action === "system.space_to_free" || action === "system.free_up_space" || action === "system.backups" || action === "system.backup_settings" || action === "system.backup_now") &&
    (caller.key || !("user" in caller.actor))
  )
    return "no";
  if (action === "run.press" && on.fields?.some((field) => field === "explain_failure" || field === "stop_explanation" || field === "accept_explanation" || field === "fix_failure"))
    return !caller.key && "user" in caller.actor && (entry === "app" || entry === "public_app") ? "yes" : "no";
  // "Continue anyway" is an approval: never for a program.
  if (action === "run.press" && on.fields?.includes("continue_anyway") && (entry === "cli" || entry === "main_agent")) return "no";
  if (action === "pipeline.propose" && !caller.key?.propose) return "no";
  if (entry === "cli" && caller.key) {
    if (caller.key.may === "read" && (action === "start.now" || action === "run.press")) return "no";
    if (caller.key.pipelines && !(on.pipeline ? caller.key.pipelines.includes(on.pipeline) : FOR_ANY_KEY.includes(action))) return "no";
    if (caller.key.projects !== "all" && !(on.project ? caller.key.projects.includes(on.project) : FOR_ANY_KEY.includes(action))) return "no";
  }
  const onlySmall = on.fields?.length && on.fields.every((field) => small[action]?.includes(field));
  if (entry === "main_agent" && onlySmall) return "needs_button";
  return table[action][entry] ?? "no";
}

export const accessRules: AccessRules = { table, can };
