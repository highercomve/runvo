import { type Attempt, id, ok, refuse, resolveTools, toolLabel } from "@runvo/core";
import type { Clock, Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { removeFolder } from "../agents/logins";
import { mark, syncSignIn, syncToolWait } from "../runs/change";
import { changed } from "../system";
import { checkToolAccount, endToolCheck, rememberToolAccount } from ".";

type Execution = Row<"executions">;
type Run = Row<"runs">;
type Selected = NonNullable<Execution["tools"]>[number];

const sameDefinition = (a: Selected["definition"], b: Selected["definition"]) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * So long a failing account check may be a short fault. Then the owner is asked to sign in again.
 */
const DOUBT = 2 * 60_000;
const matches = (one?: string, other?: string) => one === undefined || one === other;

export function toolStillAllowed(tx: ReadTx, run: Run, selection: Selected) {
  if (
    selection.definition &&
    !sameDefinition(selection.definition, tx.table("tool_definitions").get(selection.tool))
  )
    return false;
  if (!selection.id) return !!selection.definition;
  const row = tx.table("tool_logins").get(selection.id);
  return (
    row?.enabled &&
    row.folder === selection.folder &&
    row.host === selection.host &&
    row.projects.includes(run.project) &&
    matches(selection.accountId, row.accountId)
  );
}

const signIn = ({ tool, name, account }: Selected) =>
  `Sign in to ${tool} login "${name}"${account ? ` as ${account}` : ""}. Then this step starts.`;

export function waitForTool(
  tx: Tx,
  clock: Clock,
  execution: Execution["id"],
  holder?: Execution["id"],
) {
  const row = tx.table("executions").get(execution);
  if (!row || row.stopReason || row.logOver) return;
  const now = clock.now();
  const since = row.toolWait?.since ?? now;
  const held = holder && tx.table("executions").get(holder);
  const notice =
    held && now - since >= 600_000
      ? `Waiting for step "${held.step}" in run ${held.run} to release this tool login.`
      : undefined;
  const text = notice ?? "Waiting for another execution to finish using this tool login.";
  if (row.notStarted !== text || !row.toolWait || row.toolWait.holder !== holder) {
    mark(tx, execution, {
      toolWait: { since, holder, notice },
      notStarted: text,
      waitReason: undefined,
    });
    const run = tx.table("runs").get(row.run);
    if (run) syncToolWait(tx, clock, run);
    tx.events.add({
      at: now,
      about: { run: row.run, project: run?.project },
      is: "run",
      data: null,
    });
  }
}

/** Checks before the step claims a slot. The check ids and expected accounts survive a restart. */
export function toolForStep({ store, clock, backend }: Ports) {
  function save(tx: Tx, run: Run, execution: Execution, tools: Selected[], reason?: string) {
    const clearWait = reason !== undefined && reason !== execution.notStarted;
    mark(tx, execution.id, {
      tools,
      notStarted: reason,
      ...(reason && { waitReason: undefined }),
      ...(clearWait && { toolWait: undefined }),
    });
    const current = tx.table("runs").get(run.id);
    if (current && clearWait && execution.toolWait) syncToolWait(tx, clock, current);
    if (current && (syncSignIn(tx, clock, current) || reason !== execution.notStarted))
      tx.events.add({
        at: clock.now(),
        about: { run: run.id, project: run.project },
        is: "run",
        data: null,
      });
  }

  return async (run: Run, attempt: Attempt, execution: Execution) => {
    const step = run.facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
    if (!step || step.type === "approval" || !step.tools?.length) return ok(undefined);
    const at = { step: step.id, field: "tools" };
    if (run.trust !== "trusted")
      return refuse("not_allowed", "Untrusted runs can't use tools or logins.", at);
    for (;;) {
      const saved = store.change((tx) => {
        const current = tx.table("executions").get(execution.id);
        const now = tx
          .table("runs")
          .get(run.id)
          ?.facts.attempts.find(({ id }) => id === attempt.id);
        if (
          !current ||
          current.logOver ||
          current.stopReason ||
          now?.stopRequested ||
          now?.state !== "starting"
        )
          return "wait" as const;
        if (current.slotAt !== undefined || current.facts) return ok(current.tools);
        const found = resolveTools(
          step.tools ?? [],
          run.project,
          tx.table("tool_logins").find(),
          step.id,
          tx.table("tool_definitions").find(),
        );
        if (!found.ok) return found;
        const prior = tx
          .table("executions")
          .find({ attempt: attempt.id })
          .find((item) => item.id !== execution.id && item.tools)?.tools;
        const currentSelection = current.tools;
        const changedDefinition = currentSelection?.some(
          (choice) =>
            !sameDefinition(
              choice.definition,
              found.value.find(({ tool }) => tool === choice.tool)?.definition,
            ),
        );
        if (changedDefinition)
          for (const { check } of currentSelection ?? []) if (check) endToolCheck(tx, check);
        const selected: Selected[] =
          (!changedDefinition ? currentSelection : undefined) ??
          found.value.map((ref) => {
            const previous = (currentSelection ?? prior)?.find(({ tool }) => tool === ref.tool);
            return previous
              ? {
                  ...ref,
                  id: previous.id,
                  host: previous.host,
                  account: previous.account,
                  accountId: previous.accountId,
                }
              : ref;
          });
        const different = found.value.find(
          (ref) =>
            !selected.some(
              ({ tool, id, host }) => tool === ref.tool && id === ref.id && host === ref.host,
            ),
        );
        if (different)
          return refuse(
            "not_allowed",
            `The ${toolLabel(different.tool)} login choice changed. Start this step again to use the new choice.`,
            at,
          );
        const first = selected.find((entry) => entry.check || entry.waiting);
        const order = first ? [first, ...selected.filter((entry) => entry !== first)] : selected;
        for (const entry of order) {
          if (!entry.id) continue;
          const row = tx.table("tool_logins").get(entry.id);
          if (!row) return "wait" as const;
          const { folder } = row;
          const replace = (next: Selected) =>
            selected.map((one) =>
              one === entry
                ? next
                : next.waiting
                  ? { ...one, checked: false, waiting: false }
                  : one,
            );
          if (
            !row.enabled ||
            !folder ||
            !matches(entry.accountId, row.accountId) ||
            entry.failedFolder === folder
          ) {
            if (entry.check) endToolCheck(tx, entry.check);
            const next = {
              ...entry,
              account: entry.account ?? row.account,
              waiting: true,
              checked: false,
              check: undefined,
            };
            const reason = signIn(next);
            if (!entry.waiting || entry.check || reason !== current.notStarted)
              save(tx, run, current, replace(next), reason);
            return "wait" as const;
          }
          if (entry.folder === folder && entry.checked) continue;
          const check =
            (entry.folder === folder && entry.check) || id<"execution">().parse(clock.newId());
          const next = {
            ...entry,
            name: row.name,
            account: entry.account ?? row.account,
            accountId: entry.accountId ?? row.accountId,
            folder,
            check,
            checked: false,
            ...(entry.folder !== folder && { failingSince: undefined }),
          };
          if (entry.check && entry.check !== check) endToolCheck(tx, entry.check);
          if (entry.check !== check) save(tx, run, current, replace(next), current.notStarted);
          return { check, next };
        }
        if (current.tools !== selected || current.toolWait)
          mark(tx, execution.id, {
            tools: selected,
            toolWait: undefined,
            ...(current.toolWait && { notStarted: undefined }),
          });
        if (current.toolWait) syncToolWait(tx, clock, run);
        return ok(selected);
      });
      if (saved === "wait" || !("check" in saved)) return saved;
      const { check, next } = saved;
      const answer = await checkToolAccount(backend, check, next, "current");
      if (answer === "pending" || (typeof answer === "object" && "busy" in answer)) {
        if (answer !== "pending")
          store.change((tx) => waitForTool(tx, clock, execution.id, answer.busy));
        return "wait" as const;
      }
      const verified = store.change((tx) => {
        endToolCheck(tx, check);
        const current = tx.table("executions").get(execution.id);
        const now = tx
          .table("runs")
          .get(run.id)
          ?.facts.attempts.find(({ id }) => id === attempt.id);
        const selected = current?.tools;
        if (
          !current ||
          !selected?.some((entry) => entry.check === check) ||
          now?.stopRequested ||
          now?.state !== "starting" ||
          !toolStillAllowed(tx, run, next)
        )
          return false;
        const replace = (selection: Selected, reason?: string) =>
          save(
            tx,
            run,
            current,
            selected.map((entry) =>
              entry.id === next.id
                ? selection
                : reason
                  ? { ...entry, checked: false, waiting: false }
                  : entry,
            ),
            reason,
          );
        const failingSince = answer === "refused" ? (next.failingSince ?? clock.now()) : undefined;
        const doubtful = failingSince !== undefined && clock.now() - failingSince < DOUBT;
        if (
          doubtful ||
          answer === "retry" ||
          answer === "changed" ||
          (typeof answer === "object" && "unavailable" in answer)
        ) {
          const reason =
            typeof answer === "object" && "unavailable" in answer
              ? answer.unavailable
              : `Checking the ${toolLabel(next.tool)} login.`;
          replace(
            {
              ...next,
              failingSince,
              waiting: false,
              check: id<"execution">().parse(clock.newId()),
            },
            `${reason} Runvo will try again.`,
          );
          return false;
        }
        if (typeof answer !== "string") rememberToolAccount(tx, next, answer);
        if (typeof answer === "string" || !matches(next.accountId, answer.accountId)) {
          replace(
            {
              ...next,
              failingSince: undefined,
              waiting: true,
              check: undefined,
              failedFolder: next.folder,
            },
            signIn(next),
          );
          return false;
        }
        replace({
          ...next,
          account: answer.account,
          accountId: answer.accountId,
          checked: true,
          waiting: false,
          check: undefined,
          failedFolder: undefined,
          failingSince: undefined,
        });
        return true;
      });
      if (!verified) return "wait" as const;
    }
  };
}

/** The runner holds the login until the execution is quiet, rechecked and cleaned. */
export async function checkRenewedTools({ store, backend, clock }: Ports, execution: Execution) {
  if (!execution.facts || execution.facts.state === "never_started") return true;
  for (const choice of execution.tools ?? []) {
    const { id: login, folder } = choice;
    if (!choice.definition?.login?.renews || !login || !folder || choice.renewed) continue;
    const check = store.change((tx) => {
      const current = tx.table("executions").get(execution.id);
      const selection = current?.tools?.find(({ id }) => id === login);
      const row = tx.table("tool_logins").get(login);
      if (!current?.tools || !selection || selection.renewed || row?.folder !== folder)
        return undefined;
      if (tx.table("settings").get("stop_all")) {
        if (selection.renewalCheck) endToolCheck(tx, selection.renewalCheck);
        tx.table("tool_logins").replace(row, {
          ...row,
          enabled: false,
          revision: row.revision + 1,
          problem: "This login was used when Runvo stopped. Sign in again to confirm the account.",
        });
        changed(tx, clock.now(), "tools");
        mark(tx, current.id, {
          tools: current.tools.map((item) =>
            item === selection ? { ...item, renewed: true, renewalCheck: undefined } : item,
          ),
        });
        return undefined;
      }
      if (selection.renewalCheck) return selection.renewalCheck;
      const renewalCheck = id<"execution">().parse(clock.newId());
      mark(tx, current.id, {
        tools: current.tools.map((item) => (item === selection ? { ...item, renewalCheck } : item)),
      });
      return renewalCheck;
    });
    if (!check) continue;
    if (store.read((tx) => tx.table("settings").get("stop_all"))) return false;
    const answer = await checkToolAccount(
      backend,
      check,
      { ...choice, folder },
      "current",
      execution.id,
    );
    if (answer === "pending" || (typeof answer === "object" && "busy" in answer)) return false;
    const finished = store.change((tx) => {
      endToolCheck(tx, check);
      const current = tx.table("executions").get(execution.id);
      const selection = current?.tools?.find(({ renewalCheck }) => renewalCheck === check);
      if (!current?.tools || !selection) return true;
      const retry =
        answer === "retry" ||
        answer === "refused" ||
        answer === "changed" ||
        (typeof answer === "object" && "unavailable" in answer);
      mark(tx, current.id, {
        tools: current.tools.map((item) =>
          item === selection ? { ...item, renewed: !retry, renewalCheck: undefined } : item,
        ),
      });
      const table = tx.table("tool_logins");
      const row = table.get(login);
      if (row?.folder !== folder) return true;
      const checking = "Runvo is checking this login after it was used. It will try again.";
      if (retry) {
        if (row.problem !== checking) {
          table.replace(row, { ...row, problem: checking });
          changed(tx, clock.now(), "tools");
        }
        return false;
      }
      if (
        typeof answer === "object" &&
        "accountId" in answer &&
        answer.accountId === choice.accountId
      ) {
        if (row.problem === checking) {
          table.replace(row, { ...row, problem: undefined });
          changed(tx, clock.now(), "tools");
        }
        return true;
      }
      removeFolder(tx, login, folder, [row.madeBy, row.test], true);
      table.replace(row, {
        ...row,
        enabled: false,
        folder: undefined,
        madeBy: undefined,
        test: undefined,
        revision: row.revision + 1,
        problem: "Runvo could not confirm this login after it was used. Sign in again.",
      });
      changed(tx, clock.now(), "tools");
      return true;
    });
    if (!finished) return false;
  }
  return true;
}
