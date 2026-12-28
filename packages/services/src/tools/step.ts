import { type Attempt, id, ok, refuse, resolveTools, TOOLS } from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { mark, syncSignIn } from "../runs/change";
import { checkToolAccount, endToolCheck, rememberToolAccount } from ".";

type Execution = Row<"executions">;
type Run = Row<"runs">;
type Selected = NonNullable<Execution["tools"]>[number];
const matches = (one?: string, other?: string) => one === undefined || one === other;

export function toolStillAllowed(tx: ReadTx, run: Run, selection: Selected) {
  const row = tx.table("tool_logins").get(selection.id);
  return row?.enabled && row.folder === selection.folder && row.host === selection.host && row.projects.includes(run.project) && matches(selection.accountId, row.accountId);
}

const signIn = ({ tool, name, account }: Selected) => `Sign in to ${tool} login "${name}"${account ? ` as ${account}` : ""}. Then this step starts.`;

/** Checks before the step claims a slot. The check ids and expected accounts survive a restart. */
export function toolForStep({ store, clock, backend }: Ports) {
  function save(tx: Tx, run: Run, execution: Execution, tools: Selected[], reason?: string) {
    mark(tx, execution.id, { tools, notStarted: reason, ...(reason && { waitReason: undefined }) });
    const current = tx.table("runs").get(run.id);
    if (current && (syncSignIn(tx, clock, current) || reason !== execution.notStarted)) tx.events.add({ at: clock.now(), about: { run: run.id, project: run.project }, is: "run", data: null });
  }

  return async (run: Run, attempt: Attempt, execution: Execution) => {
    const step = run.facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
    if (!step || step.type === "approval" || !step.tools?.length) return ok(undefined);
    const at = { step: step.id, field: "tools" };
    if (run.trust !== "trusted") return refuse("not_allowed", "Untrusted runs can't use tools or logins.", at);
    for (;;) {
      const saved = store.change((tx) => {
        const current = tx.table("executions").get(execution.id);
        const now = tx
          .table("runs")
          .get(run.id)
          ?.facts.attempts.find(({ id }) => id === attempt.id);
        if (!current || current.logOver || current.stopReason || now?.stopRequested || now?.state !== "starting") return "wait" as const;
        if (current.slotAt !== undefined || current.facts) return ok(current.tools);
        const found = resolveTools(step.tools ?? [], run.project, tx.table("tool_logins").find(), step.id);
        if (!found.ok) return found;
        const prior = tx
          .table("executions")
          .find({ attempt: attempt.id })
          .find((item) => item.id !== execution.id && item.tools)?.tools;
        const selected: Selected[] =
          current.tools ??
          found.value.map((ref) => {
            const previous = prior?.find(({ tool }) => tool === ref.tool);
            return previous ? { ...ref, id: previous.id, host: previous.host, account: previous.account, accountId: previous.accountId } : ref;
          });
        const different = found.value.find((ref) => !selected.some(({ id, host }) => id === ref.id && host === ref.host));
        if (different) return refuse("not_allowed", `The ${TOOLS[different.tool].provider} login choice changed. Start this step again to use the new choice.`, at);
        const first = selected.find((entry) => entry.check || entry.waiting);
        const order = first ? [first, ...selected.filter((entry) => entry !== first)] : selected;
        for (const entry of order) {
          const row = tx.table("tool_logins").get(entry.id);
          if (!row) return "wait" as const;
          const { folder } = row;
          const replace = (next: Selected) => selected.map((one) => (one === entry ? next : next.waiting ? { ...one, checked: false, waiting: false } : one));
          if (!row.enabled || !folder || !matches(entry.accountId, row.accountId) || entry.failedFolder === folder) {
            if (entry.check) endToolCheck(tx, entry.check);
            const next = { ...entry, account: entry.account ?? row.account, waiting: true, checked: false, check: undefined };
            const reason = signIn(next);
            if (!entry.waiting || entry.check || reason !== current.notStarted) save(tx, run, current, replace(next), reason);
            return "wait" as const;
          }
          if (entry.folder === folder && entry.checked) continue;
          const check = (entry.folder === folder && entry.check) || id<"execution">().parse(clock.newId());
          const next = { ...entry, name: row.name, account: entry.account ?? row.account, accountId: entry.accountId ?? row.accountId, folder, check, checked: false };
          if (entry.check && entry.check !== check) endToolCheck(tx, entry.check);
          if (entry.check !== check) save(tx, run, current, replace(next), current.notStarted);
          return { check, next };
        }
        return ok(selected);
      });
      if (saved === "wait" || !("check" in saved)) return saved;
      const { check, next } = saved;
      const answer = await checkToolAccount(backend, check, next, "current");
      if (answer === "pending") return "wait" as const;
      const verified = store.change((tx) => {
        endToolCheck(tx, check);
        const current = tx.table("executions").get(execution.id);
        const now = tx
          .table("runs")
          .get(run.id)
          ?.facts.attempts.find(({ id }) => id === attempt.id);
        const selected = current?.tools;
        if (!current || !selected?.some((entry) => entry.check === check) || now?.stopRequested || now?.state !== "starting" || !toolStillAllowed(tx, run, next)) return false;
        const replace = (selection: Selected, reason?: string) =>
          save(
            tx,
            run,
            current,
            selected.map((entry) => (entry.id === next.id ? selection : reason ? { ...entry, checked: false, waiting: false } : entry)),
            reason,
          );
        if (answer === "retry" || answer === "changed" || (typeof answer === "object" && "unavailable" in answer)) {
          const reason = typeof answer === "object" ? answer.unavailable : `Checking the ${TOOLS[next.tool].provider} login.`;
          replace({ ...next, waiting: false, check: id<"execution">().parse(clock.newId()) }, `${reason} Runvo will try again.`);
          return false;
        }
        if (typeof answer !== "string") rememberToolAccount(tx, next, answer);
        if (typeof answer === "string" || !matches(next.accountId, answer.accountId)) {
          replace({ ...next, waiting: true, check: undefined, failedFolder: next.folder }, signIn(next));
          return false;
        }
        replace({ ...next, account: answer.account, accountId: answer.accountId, checked: true, waiting: false, check: undefined, failedFolder: undefined });
        return true;
      });
      if (!verified) return "wait" as const;
    }
  };
}
