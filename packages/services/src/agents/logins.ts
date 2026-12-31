import {
  type AgentName,
  canChangeModel,
  type ExecutionId,
  type LoginId,
  refuse,
} from "@runvo/core";
import type { AgentCatalog, Backend, Clock, Job, Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { stopMainLogin } from "../chat/state";
import type { Services } from "../interfaces";
import { addJobs, apply, loginOf, startWaiting, syncSignIn, unfinishedRuns } from "../runs/change";
import { changed, signInEnded } from "../system";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const TOO_LATE = "This sign-in can't be used any more. Sign in again.";
type LaunchSpec = Parameters<Backend["launch"]>[0];
type Login = Row<"logins">;
type SignIn = NonNullable<Login["signIn"]>;

type LoginJob = Extract<
  Job["job"],
  { do: "sign_in" | "ask_models" | "ask_usage" | "stop_usage" | "clean_login" }
>;

export async function openLoginTerminal(
  { store, backend }: Pick<Ports, "store" | "backend">,
  login: LoginId,
  spec: Parameters<Backend["auth_session"]>[0],
  save: (tx: Tx, signIn: SignIn) => Awaited<ReturnType<Services["agents"]["agent.sign_in"]>>,
) {
  const stopped = (tx: ReadTx) =>
    (tx.table("settings").get("stop_all")?.value as { at: number } | undefined)?.at;
  const stoppedBefore = store.read(stopped);
  if ("tool" in spec && !spec.definition) {
    const image = await backend.prepare_image(spec.tool, "tool");
    if (!image.ok) return image;
    if (store.read(stopped) !== stoppedBefore)
      return refuse("paused", "Everything was stopped. Open the sign-in again.");
  }
  let opened = await backend.auth_session(spec);
  const facts = opened.ok ? await backend.inspect(opened.value.execution) : null;
  if (opened.ok && (facts?.state === "over" || facts?.state === "never_started")) {
    const { execution, folder } = opened.value;
    store.change((tx) => removeFolder(tx, login, folder, [execution]));
    await backend.clean_login(login, folder);
    opened = await backend.auth_session(spec);
  }
  if (!opened.ok) return opened;
  const { execution, folder } = opened.value;
  return store.change((tx) => {
    const stoppedAt = stopped(tx);
    if (stoppedAt !== undefined && stoppedAt !== stoppedBefore) {
      removeFolder(tx, login, folder, [execution]);
      return refuse("paused", "Everything was stopped. Open the sign-in again.");
    }
    return save(tx, { step: "terminal", execution, folder });
  });
}

/** False if the runner answers, but refuses. */
export async function useLogin(backend: Backend, id: LoginId, folder: string): Promise<boolean> {
  try {
    await backend.use_login(id, folder);
    return true;
  } catch {
    // Throws if the runner is away: then the job is tried again.
    await backend.usage();
  }
  return backend.use_login(id, folder).then(
    () => true,
    () => false,
  );
}

function updateSignIn(tx: Tx, clock: Clock, run: Row<"runs">) {
  if (syncSignIn(tx, clock, run))
    tx.events.add({
      at: clock.now(),
      about: { run: run.id, project: run.project },
      is: "run",
      data: null,
    });
}

/** Lets every step go on that waited for this sign-in. */
export function signedIn(tx: Tx, clock: Clock, agent: AgentName) {
  for (const run of unfinishedRuns(tx)) {
    for (const attempt of run.facts.attempts) {
      const step = run.facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
      if (step?.type !== "agent") continue;
      if (
        (attempt.modelPick?.choice?.agent ?? step.agent) === agent &&
        attempt.agent?.waits.some((wait) => wait.for === "sign_in")
      )
        apply(tx, clock, run.id, { is: "agent", attempt: attempt.id, event: { is: "signed_in" } });
      if (
        attempt.state === "waiting_input" &&
        attempt.modelPick &&
        !attempt.modelPick.choice &&
        !attempt.modelPick.quota &&
        Array.isArray(step.pick_from) &&
        step.pick_from.some((level) => level.some((choice) => choice.agent === agent))
      )
        apply(tx, clock, run.id, { is: "model_login_ready", attempt: attempt.id });
    }
    const current = tx.table("runs").get(run.id);
    if (current) updateSignIn(tx, clock, current);
  }
  startWaiting(tx);
}

export function changeLogin(tx: Tx, clock: Clock, id: LoginId, fields: Partial<Login>) {
  const row = tx.table("logins").get(id);
  if (!row) return;
  const next = { ...row, ...fields };
  tx.table("logins").replace(row, next);
  if (row.main) {
    if (row.folder && row.folder !== next.folder) stopMainLogin(tx, clock, id);
    changed(tx, clock.now(), "agents");
    return;
  }
  if (row.folder !== undefined && !row.expired && (next.folder === undefined || next.expired)) {
    for (const run of unfinishedRuns(tx)) {
      if (
        run.facts.compiled.steps.some(
          ({ step }) => step.type === "agent" && step.agent === row.agent,
        ) ||
        run.facts.attempts.some((attempt) => attempt.modelPick?.choice?.agent === row.agent)
      )
        updateSignIn(tx, clock, run);
    }
  }
  if (
    row.folder !== next.folder ||
    row.expired !== next.expired ||
    row.models !== next.models ||
    row.usage !== next.usage ||
    row.usageFailedAt !== next.usageFailedAt
  ) {
    for (const run of unfinishedRuns(tx)) {
      for (const { step } of run.facts.compiled.steps) {
        if (
          step.type !== "agent" ||
          !Array.isArray(step.pick_from) ||
          !step.pick_from.flat().some(({ agent }) => agent === row.agent)
        )
          continue;
        const attempt = run.facts.attempts.findLast((entry) => entry.step === step.id);
        if (
          attempt?.quotaReached &&
          canChangeModel(run.facts, attempt) &&
          attempt.quotaReached.until > clock.now()
        )
          addJobs(tx, clock, run.facts, [
            {
              do: "quota_pick",
              attempt: attempt.id,
              launchVersion: attempt.quotaReached.launchVersion,
              at: clock.now(),
            },
          ]);
      }
    }
  }
  changed(tx, clock.now(), "agents");
}

/** Forgets a sign-in that isn't used: its terminal ends and its folder goes. */
export function dropSignIn(
  tx: Tx,
  clock: Clock,
  login: LoginId,
  { execution, folder, check }: SignIn,
  problem?: string,
) {
  changeLogin(tx, clock, login, { signIn: undefined, ...(problem && { problem }) });
  removeFolder(tx, login, folder, [execution, check]);
}

/** The provider refused the login that this folder holds. */
export function signedOut(
  tx: Tx,
  clock: Clock,
  agents: AgentCatalog | undefined,
  { id, folder }: { id: LoginId; folder: string },
) {
  const login = tx.table("logins").get(id);
  if (!login) return;
  // Somebody signed in while this step still had the folder of before.
  if (!login.main && login.folder !== undefined && login.folder !== folder && !login.expired)
    return signedIn(tx, clock, login.agent);
  if (login.folder !== folder) return;
  const name = agents?.facts(login.agent).name ?? login.agent;
  changeLogin(tx, clock, id, {
    expired: true,
    problem: `${name} doesn't accept this sign-in any more. Sign in again.`,
  });
}

/**
 * `executions`: the sign-in that made the folder, and questions that may still be asked with it.
 */
export function removeFolder(
  tx: Tx,
  login: LoginId,
  folder: string,
  executions: (ExecutionId | undefined)[],
  block = false,
) {
  tx.jobs.add({
    key: `clean_login:${folder}:${block}`,
    job: {
      do: "clean_login",
      login,
      folder,
      block,
      executions: executions.filter((one) => one !== undefined),
    },
  });
}

export const askModels = (tx: Tx, login: LoginId) =>
  tx.jobs.add({ key: `ask_models:${login}:now`, job: { do: "ask_models", login } });

/**
 * Only page opens look at the age of a successful answer. Automatic requests also respect the last
 * failure.
 */
export function askUsage(
  tx: Tx,
  clock: Clock,
  id: LoginId,
  when: "stale" | "now" | "limit",
  folder?: string,
) {
  if (when !== "now" && tx.table("settings").get("stop_all")) return;
  const row = tx.table("logins").get(id);
  if (
    !row?.folder ||
    row.expired ||
    row.signIn ||
    row.usageAsk ||
    (folder !== undefined && folder !== row.folder)
  )
    return;
  const fresh = (at?: number) => at !== undefined && clock.now() - at < 10 * MINUTE;
  if ((when !== "now" && fresh(row.usageFailedAt)) || (when === "stale" && fresh(row.usage?.at)))
    return;
  const execution = clock.newId() as ExecutionId;
  changeLogin(tx, clock, id, { usageAsk: { execution } });
  tx.jobs.add({ key: `ask_usage:${execution}`, job: { do: "ask_usage", login: id, execution } });
}

export function stopUsage(
  tx: Tx,
  clock: Clock,
  id: LoginId,
  question: NonNullable<Login["usageAsk"]>,
) {
  const { execution } = question;
  changeLogin(tx, clock, id, {
    usageAsk: question.started ? { ...question, stopping: true } : undefined,
  });
  if (!question.started) return [];
  tx.jobs.add({ key: `stop_usage:${execution}`, job: { do: "stop_usage", login: id, execution } });
  return [`usage/${execution}`];
}

/**
 * A short question to a CLI, in a container of its own. Asking again for the same execution is the
 * same question.
 */
function question(
  kind: "ask_cli" | "account_check",
  execution: ExecutionId,
  agent: AgentName,
  login: { id: LoginId; folder: string },
  command: string[],
  agents: AgentCatalog,
): LaunchSpec {
  return {
    owner: `login/${execution}`,
    epoch: 1,
    execution,
    startKey: `login:${execution}`,
    generation: 1,
    kind,
    image: "agent",
    ask: { agent, command },
    env: {},
    secrets: [],
    login,
    tools: [],
    files: { from: "none", siblings: {} },
    hosts: agents.facts(agent).hosts.signIn,
    limits: { seconds: 120, cpu: 1, memoryMb: 1024, diskMb: 1024, logMb: 10 },
  };
}

/**
 * The work behind sign-ins, model lists and usage. Each answers after how many milliseconds it
 * wants to be called again; nothing means that it is done.
 */
export function makeLoginJobs(
  { store, backend, clock, agents }: Ports,
  all: () => Services,
  opening: (id: LoginId) => boolean,
) {
  const rowOf = (id: LoginId) => store.read((tx) => tx.table("logins").get(id));

  /** What the CLI printed, a refusal, or "wait". */
  async function ask(
    spec: LaunchSpec,
    retryDiskFull = true,
  ): Promise<{ output: string; succeeded: boolean } | { problem: string } | "wait"> {
    const launched = await backend.launch(spec);
    if (!launched.admitted) {
      const retry =
        launched.again &&
        launched.why !== "login_changed" &&
        (retryDiskFull || launched.why !== "disk_full");
      return retry ? "wait" : { problem: TOO_LATE };
    }
    const facts = launched.facts ?? (await backend.inspect(spec.execution));
    if (!facts || facts.state === "possibly_started" || facts.state === "running") return "wait";
    if (facts.state === "never_started" || facts.cleaned)
      return { problem: facts.why ?? "The agent couldn't be asked." };
    const lines: string[] = [];
    for await (const line of backend.read_log(spec.execution, 0))
      if (line.stream === "out") lines.push(line.text);
    return {
      output: lines.join("\n"),
      succeeded: facts.ending?.known === true && facts.ending.success && !facts.logGap,
    };
  }

  async function stop(execution: ExecutionId) {
    await backend.stop(execution, "stopped");
    const state = (await backend.inspect(execution))?.state;
    return state !== "running" && state !== "possibly_started";
  }

  const expired = async (execution: ExecutionId): Promise<{ problem: string } | "wait"> =>
    (await stop(execution)) ? { problem: TOO_LATE } : "wait";

  const cleanUp = (tx: Tx, execution: ExecutionId) =>
    tx.jobs.add({
      key: `cleanup_check:${execution}`,
      job: { do: "cleanup_check", execution, disposition: "saved" },
    });

  async function signIn({
    login: id,
  }: Extract<LoginJob, { do: "sign_in" }>): Promise<number | undefined> {
    const row = rowOf(id);
    const now = row?.signIn;
    if (!row || !now || !agents || now.step === "accept") return undefined;
    /** Changes nothing if this sign-in was given up meanwhile. */
    const change = (work: (tx: Tx, login: Login) => void) =>
      store.change((tx) => {
        const login = tx.table("logins").get(id);
        if (login?.signIn?.execution === now.execution) work(tx, login);
      });
    if (now.step === "terminal") {
      const facts = await backend.inspect(now.execution);
      if (facts?.state === "running" || facts?.state === "possibly_started") return SECOND;
      const good = facts?.state === "over" && facts.ending?.known && facts.ending.success;
      change((tx) => {
        if (!good)
          return dropSignIn(tx, clock, id, now, "The sign-in wasn't finished. Open it again.");
        changeLogin(tx, clock, id, {
          signIn: { ...now, step: "asking", check: clock.newId() as ExecutionId },
        });
      });
      return 0;
    }
    if (row.asking) return SECOND;
    if (now.step === "asking" && now.check) {
      const { command, read } = agents.account(row.agent);
      const { check } = now;
      const answer = await ask(
        question("account_check", check, row.agent, { id, folder: now.folder }, command, agents),
      );
      if (answer === "wait") return SECOND;
      const found = "output" in answer ? read(answer.output) : undefined;
      const problem =
        "problem" in answer
          ? answer.problem
          : found && !found.ok
            ? (found.problems[0]?.text ?? "The agent didn't say who is signed in.")
            : undefined;
      const account = found?.ok && found.value.signedIn ? found.value : undefined;
      change((tx, login) => {
        cleanUp(tx, check);
        if (!account)
          return dropSignIn(
            tx,
            clock,
            id,
            now,
            problem ?? "Nobody signed in. Open the sign-in again.",
          );
        const other = login.account !== undefined && login.account !== account.account;
        changeLogin(tx, clock, id, {
          signIn: {
            ...now,
            step: other ? "accept" : "use",
            ...(account.account && { account: account.account }),
          },
          problem: undefined,
        });
      });
      return 0;
    }
    if (!(await useLogin(backend, id, now.folder))) {
      change((tx) => dropSignIn(tx, clock, id, now, TOO_LATE));
      return undefined;
    }
    change((tx, { asking, folder, madeBy, account: previous }) => {
      const { account } = now;
      if (folder !== undefined && folder !== now.folder)
        removeFolder(tx, id, folder, [madeBy, asking]);
      changeLogin(tx, clock, id, {
        folder: now.folder,
        madeBy: now.execution,
        account,
        signIn: undefined,
        expired: undefined,
        problem: undefined,
        asking: undefined,
        ...(row.main && {
          models: undefined,
          modelsAt: undefined,
          connectedAt: folder && !row.expired ? (row.connectedAt ?? 0) : clock.now(),
        }),
        ...((account === undefined || previous !== account) && {
          usage: undefined,
          usageFailedAt: undefined,
        }),
      });
      askModels(tx, id);
      if (!row.main) {
        signedIn(tx, clock, row.agent);
        askUsage(tx, clock, id, "now");
      }
    });
    return undefined;
  }

  async function models({
    login: id,
  }: Extract<LoginJob, { do: "ask_models" }>): Promise<number | undefined> {
    const row = rowOf(id);
    if (!row?.folder || !agents || (row.expired && !row.asking)) return undefined;
    if (
      !row.asking &&
      (row.usageAsk || opening(id) || row.signIn?.step === "asking" || row.signIn?.step === "use")
    )
      return SECOND;
    const { folder } = row;
    const execution = row.asking ?? (clock.newId() as ExecutionId);
    if (!row.asking) store.change((tx) => changeLogin(tx, clock, id, { asking: execution }));
    const { command, read } = agents.models(row.agent);
    const answer = row.expired
      ? await expired(execution)
      : await ask(question("ask_cli", execution, row.agent, { id, folder }, command, agents));
    if (answer === "wait") return SECOND;
    const found = "output" in answer ? read(answer.output) : undefined;
    store.change((tx) => {
      cleanUp(tx, execution);
      const current = tx.table("logins").get(id);
      if (!current?.folder || current.asking !== execution) return;
      // What is stored stays when the CLI can't be asked.
      changeLogin(tx, clock, id, {
        asking: undefined,
        ...(found?.ok && { models: found.value, modelsAt: clock.now() }),
      });
      tx.jobs.add({
        key: `ask_models:${id}`,
        notBefore: clock.now() + DAY,
        job: { do: "ask_models", login: id },
      });
    });
    return undefined;
  }

  async function usage({
    login: id,
    execution,
  }: Extract<LoginJob, { do: "ask_usage" | "stop_usage" }>): Promise<number | undefined> {
    const row = rowOf(id);
    if (row?.usageAsk?.execution !== execution || row.usageAsk.stopping || !row.folder || !agents)
      return;
    if (row.asking || opening(id)) return SECOND;
    if (!row.usageAsk.started) {
      if (row.signIn || row.expired) {
        store.change((tx) => changeLogin(tx, clock, id, { usageAsk: undefined }));
        return;
      }
      store.change((tx) => changeLogin(tx, clock, id, { usageAsk: { execution, started: true } }));
    }
    const { command, read } = agents.usage(row.agent);
    const answer = await (row.expired
      ? expired(execution)
      : ask(
          question("ask_cli", execution, row.agent, { id, folder: row.folder }, command, agents),
          false,
        )
    ).catch(() => null);
    if (answer === "wait") return SECOND;
    const at = clock.now();
    const found =
      answer && "output" in answer && answer.succeeded ? read(answer.output, at) : undefined;
    store.change((tx) => {
      const current = tx.table("logins").get(id);
      if (
        current?.usageAsk?.execution !== execution ||
        current.usageAsk.stopping ||
        !current.folder
      )
        return;
      if (!answer) {
        changeLogin(tx, clock, id, { usageFailedAt: at });
        stopUsage(tx, clock, id, current.usageAsk);
        return;
      }
      cleanUp(tx, execution);
      changeLogin(tx, clock, id, {
        usageAsk: undefined,
        ...(found?.ok
          ? { usage: { windows: found.value, at }, usageFailedAt: undefined }
          : { usageFailedAt: at }),
      });
    });
  }

  async function clean({
    login,
    folder,
    executions,
    block,
  }: Extract<LoginJob, { do: "clean_login" }>): Promise<number | undefined> {
    if (block) await backend.block({ login, folder, version: 0 });
    for (const execution of executions) if (!(await stop(execution))) return SECOND;
    store.change((tx) => {
      signInEnded(tx, clock.now(), folder);
      const row = tx.table("logins").get(login);
      if (!row || row.folder) return;
      const models = row.asking && executions.includes(row.asking);
      const usage = row.usageAsk && executions.includes(row.usageAsk.execution);
      if (models || usage)
        changeLogin(tx, clock, login, {
          ...(models && { asking: undefined }),
          ...(usage && { usageAsk: undefined }),
        });
    });
    const used = store.read((tx) =>
      tx
        .table("executions")
        .find({ logOver: false })
        .some(
          (row) =>
            row.login?.folder === folder ||
            (row.slotAt !== undefined && row.tools?.some((tool) => tool.folder === folder)),
        ),
    );
    const inChat = store.read((tx) =>
      tx
        .table("conversations")
        .find()
        .some(({ box }) => box?.folder === folder),
    );
    if (used || inChat) return 5 * SECOND;
    for (const execution of executions) await backend.cleanup(execution, "dropped", "nothing");
    await backend.clean_login(login, folder);
    return undefined;
  }

  return async (job: LoginJob): Promise<number | undefined> => {
    if (job.do === "clean_login") return clean(job);
    if (job.do === "stop_usage") {
      if (!(await stop(job.execution))) return SECOND;
      store.change((tx) => {
        if (tx.table("logins").get(job.login)?.usageAsk?.execution === job.execution)
          changeLogin(tx, clock, job.login, { usageAsk: undefined });
        cleanUp(tx, job.execution);
        signInEnded(tx, clock.now(), `usage/${job.execution}`);
      });
      return;
    }
    // Nothing starts then, so there is nobody to ask.
    if (all().system.locked() !== undefined || all().system.standby()) return MINUTE;
    return job.do === "sign_in" ? signIn(job) : job.do === "ask_models" ? models(job) : usage(job);
  };
}

/** Every CLI has one login, also before anybody signed in. */
export function ensureLogin(tx: Tx, clock: Clock, agent: AgentName, main?: true): Login {
  const found = main ? tx.table("logins").find({ agent, main })[0] : loginOf(tx, agent);
  if (found) return found;
  const row: Login = { id: clock.newId() as LoginId, agent, ...(main && { main }) };
  tx.table("logins").add(row);
  return row;
}
