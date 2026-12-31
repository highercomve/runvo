import {
  type Action,
  type Caller,
  type Compiled,
  type ExecutionId,
  GITLAB_RUNNER_UPDATE,
  GITLAB_TOKEN_ONLY,
  gitLabHost,
  id,
  isBuiltInTool,
  type LoginId,
  ok,
  type ProjectId,
  readToolAccount,
  refuse,
  resolveTools,
  type SavedTool,
  TOOLS,
  toolHosts,
  toolLabel,
} from "@runvo/core";
import type { Backend, Clock, Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { openLoginTerminal, removeFolder, useLogin } from "../agents/logins";
import type { Make, Tools } from "../interfaces";
import { apply } from "../runs/change";
import { changed } from "../system";
import { toolDefinitions } from "./definitions";

type Login = Row<"tool_logins">;
type SignIn = NonNullable<Login["signIn"]>;

export function rememberToolAccount(
  tx: Tx,
  { tool, host }: Pick<Login, "tool" | "host">,
  { accountId, account }: { accountId: string; account: string },
) {
  if (!isBuiltInTool(tool)) return;
  const accounts = tx.table("tool_accounts");
  const id =
    tool === "glab" ? `${tool}/${host ?? TOOLS.glab.host}/${accountId}` : `${tool}/${accountId}`;
  const row = { id, account, ...(host && { host }) };
  const before = accounts.get(id);
  if (!before) accounts.add(row);
  else if (before.account !== account) accounts.replace(before, row);
}

type Launch = Parameters<Backend["launch"]>[0];
const retry = 3000;

const checkUnavailable = (tool: Login["tool"]) =>
  `Runvo could not start the ${toolLabel(tool)} account check. Check the runner and ${toolLabel(tool)} CLI image.`;

const missing = () => refuse("not_found", "There is no such tool login.");

export function checkTools(tx: ReadTx, compiled: Compiled, project: ProjectId) {
  for (const { step } of compiled.steps) {
    if (step.type === "approval" || !step.tools?.length) continue;
    const found = resolveTools(
      step.tools,
      project,
      tx.table("tool_logins").find(),
      step.id,
      tx.table("tool_definitions").find(),
    );
    if (!found.ok) return found;
  }
  return ok(null);
}

export const endToolCheck = (tx: Tx, execution: ExecutionId, stopped?: string) =>
  tx.jobs.add({
    key: `end_tool_check:${execution}:${stopped ?? ""}`,
    job: { do: "end_tool_check", execution, stopped },
  });

/**
 * The runner supplies the command, tool image, and allowed hosts. Raw CLI errors never leave this
 * check.
 */
export async function checkToolAccount(
  backend: Backend,
  execution: ExecutionId,
  {
    tool,
    id,
    host,
    folder,
    definition,
  }: Pick<Login, "tool" | "host"> & { id?: LoginId; folder: string; definition?: SavedTool },
  mode: "candidate" | "current",
  after?: ExecutionId,
) {
  if (!id) return "changed";
  const spec: Launch = {
    owner: `tool-check/${execution}`,
    epoch: 1,
    execution,
    startKey: `tool-check:${execution}`,
    generation: 1,
    kind: "account_check",
    image: "helper",
    toolCheck: mode,
    ...(after && { toolCheckAfter: after }),
    tools: [{ tool, id, folder, ...(host && { host }), ...(definition && { definition }) }],
    env: {},
    secrets: [],
    files: { from: "none", siblings: {} },
    hosts: toolHosts([{ tool, host, definition }]),
    limits: { seconds: 120, cpu: 1, memoryMb: 256, diskMb: 64, logMb: 1 },
  };
  const answer = await backend.launch(spec);
  if (!answer.admitted && answer.why === "tool_busy") return { busy: answer.holder };
  if (!answer.admitted && (answer.why === "tool_image_pending" || answer.why === "update"))
    return "pending";
  if (!answer.admitted && answer.why === "tool_unavailable")
    return { unavailable: definition ? checkUnavailable(tool) : GITLAB_RUNNER_UPDATE };
  if (!answer.admitted)
    return answer.why === "login_changed" || answer.why === "blocked" ? "changed" : "retry";
  const facts = answer.facts ?? (await backend.inspect(execution));
  if (!facts || facts.state === "running" || facts.state === "possibly_started") return "pending";
  if (
    facts.state === "never_started" ||
    !facts.ending?.known ||
    facts.cleaned ||
    facts.log === "lost"
  )
    return facts.state === "never_started" && facts.final
      ? { unavailable: checkUnavailable(tool) }
      : "retry";
  let out = "";
  let err = "";
  for await (const line of backend.read_log(execution, 0)) {
    if (definition && line.stream === "err") continue;
    if (line.stream === "out") out += `${line.text}\n`;
    else err += `${line.text}\n`;
  }
  const account = readToolAccount(out, err, facts.ending.success, tool);
  // Only its owner knows how an own tool says that a login has ended.
  return account === "retry" && definition ? "refused" : account;
}

function drop(tx: Tx, row: Login, signIn: SignIn) {
  removeFolder(tx, row.id, signIn.folder, [signIn.execution, signIn.check]);
}

export const makeTools: Make<Tools> = ({ store, backend, clock }, all) => {
  const opening = new Map<
    LoginId,
    { method: "device" | "token"; answer: ReturnType<Tools["tool.sign_in"]> }
  >();
  const get = (id: LoginId) => store.read((tx) => tx.table("tool_logins").get(id));
  const paused = () =>
    all().system.standby() ||
    all().system.locked() !== undefined ||
    store.read((tx) => tx.table("settings").get("update")?.value === true);

  function audit(tx: Tx, who: Caller, action: Action, about: LoginId) {
    tx.table("audit").add({
      id: clock.newId(),
      at: clock.now(),
      by: who.actor,
      entry: who.entry,
      ...(who.key && { key: who.key.name }),
      action,
      about,
      allowed: true,
    });
    changed(tx, clock.now(), "tools", who.actor);
  }

  function offerFooter(tx: Tx, login: Login) {
    if (!isBuiltInTool(login.tool) || !login.enabled || !login.folder) return;
    const projects = tx.table("projects");
    for (const id of login.projects) {
      const project = projects.get(id);
      if (project && project.removedAt === undefined && !project.footerHint) {
        projects.replace(project, { ...project, footerHint: "pending" });
        changed(tx, clock.now(), "projects");
      }
    }
  }

  function change(tx: Tx, row: Login, fields: Partial<Login>) {
    const next = { ...row, ...fields };
    tx.table("tool_logins").replace(row, next);
    if (!row.folder || !row.enabled) offerFooter(tx, next);
    changed(tx, clock.now(), "tools");
  }

  function queue(
    tx: Tx,
    login: LoginId,
    kind: "tool_sign_in" | "tool_test",
    execution: ExecutionId,
  ) {
    tx.jobs.add({ key: `${kind}:${execution}`, job: { do: kind, login } });
  }

  function revoke(who: Caller, login: LoginId, remove: boolean) {
    return store.change((tx) => revokeIn(tx, who, login, remove));
  }

  function revokeIn(tx: Tx, who: Caller, login: LoginId, remove: boolean) {
    const row = tx.table("tool_logins").get(login);
    if (!row) return missing();
    if (row.test) endToolCheck(tx, row.test);
    if (row.signIn)
      removeFolder(tx, row.id, row.signIn.folder, [row.signIn.execution, row.signIn.check], true);
    if (row.folder) removeFolder(tx, row.id, row.folder, [row.madeBy, row.test], true);
    for (const execution of tx.table("executions").find({ logOver: false })) {
      const selected = execution.tools?.find(({ id }) => id === login);
      if (!selected) continue;
      if (selected.check) endToolCheck(tx, selected.check);
      if (execution.slotAt === undefined) continue;
      const run = tx.table("runs").get(execution.run);
      if (run)
        apply(tx, clock, run.id, {
          is: "tap",
          button: "stop_step",
          step: execution.step,
          basis: run.facts.basis,
          by: who.actor,
        });
      if (selected.folder && selected.folder !== row.folder)
        removeFolder(tx, row.id, selected.folder, [], true);
    }
    if (remove) tx.table("tool_logins").remove(login);
    else
      change(tx, row, {
        enabled: false,
        revision: row.revision + 1,
        folder: undefined,
        madeBy: undefined,
        test: undefined,
        signIn: undefined,
        problem: undefined,
      });
    audit(tx, who, remove ? "tool.delete" : "tool.switch_off", login);
    return ok(null);
  }

  async function open(who: Caller, row: Login, method: "device" | "token", definition?: SavedTool) {
    return openLoginTerminal(
      { store, backend },
      row.id,
      {
        login: row.id,
        tool: row.tool,
        ...(row.host && { host: row.host }),
        ...(definition && { definition }),
        method,
      },
      (tx, signIn) => {
        const current = tx.table("tool_logins").get(row.id);
        if (
          !current ||
          current.revision !== row.revision ||
          (definition && tx.table("tool_definitions").get(row.tool)?.digest !== definition.digest)
        ) {
          removeFolder(tx, row.id, signIn.folder, [signIn.execution], true);
          return refuse(
            "changed_meanwhile",
            "This login changed meanwhile. Open the sign-in again.",
          );
        }
        if (current.signIn) drop(tx, current, current.signIn);
        change(tx, current, { signIn: { ...signIn, method }, problem: undefined });
        queue(tx, row.id, "tool_sign_in", signIn.execution);
        audit(tx, who, "tool.sign_in", row.id);
        return ok({
          terminal: signIn.execution,
          ...(who.key?.may === "use_everything" && { tool: row.tool }),
        });
      },
    );
  }

  async function signIn(row: Login, candidate: SignIn) {
    const replace = (work: (tx: Tx, current: Login, signIn: SignIn) => void) =>
      store.change((tx) => {
        const current = tx.table("tool_logins").get(row.id);
        if (
          current?.signIn?.execution === candidate.execution &&
          current.signIn.step === candidate.step &&
          current.signIn.check === candidate.check
        )
          work(tx, current, current.signIn);
      });
    if (candidate.step === "terminal") {
      const facts = await backend.inspect(candidate.execution);
      if (facts?.state === "running" || facts?.state === "possibly_started") return 1000;
      replace((tx, current) => {
        if (facts?.ending?.known && facts.ending.success) {
          change(tx, current, {
            signIn: { ...candidate, step: "asking", check: id<"execution">().parse(clock.newId()) },
          });
        } else {
          drop(tx, current, candidate);
          change(tx, current, {
            signIn: undefined,
            problem: "The sign-in did not finish. Open it again.",
          });
        }
      });
      return 0;
    }
    if (candidate.step === "asking" && candidate.check) {
      const definition = toolDetails(row.tool);
      const answer =
        definition?.enabled === false
          ? "signed_out"
          : await checkToolAccount(
              backend,
              candidate.check,
              { ...row, folder: candidate.folder, definition },
              "candidate",
            );
      if (answer === "pending" || (typeof answer === "object" && "busy" in answer)) return 1000;
      const check = candidate.check;
      const unavailable =
        typeof answer === "object" && "unavailable" in answer ? answer.unavailable : undefined;
      const again = answer === "retry" || answer === "refused" || unavailable !== undefined;
      replace((tx, current) => {
        endToolCheck(tx, check);
        if (again) {
          change(tx, current, {
            signIn: { ...candidate, check: id<"execution">().parse(clock.newId()) },
            problem:
              unavailable ?? `${toolLabel(row.tool)} could not be reached. Runvo will try again.`,
          });
        } else if (typeof answer === "string" || "unavailable" in answer) {
          drop(tx, current, candidate);
          change(tx, current, {
            signIn: undefined,
            problem: `${toolLabel(row.tool)} did not confirm this sign-in. Open it again.`,
          });
        } else {
          const other =
            !isBuiltInTool(current.tool) ||
            (current.accountId !== undefined && current.accountId !== answer.accountId);
          change(tx, current, {
            signIn: {
              ...candidate,
              step: other ? "accept" : "use",
              account: answer.account,
              accountId: answer.accountId,
            },
            problem: undefined,
          });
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
      if (current.folder && current.folder !== candidate.folder)
        removeFolder(tx, row.id, current.folder, [current.madeBy, current.test]);
      if (candidate.account && candidate.accountId)
        rememberToolAccount(tx, current, {
          account: candidate.account,
          accountId: candidate.accountId,
        });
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
    const definition = toolDetails(row.tool);
    const answer =
      definition?.enabled === false
        ? "signed_out"
        : await checkToolAccount(backend, check, { ...row, folder, definition }, "current");
    if (answer === "pending") return 1000;
    store.change((tx) => {
      endToolCheck(tx, check);
      const current = tx.table("tool_logins").get(row.id);
      if (current?.test !== check) return;
      const problem =
        typeof answer === "object" && "busy" in answer
          ? "This login is in use. Test it again when the other execution finishes."
          : typeof answer === "object" && "unavailable" in answer
            ? answer.unavailable
            : answer === "retry"
              ? `${toolLabel(row.tool)} could not be reached. Try again.`
              : answer === "refused"
                ? `${toolLabel(row.tool)} did not confirm this login. Test it again, or sign in again if it has ended.`
                : typeof answer === "string"
                  ? "Sign in again to use this login."
                  : answer.accountId !== row.accountId
                    ? `${toolLabel(row.tool)} reported a different account. Sign in again.`
                    : `${toolLabel(row.tool)} confirmed this login.`;
      if (typeof answer === "object" && "accountId" in answer)
        rememberToolAccount(tx, current, answer);
      if (
        typeof answer === "object" &&
        "accountId" in answer &&
        answer.accountId === current.accountId
      ) {
        for (const execution of tx.table("executions").find({ logOver: false })) {
          if (
            !execution.tools?.some((entry) => entry.id === row.id && entry.failedFolder === folder)
          )
            continue;
          tx.table("executions").replace(execution, {
            ...execution,
            tools: execution.tools.map((entry) =>
              entry.id === row.id ? { ...entry, failedFolder: undefined } : entry,
            ),
          });
        }
      }
      change(tx, current, { test: undefined, problem });
    });
    return undefined;
  }

  const toolDetails = (tool: string) => store.read((tx) => tx.table("tool_definitions").get(tool));
  return {
    ...toolDefinitions(
      { store, backend, clock },
      () => !!paused(),
      (tx, who, tool) => {
        for (const { id } of tx.table("tool_logins").find({ tool })) revokeIn(tx, who, id, true);
      },
    ),
    async "tool.list"() {
      return ok(
        store.read((tx) =>
          tx
            .table("tool_logins")
            .find()
            .map(
              ({
                id,
                tool,
                name,
                host,
                account,
                projects,
                defaults,
                enabled,
                folder,
                signIn,
                test,
                problem,
              }) => ({
                id,
                tool,
                host,
                name,
                account,
                projects,
                defaults,
                enabled,
                ready: enabled && !!folder,
                checking: !!test || signIn?.step === "asking" || signIn?.step === "use",
                problem,
                ...(signIn?.step === "accept" &&
                  signIn.account && {
                    otherAccount: { account: signIn.account, candidate: signIn.execution },
                  }),
              }),
            ),
        ),
      );
    },
    async "tool.save"(who, { login, tool, host, name, projects, defaults }) {
      return store.change((tx) => {
        const rows = tx.table("tool_logins");
        const previous = login && rows.get(login);
        if (login && !previous) return missing();
        const use = previous?.tool ?? tool ?? "gh";
        const definition = tx.table("tool_definitions").get(use);
        if (!isBuiltInTool(use) && !definition?.login)
          return refuse("invalid", "Choose a tool that uses a login.", { field: "tool" });
        if (previous && tool && tool !== previous.tool)
          return refuse("invalid", "You can't change the tool for a login.");
        const server =
          use === "glab" ? gitLabHost(host ?? previous?.host ?? TOOLS.glab.host) : undefined;
        if (use !== "glab" && host !== undefined)
          return refuse(
            "invalid",
            use === "gh"
              ? "GitHub logins do not accept a host."
              : "Custom tool logins use the hosts in the tool definition.",
            { field: "host" },
          );
        if (use === "glab" && !server)
          return refuse("invalid", "Enter a public GitLab host name with an optional port.", {
            field: "host",
          });
        if (previous && server !== previous.host)
          return refuse("invalid", "You can't change the host for a login.", { field: "host" });
        if (rows.find({ name, tool: use }).some((row) => row.id !== login))
          return refuse("invalid", "That login name is already used.", { field: "name" });
        if (
          projects.some(
            (project) =>
              tx.table("projects").get(project)?.removedAt !== undefined ||
              !tx.table("projects").get(project),
          )
        )
          return refuse("not_found", "A chosen project does not exist.", { field: "projects" });
        if (defaults.some((project) => !projects.includes(project)))
          return refuse(
            "invalid",
            "Allow a project to use this login before making it the default.",
            { field: "defaults" },
          );
        const row: Login = {
          ...(previous ?? {
            id: id<"login">().parse(clock.newId()),
            tool: use,
            ...(server && { host: server }),
            enabled: false,
            revision: 0,
          }),
          name,
          projects: [...new Set(projects)],
          defaults: [...new Set(defaults)],
        };
        for (const other of rows.find()) {
          if (
            other.id !== row.id &&
            other.tool === use &&
            other.defaults.some((project) => defaults.includes(project))
          )
            change(tx, other, {
              defaults: other.defaults.filter((project) => !defaults.includes(project)),
            });
        }
        if (previous) rows.replace(previous, row);
        else rows.add(row);
        offerFooter(tx, row);
        audit(tx, who, "tool.save", row.id);
        return ok(row.id);
      });
    },
    async "tool.sign_in"(who, { login, method }) {
      if (paused())
        return refuse("paused", "Sign-in is unavailable while Runvo is paused for maintenance.");
      const row = get(login);
      if (!row) return missing();
      const definition = toolDetails(row.tool);
      if (!isBuiltInTool(row.tool) && !definition?.enabled)
        return refuse("unavailable", "This tool is missing or switched off.");
      if (method === "device" && row.tool === "glab") return refuse("invalid", GITLAB_TOKEN_ONLY);
      if (definition && method !== "device")
        return refuse("invalid", "Open the sign-in command for this tool.");
      const differentMethod = () =>
        refuse(
          "changed_meanwhile",
          `A different ${toolLabel(row.tool)} sign-in terminal is already open. Finish it or press Ctrl-C to close it before switching methods.`,
        );
      if (row.signIn?.step === "terminal")
        return row.signIn.method === method
          ? ok({
              terminal: row.signIn.execution,
              ...(who.key?.may === "use_everything" && { tool: row.tool }),
            })
          : differentMethod();
      if (row.signIn && row.signIn.step !== "accept")
        return refuse("changed_meanwhile", "Runvo is checking this sign-in. Wait a moment.");
      const pending = opening.get(login);
      if (pending) return pending.method === method ? pending.answer : differentMethod();
      const answer = open(who, row, method, definition).finally(() => opening.delete(login));
      opening.set(login, { method, answer });
      return answer;
    },
    async "tool.accept"(who, { login, candidate, accept }) {
      return store.change((tx) => {
        const row = tx.table("tool_logins").get(login);
        if (!row) return missing();
        if (row.signIn?.step !== "accept" || row.signIn.execution !== candidate)
          return refuse("changed_meanwhile", "This account confirmation is over.");
        if (accept) {
          change(tx, row, { signIn: { ...row.signIn, step: "use" } });
          tx.jobs.add({
            key: `tool_sign_in:${candidate}:accepted`,
            job: { do: "tool_sign_in", login },
          });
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
        if (!isBuiltInTool(row.tool) && !tx.table("tool_definitions").get(row.tool)?.enabled)
          return refuse("unavailable", "This tool is missing or switched off.");
        if (!row.folder || !row.enabled)
          return refuse("unavailable", "Sign in before testing this login.");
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
            .find(({ signIn }) => signIn?.step === "terminal" && signIn.execution === execution)
            ?.signIn?.execution,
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
          if (signIn || test)
            change(tx, row, { ...(signIn && { signIn: undefined }), test: undefined });
          return [
            ...(signIn ? [signIn.folder] : []),
            ...(test && folder ? [`tool-check/${test}`] : []),
          ];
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
