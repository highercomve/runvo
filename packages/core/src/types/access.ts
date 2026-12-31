import type { ConversationId, PipelineId, ProjectId, Result, RunId, UserId } from "./base";
import type { Compiled } from "./pipeline";
import type { Actor } from "./runs";

/** Every action of the app by name. `api.ts` must describe each one, and `AccessTable` must decide on each one, or it doesn't compile. */
export type Action =
  | "project.list"
  | "project.setup"
  | "project.setup_look"
  | "project.setup_preview"
  | "project.setup_save"
  | "project.save"
  | "project.delete"
  | "project.footer.save"
  | "project.footer.dismiss"
  | "project.trusted_repos.get"
  | "project.trusted_repos.set"
  | "pipeline.list"
  | "pipeline.get"
  | "pipeline.check"
  | "pipeline.catalog"
  | "pipeline.propose"
  | "pipeline.proposal"
  | "pipeline.proposals"
  | "pipeline.decide_proposal"
  | "pipeline.save"
  | "pipeline.delete"
  | "pipeline.examples"
  | "pipeline.save_inputs"
  | "start.now"
  | "start.waiting"
  | "start.stop"
  | "start.get"
  | "start.held"
  | "start.release"
  | "run.list"
  | "run.get"
  | "run.press"
  | "run.log"
  | "run.page"
  | "run.inspect"
  | "run.activity"
  | "run.given"
  | "run.files"
  | "inbox.list"
  | "inbox.ignore"
  | "inbox.move_back"
  | "inbox.get"
  | "inbox.answer"
  | "inbox.permit"
  | "inbox.approve"
  | "inbox.allow_more_work"
  | "inbox.finish"
  | "agent.list"
  | "agent.usage"
  | "agent.refresh_usage"
  | "agent.choices"
  | "agent.sign_in"
  | "agent.accept"
  | "agent.sign_out"
  | "agent.model_lists"
  | "agent.save_model_list"
  | "agent.delete_model_list"
  | "agent.saved"
  | "agent.save"
  | "agent.archive"
  | "agent.delete"
  | "agent.update_pipelines"
  | "skill.list"
  | "skill.get"
  | "skill.save"
  | "skill.switch"
  | "skill.delete"
  | "trigger.text_review"
  | "trigger.decide_text"
  | "trigger.list"
  | "trigger.save"
  | "trigger.check"
  | "trigger.ack_gap"
  | "trigger.delete"
  | "trigger.switch"
  | "connection.list"
  | "connection.save"
  | "connection.test"
  | "connection.switch"
  | "connection.delete"
  | "secret.save"
  | "secret.list"
  | "secret.switch"
  | "secret.delete"
  | "tool.list"
  | "tool.names"
  | "tool.definitions"
  | "tool.prepare"
  | "tool.install"
  | "tool.enable"
  | "tool.remove"
  | "tool.save"
  | "tool.sign_in"
  | "tool.accept"
  | "tool.test"
  | "tool.switch_off"
  | "tool.delete"
  | "knowledge.search"
  | "knowledge.learning"
  | "knowledge.learning_save"
  | "knowledge.learning_start"
  | "knowledge.learning_log"
  | "knowledge.get"
  | "knowledge.save"
  | "knowledge.decide"
  | "knowledge.export"
  | "knowledge.link"
  | "knowledge.ideas"
  | "knowledge.idea_start"
  | "knowledge.idea_link"
  | "knowledge.idea_done"
  | "knowledge.idea_answer"
  | "knowledge.idea_compare"
  | "chat.secret_give"
  | "chat.secret_answer"
  | "chat.secret_inbox"
  | "secret.request"
  | "secret.request_status"
  | "chat.settings"
  | "chat.configure"
  | "chat.choose"
  | "chat.preference"
  | "chat.rename"
  | "chat.upload"
  | "chat.drop_file"
  | "chat.get"
  | "chat.activity"
  | "chat.pending"
  | "chat.delete"
  | "chat.list"
  | "chat.open"
  | "chat.send"
  | "chat.stop_turn"
  | "chat.without_asking"
  | "chat.answer_owner"
  | "chat.decide_proposal"
  | "notification.webhook_list"
  | "notification.webhook_save"
  | "notification.webhook_switch"
  | "notification.webhook_delete"
  | "notification.webhook_test"
  | "notification.telegram_status"
  | "notification.telegram_save"
  | "notification.telegram_switch"
  | "notification.telegram_remove"
  | "notification.telegram_unlink"
  | "notification.telegram_test"
  | "notification.status"
  | "notification.prepare"
  | "notification.enable"
  | "notification.disable"
  | "notification.desktop_status"
  | "notification.desktop_switch"
  | "notification.desktop_read"
  | "notification.test"
  | "person.set_up"
  | "person.me"
  | "person.sign_in"
  | "person.sign_out"
  | "person.pair"
  | "person.keys"
  | "person.make_key"
  | "person.revoke_key"
  | "system.status"
  | "system.about"
  | "system.pause"
  | "system.stop_everything"
  | "system.space_to_free"
  | "system.free_up_space"
  | "system.settings"
  | "system.save_settings"
  | "system.backups"
  | "system.backup_settings"
  | "system.backup_now"
  | "system.backup"
  | "system.standby"
  | "system.go_live"
  | "system.recovery_make"
  | "system.recovery_confirm"
  | "system.audit";
/** What the audit log names: also what is only done at the computer itself, never through the `Door`. */
export type AuditAction =
  | Action
  | "person.reset_password"
  | "knowledge.suggest"
  | "run.explain_failure"
  | "run.fix_failure"
  | "trigger.trust"
  | "system.backup_scheduled";
/** Where a request came in. The same person may do less from some places. */
export type Entry =
  "app" | "public_app" | "cli" | "telegram" | "slack" | "email_link" | "main_agent" | "service";
/** The scope of a CLI key, carried on the caller when authenticated by `Authorization: Bearer`. */
export type KeyScope = {
  id: string;
  name: string;
  may: "read" | "read_and_run" | "use_everything" | "desktop_notifications";
  projects: ProjectId[] | "all";
  pipelines?: PipelineId[];
  propose?: boolean;
};
export type Caller = {
  actor: Actor;
  entry: Entry;
  key?: KeyScope;
  chatStart?: ConversationId;
  /** The owner confirmed this in a chat. */
  fromChat?: true;
  chatStops?: RunId[];
};
export type Verdict = "yes" | "needs_button" | "needs_button_in_app" | "no";
export type Subject = {
  pipeline?: PipelineId;
  project?: ProjectId;
  owner?: UserId;
  fields?: string[];
  trust?: Trust;
};
/** Every action needs a line. An entry that isn't named in it gets "no". */
export type AccessTable = Record<Action, Partial<Record<Entry, Verdict>>>;
export interface AccessRules {
  table: AccessTable;
  can(caller: Caller, action: Action, on: Subject): Verdict;
}
/** Limits that hold for everybody. Asked when saving and again before every start and Resume. */
export interface PolicyRules {
  check(
    compiled: Compiled,
    context: { project: ProjectId; trust: Trust; images: string[] },
  ): Result<null>;
}

export type Trust = "trusted" | "untrusted" | "run_as_trusted";
export type Origin = {
  starter: "owner" | "trusted_author" | "authenticated" | "stranger" | "chat_rule";
  code: { none: true } | { repositoryListed: boolean; sameRepository: boolean; onBranch: boolean };
  text: { by: "trusted" | "stranger" | "unknown" }[];
};
/** The lowest of who started it, the code and the text. A failed lookup counts as not trusted. */
export interface TrustRules {
  of(origin: Origin): { trust: Trust; because: string };
}
