import { type Attempt, id, ok, refuse, resolveTools } from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { mark, syncSignIn } from "../runs/change";
import { CHECK_UNAVAILABLE, checkToolAccount, endToolCheck, rememberToolAccount } from ".";

type Execution = Row<"executions">;
type Run = Row<"runs">;
type Selected = NonNullable<Execution["tool"]>;
const matches = (one?: string, other?: string) => one === undefined || one === other;

export function toolStillAllowed(tx: ReadTx, run: Run, selection: Selected) {
  const row = tx.table("tool_logins").get(selection.id);
  return row?.enabled && row.folder === selection.folder && row.projects.includes(run.project) && matches(selection.accountId, row.accountId);
}

/** Checks before the step claims a slot. The check id and the account the step expects survive a restart. */
export function toolForStep({ store, clock, backend }: Ports) {
  function save(tx: Tx, run: Run, execution: Execution, selection: Selected, reason?: string) {
    mark(tx, execution.id, { tool: selection, notStarted: reason, ...(reason && { waitReason: undefined }) });
    const current = tx.table("runs").get(run.id);
    if (current && (syncSignIn(tx, clock, current) || reason !== execution.notStarted)) tx.events.add({ at: clock.now(), about: { run: run.id, project: run.project }, is: "run", data: null });
  }

  return async (run: Run, attempt: Attempt, execution: Execution) => {
    const step = run.facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
    if (!step || step.type === "approval" || !step.tools?.length) return ok(undefined);
    const at = { step: step.id, field: "tools" };
    if (run.trust !== "trusted") return refuse("not_allowed", "Untrusted runs can't use tools or logins.", at);
    const saved = store.change((tx) => {
      const current = tx.table("executions").get(execution.id);
      if (!current || current.logOver || current.stopReason) return "wait" as const;
      if (current.slotAt !== undefined || current.facts) return ok(current.tool);
      const found = resolveTools(step.tools ?? [], run.project, tx.table("tool_logins").find(), step.id);
      if (!found.ok) return found;
      const ref = found.value[0];
      if (!ref) return ok(undefined);
      const row = tx.table("tool_logins").get(ref.id);
      const prior = tx
        .table("executions")
        .find({ attempt: attempt.id })
        .find((item) => item.id !== execution.id && item.tool)?.tool;
      const selected: Selected = current.tool ?? (prior ? { tool: prior.tool, id: prior.id, name: prior.name, account: prior.account, accountId: prior.accountId } : ref);
      if (!row || ref.id !== selected.id) return refuse("not_allowed", "The GitHub login choice changed. Start this step again to use the new choice.", at);
      const { folder } = row;
      if (!row.enabled || !folder || !matches(selected.accountId, row.accountId) || selected.failedFolder === folder) {
        if (selected.check) endToolCheck(tx, selected.check);
        const account = selected.account ?? row.account;
        const reason = `Sign in to gh login "${row.name}"${account ? ` as ${account}` : ""}. Then this step starts.`;
        if (!selected.waiting || selected.check || reason !== current.notStarted) save(tx, run, current, { ...selected, account, waiting: true, check: undefined }, reason);
        return "wait" as const;
      }
      if (selected.folder === folder && selected.checked) return ok(selected);
      const check = (selected.folder === folder && selected.check) || id<"execution">().parse(clock.newId());
      const next = { ...selected, name: row.name, account: selected.account ?? row.account, accountId: selected.accountId ?? row.accountId, folder, check, checked: false };
      if (selected.check && selected.check !== check) endToolCheck(tx, selected.check);
      if (selected.check !== check) save(tx, run, current, next, current.notStarted);
      return { check, next, folder };
    });
    if (saved === "wait" || !("check" in saved)) return saved;
    const { check, next, folder } = saved;
    const answer = await checkToolAccount(backend, check, { ...next, folder }, "current");
    if (answer === "pending") return "wait" as const;
    return store.change((tx) => {
      endToolCheck(tx, check);
      const current = tx.table("executions").get(execution.id);
      const now = tx
        .table("runs")
        .get(run.id)
        ?.facts.attempts.find(({ id }) => id === attempt.id);
      if (!current || current.tool?.check !== check || now?.stopRequested || now?.state !== "starting" || !toolStillAllowed(tx, run, next)) return "wait" as const;
      if (answer === "retry" || answer === "changed" || answer === "unavailable") {
        save(tx, run, current, { ...next, check: undefined }, answer === "unavailable" ? `${CHECK_UNAVAILABLE} Runvo will try again.` : "Checking the GitHub login. Runvo will try again.");
        return "wait" as const;
      }
      if (typeof answer !== "string") rememberToolAccount(tx, next.tool, answer);
      if (typeof answer === "string" || !matches(next.accountId, answer.accountId)) {
        const reason = `Sign in to gh login "${next.name}"${next.account ? ` as ${next.account}` : ""}. Then this step starts.`;
        save(tx, run, current, { ...next, waiting: true, check: undefined, failedFolder: folder }, reason);
        return "wait" as const;
      }
      const verified = { ...next, account: answer.account, accountId: answer.accountId, checked: true, waiting: false, check: undefined, failedFolder: undefined };
      save(tx, run, current, verified);
      return ok(verified);
    });
  };
}
