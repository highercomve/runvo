import { type Action, type Caller, type Compiled, type ExecutionId, id, type LoginId, ok, type ProjectId, readGitHubAccount, refuse, resolveTools, toolHosts } from "@runvo/core";
import type { Backend, Clock, Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { openLoginTerminal, removeFolder, useLogin } from "../agents/logins";
import type { Make, Tools } from "../interfaces";
import { apply } from "../runs/change";
import { changed } from "../system";

type Login = Row<"tool_logins">;
type SignIn = NonNullable<Login["signIn"]>;

export function rememberToolAccount(tx: Tx, tool: Login["tool"], { accountId, account }: { accountId: string; account: string }) {
  const accounts = tx.table("tool_accounts");
  const id = `${tool}/${accountId}`;
  const before = accounts.get(id);
  if (!before) accounts.add({ id, account });
  else if (before.account !== account) accounts.replace(before, { id, account });
}
type Launch = Parameters<Backend["launch"]>[0];
const retry = 3000;
export const CHECK_UNAVAILABLE = "Runvo could not start the GitHub account check. Check the runner and GitHub CLI image.";
const missing = () => refuse("not_found", "There is no such GitHub login.");

export function checkTools(tx: ReadTx, compiled: Compiled, project: ProjectId) {
  for (const { step } of compiled.steps) {
    if (step.type === "approval" || !step.tools?.length) continue;
    const found = resolveTools(step.tools, project, tx.table("tool_logins").find(), step.id);
    if (!found.ok) return found;
  }
  return ok(null);
}

export const endToolCheck = (tx: Tx, execution: ExecutionId, stopped?: string) =>
  tx.jobs.add({ key: `end_tool_check:${execution}:${stopped ?? ""}`, job: { do: "end_tool_check", execution, stopped } });

/** The runner supplies the command, tool image, and allowed hosts. Raw CLI errors never leave this check. */
export async function checkToolAccount(backend: Backend, execution: ExecutionId, { tool, id, folder }: { tool: Login["tool"]; id: LoginId; folder: string }, mode: "candidate" | "current") {
  const spec: Launch = {
    owner: `tool-check/${execution}`,
    epoch: 1,
    execution,
    startKey: `tool-check:${execution}`,
    generation: 1,
    kind: "account_check",
    image: "helper",
    toolCheck: mode,
    tools: [{ tool, id, folder }],
    env: {},
    secrets: [],
    files: { from: "none", siblings: {} },
    hosts: toolHosts([{ tool }]),
    limits: { seconds: 120, cpu: 1, memoryMb: 256, diskMb: 64, logMb: 1 },
  };
  const answer = await backend.launch(spec);
  if (!answer.admitted) return answer.why === "login_changed" || answer.why === "blocked" ? "changed" : "retry";
  const facts = answer.facts ?? (await backend.inspect(execution));
  if (!facts || facts.state === "running" || facts.state === "possibly_started") return "pending";
  if (facts.state === "never_started" || !facts.ending?.known || facts.cleaned || facts.log === "lost") return facts.state === "never_started" && facts.final ? "unavailable" : "retry";
  let out = "";
  let err = "";
  for await (const line of backend.read_log(execution, 0)) {
    if (line.stream === "out") out += `${line.text}\n`;
    else err += `${line.text}\n`;
  }
  return readGitHubAccount(out, err, facts.ending.success);
}

function drop(tx: Tx, row: Login, signIn: SignIn) {
  removeFolder(tx, row.id, signIn.folder, [signIn.execution, signIn.check]);
}

export const makeTools: Make<Tools> = ({ store, backend, clock }, all) => {
  const opening = new Map<LoginId, { method: "device" | "token"; answer: ReturnType<Tools["tool.sign_in"]> }>();
  const get = (id: LoginId) => store.read((tx) => tx.table("tool_logins").get(id));
  const paused = () => all().system.standby() || all().system.locked() !== undefined || store.read((tx) => tx.table("settings").get("update")?.value === true);
  function audit(tx: Tx, who: Caller, action: Action, about: LoginId) {
    tx.table("audit").add({ id: clock.newId(), at: clock.now(), by: who.actor, entry: who.entry, action, about, allowed: true });
    changed(tx, clock.now(), "tools", who.actor);
  }
  function change(tx: Tx, row: Login, fields: Partial<Login>) {
    tx.table("tool_logins").replace(row, { ...row, ...fields });
    changed(tx, clock.now(), "tools");
  }
  function queue(tx: Tx, login: LoginId, kind: "tool_sign_in" | "tool_test", execution: ExecutionId) {
    tx.jobs.add({ key: `${kind}:${execution}`, job: { do: kind, login } });
  }
  function revoke(who: Caller, login: LoginId, remove: boolean) {
    return store.change((tx) => {
      const row = tx.table("tool_logins").get(login);
      if (!row) return missing();
      if (row.test) endToolCheck(tx, row.test);
      if (row.signIn) removeFolder(tx, row.id, row.signIn.folder, [row.signIn.execution, row.signIn.check], true);
      if (row.folder) removeFolder(tx, row.id, row.folder, [row.madeBy, row.test], true);
      for (const execution of tx.table("executions").find({ logOver: false })) {
        if (execution.tool?.id !== login) continue;
        if (execution.tool.check) endToolCheck(tx, execution.tool.check);
        if (execution.slotAt === undefined) continue;
        const run = tx.table("runs").get(execution.run);
        if (run) apply(tx, clock, run.id, { is: "tap", button: "stop_step", step: execution.step, basis: run.facts.basis, by: who.actor });
        if (execution.tool.folder && execution.tool.folder !== row.folder) removeFolder(tx, row.id, execution.tool.folder, [], true);
      }
      if (remove) tx.table("tool_logins").remove(login);
      else change(tx, row, { enabled: false, revision: row.revision + 1, folder: undefined, madeBy: undefined, test: undefined, signIn: undefined, problem: undefined });
      audit(tx, who, remove ? "tool.delete" : "tool.switch_off", login);
      return ok(null);
    });
  }

  async function open(who: Caller, row: Login, method: "device" | "token") {
    return openLoginTerminal({ store, backend }, row.id, { login: row.id, tool: row.tool, method }, (tx, signIn) => {
      const current = tx.table("tool_logins").get(row.id);
      if (!current || current.revision !== row.revision) {
        removeFolder(tx, row.id, signIn.folder, [signIn.execution], true);
        return refuse("changed_meanwhile", "This login changed meanwhile. Open the sign-in again.");
      }
      if (current.signIn) drop(tx, current, current.signIn);
      change(tx, current, { signIn: { ...signIn, method }, problem: undefined });
      queue(tx, row.id, "tool_sign_in", signIn.execution);
      audit(tx, who, "tool.sign_in", row.id);
      return ok({ terminal: signIn.execution });
    });
  }

  async function signIn(row: Login, candidate: SignIn) {
    const replace = (work: (tx: Tx, current: Login, signIn: SignIn) => void) =>
      store.change((tx) => {
        const current = tx.table("tool_logins").get(row.id);
        if (current?.signIn?.execution === candidate.execution && current.signIn.step === candidate.step && current.signIn.check === candidate.check) work(tx, current, current.signIn);
      });
    if (candidate.step === "terminal") {
      const facts = await backend.inspect(candidate.execution);
      if (facts?.state === "running" || facts?.state === "possibly_started") return 1000;
      replace((tx, current) => {
        if (facts?.ending?.known && facts.ending.success) {
          change(tx, current, { signIn: { ...candidate, step: "asking", check: id<"execution">().parse(clock.newId()) } });
        } else {
          drop(tx, current, candidate);
          change(tx, current, { signIn: undefined, problem: "The sign-in did not finish. Open it again." });
        }
      });
      return 0;
    }
    if (candidate.step === "asking" && candidate.check) {
      const answer = await checkToolAccount(backend, candidate.check, { ...row, folder: candidate.folder }, "candidate");
      if (answer === "pending") return 1000;
      const check = candidate.check;
      const again = answer === "retry" || answer === "unavailable";
      replace((tx, current) => {
        endToolCheck(tx, check);
        if (again) {
          change(tx, current, {
            signIn: { ...candidate, check: id<"execution">().parse(clock.newId()) },
            problem: answer === "unavailable" ? CHECK_UNAVAILABLE : "GitHub could not be reached. Runvo will try again.",
          });
        } else if (typeof answer === "string") {
          drop(tx, current, candidate);
          change(tx, current, { signIn: undefined, problem: "GitHub did not confirm this sign-in. Open it again." });
        } else {
          const other = current.accountId !== undefined && current.accountId !== answer.accountId;
          change(tx, current, { signIn: { ...candidate, step: other ? "accept" : "use", account: answer.account, accountId: answer.accountId }, problem: undefined });
        }
      });
      return again ? retry : 0;
    }
    if (candidate.step !== "use") return undefined;
    const selected = await useLogin(backend, row.id, candidate.folder);
    replace((tx, current) => {
      if (!selected) {
        drop(tx, current, candidate);
        change(tx, current, { signIn: undefined, problem: "This sign-in is over. Open it again." });
        return;
      }
      if (current.folder && current.folder !== candidate.folder) removeFolder(tx, row.id, current.folder, [current.madeBy, current.test]);
      if (candidate.account && candidate.accountId) rememberToolAccount(tx, current.tool, { account: candidate.account, accountId: candidate.accountId });
      change(tx, current, {
        account: candidate.account,
        accountId: candidate.accountId,
        folder: candidate.folder,
        madeBy: candidate.execution,
        enabled: true,
        signIn: undefined,
        test: undefined,
        problem: undefined,
      });
    });
    return undefined;
  }

  async function test(row: Login, check: ExecutionId, folder: string) {
    const answer = await checkToolAccount(backend, check, { ...row, folder }, "current");
    if (answer === "pending") return 1000;
    store.change((tx) => {
      endToolCheck(tx, check);
      const current = tx.table("tool_logins").get(row.id);
      if (current?.test !== check) return;
      const problem =
        answer === "unavailable"
          ? CHECK_UNAVAILABLE
          : answer === "retry"
            ? "GitHub could not be reached. Try again."
            : typeof answer === "string"
              ? "Sign in again to use this login."
              : answer.accountId !== row.accountId
                ? "GitHub reported a different account. Sign in again."
                : "GitHub confirmed this login.";
      if (typeof answer !== "string") rememberToolAccount(tx, current.tool, answer);
      change(tx, current, { test: undefined, problem });
    });
    return undefined;
  }

  return {
    async "tool.list"() {
      return ok(
        store.read((tx) =>
          tx
            .table("tool_logins")
            .find()
            .map(({ id, tool, name, account, projects, defaults, enabled, folder, signIn, test, problem }) => ({
              id,
              tool,
              name,
              account,
              projects,
              defaults,
              enabled,
              ready: enabled && !!folder,
              checking: !!test || signIn?.step === "asking" || signIn?.step === "use",
              problem,
              ...(signIn?.step === "accept" && signIn.account && { otherAccount: { account: signIn.account, candidate: signIn.execution } }),
            })),
        ),
      );
    },
    async "tool.save"(who, { login, name, projects, defaults }) {
      return store.change((tx) => {
        const rows = tx.table("tool_logins");
        const previous = login && rows.get(login);
        if (login && !previous) return missing();
        if (rows.find({ name }).some((row) => row.id !== login)) return refuse("invalid", "That login name is already used.", { field: "name" });
        if (projects.some((project) => tx.table("projects").get(project)?.removedAt !== undefined || !tx.table("projects").get(project)))
          return refuse("not_found", "A chosen project does not exist.", { field: "projects" });
        if (defaults.some((project) => !projects.includes(project))) return refuse("invalid", "Allow a project to use this login before making it the default.", { field: "defaults" });
        const row: Login = {
          ...(previous ?? { id: id<"login">().parse(clock.newId()), tool: "gh", enabled: false, revision: 0 }),
          name,
          projects: [...new Set(projects)],
          defaults: [...new Set(defaults)],
        };
        for (const other of rows.find()) {
          if (other.id !== row.id && other.defaults.some((project) => defaults.includes(project))) change(tx, other, { defaults: other.defaults.filter((project) => !defaults.includes(project)) });
        }
        if (previous) rows.replace(previous, row);
        else rows.add(row);
        audit(tx, who, "tool.save", row.id);
        return ok(row.id);
      });
    },
    async "tool.sign_in"(who, { login, method }) {
      if (paused()) return refuse("paused", "Sign-in is unavailable while Runvo is paused for maintenance.");
      const row = get(login);
      if (!row) return missing();
      const differentMethod = () => refuse("changed_meanwhile", "A different GitHub sign-in terminal is already open. Finish it or press Ctrl-C to close it before switching methods.");
      if (row.signIn?.step === "terminal") return row.signIn.method === method ? ok({ terminal: row.signIn.execution }) : differentMethod();
      if (row.signIn && row.signIn.step !== "accept") return refuse("changed_meanwhile", "Runvo is checking this sign-in. Wait a moment.");
      const pending = opening.get(login);
      if (pending) return pending.method === method ? pending.answer : differentMethod();
      const answer = open(who, row, method).finally(() => opening.delete(login));
      opening.set(login, { method, answer });
      return answer;
    },
    async "tool.accept"(who, { login, candidate, accept }) {
      return store.change((tx) => {
        const row = tx.table("tool_logins").get(login);
        if (!row) return missing();
        if (row.signIn?.step !== "accept" || row.signIn.execution !== candidate) return refuse("changed_meanwhile", "This account confirmation is over.");
        if (accept) {
          change(tx, row, { signIn: { ...row.signIn, step: "use" } });
          tx.jobs.add({ key: `tool_sign_in:${candidate}:accepted`, job: { do: "tool_sign_in", login } });
        } else {
          drop(tx, row, row.signIn);
          change(tx, row, { signIn: undefined });
        }
        audit(tx, who, "tool.accept", login);
        return ok(null);
      });
    },
    async "tool.test"(who, { login }) {
      if (paused()) return refuse("paused", "Account checks are unavailable during maintenance.");
      return store.change((tx) => {
        const row = tx.table("tool_logins").get(login);
        if (!row) return missing();
        if (!row.folder || !row.enabled) return refuse("unavailable", "Sign in before testing this login.");
        if (row.test) return ok(null);
        const execution = id<"execution">().parse(clock.newId());
        change(tx, row, { test: execution, problem: undefined });
        queue(tx, login, "tool_test", execution);
        audit(tx, who, "tool.test", login);
        return ok(null);
      });
    },
    async "tool.switch_off"(who, { login }) {
      return revoke(who, login, false);
    },
    async "tool.delete"(who, { login }) {
      return revoke(who, login, true);
    },
    terminal(execution) {
      if (paused()) return undefined;
      return store.read(
        (tx) =>
          tx
            .table("tool_logins")
            .find()
            .find(({ signIn }) => signIn?.step === "terminal" && signIn.execution === execution)?.signIn?.execution,
      );
    },
    stopSignIns(tx) {
      return tx
        .table("tool_logins")
        .find()
        .flatMap((row) => {
          const signIn = row.signIn?.step === "use" ? undefined : row.signIn;
          const { test, folder } = row;
          if (signIn) drop(tx, row, signIn);
          if (test && folder) endToolCheck(tx, test, `tool-check/${test}`);
          if (signIn || test) change(tx, row, { ...(signIn && { signIn: undefined }), test: undefined });
          return [...(signIn ? [signIn.folder] : []), ...(test && folder ? [`tool-check/${test}`] : [])];
        });
    },
    async perform(kind, login) {
      if (paused()) return retry;
      const row = get(login);
      if (kind === "tool_sign_in" && row?.signIn) return signIn(row, row.signIn);
      if (kind === "tool_test" && row?.test && row.folder) return test(row, row.test, row.folder);
      return undefined;
    },
  };
};
