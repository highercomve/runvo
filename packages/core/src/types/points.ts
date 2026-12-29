// Named places in the code where a crash test can kill the program (plan/TESTS.md). Outside such a test this does nothing.
export type Point =
  | "server.event_saved"
  | "server.quota_switch_saved"
  | "server.launch_saved"
  | "server.launch_sent"
  | "server.result_copied"
  | "server.publish_noted"
  | "server.published"
  | "server.result_saved"
  | "server.stop_saved"
  | "server.restart_saved"
  | "server.log_written"
  | "server.start_saved"
  | "server.schedule_saved"
  | "server.http_saved"
  | "server.telegram_update_saved"
  | "server.telegram_before_answer"
  | "server.telegram_answer_saved"
  | "server.telegram_before_send"
  | "server.telegram_sent"
  | "server.run_trigger_saved"
  | "runner.before_create"
  | "runner.created"
  | "runner.before_start"
  | "runner.started"
  | "runner.before_network"
  | "runner.network_made"
  | "runner.stop_noted"
  | "runner.signal_sent"
  | "runner.renamed"
  | "runner.cleaning"
  | "shim.message_came"
  | "shim.turn_noted"
  | "setup.first_database"
  | "setup.databases"
  | "setup.markers"
  | "update.app_before"
  | "update.app_inside"
  | "update.app_after"
  | "update.runner_before"
  | "update.runner_inside"
  | "update.runner_after";
let hook: ((point: Point) => void) | undefined;
/** Called by the code at each place. */
export const reached = (point: Point): void => hook?.(point);
/** Called once at the start of a program, only in a crash test. */
export const onPoint = (work: (point: Point) => void): void => {
  hook = work;
};
