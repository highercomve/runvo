import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { id, type PipelineId } from "@runvo/core";
import type { RunView } from "../packages/api/src";
import {
  command,
  envOf,
  github,
  isSha,
  reader,
  repo,
  run,
  type Settings,
  sameBuild,
  save,
  short,
  sync,
  updateEnv,
} from "./host";
import { cleanLab, type Rehearsal, rehearse } from "./rehearsal";

const interval = 10_000;
/** How long the three services may need to agree on their version after an update. */
const CONFIRM = 10 * 60_000;
const wait = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal });
const root = resolve(import.meta.dir, "..");
type Reader = Awaited<ReturnType<typeof reader>>;
type Target = { run: string; commit: string };
type Intent = Target & {
  pipeline: PipelineId;
  from: string;
  head: string;
  stage: "ready" | "started";
  unsureSince?: number;
};
type Outcome = Target & { success: boolean; words: string; reported?: true };
type Lab = Rehearsal & {
  state: "working" | "success" | "failure";
  published?: true;
  reason?: string;
};
type Journal = { used: string[]; lab?: Lab; intent?: Intent; outcomes?: Outcome[] };
const step = (view: RunView, name: string) => view.steps.find((entry) => entry.name === name);

function stateOf(root: string): Journal {
  const file = `${root}/.runvo/deployer-state.json`;
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { used: [] };
}

export function settingsOf(root: string): Settings {
  const file = `${root}/.runvo/deployer.json`;
  if ((statSync(file).mode & 0o777) !== 0o600)
    throw Error("Set the deployer settings file to mode 600.");
  const settings: Settings = JSON.parse(readFileSync(file, "utf8"));
  if (
    typeof settings.key !== "string" ||
    !settings.key ||
    !id<"pipeline">().safeParse(settings.pipeline).success
  )
    throw Error("Run ./deployer on to set up the watcher.");
  return settings;
}

async function mark(
  root: string,
  commit: string,
  context: "update-rehearsal" | "runvo-deployed",
  state: "success" | "failure",
  description: string,
  rehearsalRun?: string,
) {
  if (!isSha(commit)) throw Error("Cannot publish a status without a full commit SHA.");
  await run(
    root,
    [
      "gh",
      "api",
      "--hostname",
      "github.com",
      "--method",
      "POST",
      `repos/${repo}/statuses/${commit}`,
      "-f",
      `context=${context}`,
      "-f",
      `state=${state}`,
      "-f",
      `description=${description.slice(0, 140)}`,
      ...(rehearsalRun
        ? ["-f", `target_url=${github}/commit/${commit}#runvo-${rehearsalRun}`]
        : []),
    ],
    `Could not publish ${context}. Check gh auth status on this computer.`,
    { signal: AbortSignal.timeout(interval) },
  );
}

async function latest({ call }: Reader, pipeline: PipelineId) {
  const id = (await call("run.list", { pipeline })).items[0]?.id;
  if (!id) return;
  const view = await call("run.get", { id });
  if (view.id !== id || view.pipeline !== pipeline) throw Error("Runvo returned a different run.");
  return view;
}

function target(view: RunView) {
  const commit =
    view.inputs.commit === "" || view.inputs.commit === undefined
      ? view.commit
      : view.inputs.commit;
  if (view.repo !== github || view.ref !== "main" || !isSha(commit))
    throw Error("The run must name a full commit SHA in Runvo's main repository.");
  return commit;
}

function waiting(view: RunView) {
  return view.state === "running" && step(view, "rehearsal")?.state === "running";
}

function approved(view: RunView) {
  const deploy = step(view, "deploy");
  return (
    view.state === "succeeded" &&
    deploy?.state === "succeeded" &&
    deploy.approval?.answer === "approved"
  );
}

async function active({ call }: Reader, view: RunView, draining = false) {
  const status = await call("system.status", {});
  const approvedAt = step(view, "deploy")?.approval?.at;
  if (
    !status.signedIn ||
    status.paused ||
    status.stopping ||
    status.locked ||
    (!draining && status.updating) ||
    status.standby ||
    (status.lastStopAt !== undefined && status.lastStopAt >= (approvedAt ?? view.begin))
  )
    throw Error("Runvo is paused, stopped, locked or updating. Start a new deploy run.");
  if ((await call("project.list", {})).find(({ id }) => id === view.project)?.paused !== false)
    throw Error("The deploy project is paused or unavailable.");
}

async function installed({ call }: Reader) {
  const { parts } = await call("system.about", {});
  const commit = parts.server.commit;
  if (!isSha(commit) || !sameBuild(parts, commit))
    throw Error("Runvo's server, runner and proxy must report the same clean commit.");
  return commit;
}

const git = (root: string, ...args: string[]) =>
  command(root, ["git", "-c", "core.hooksPath=/dev/null", ...args]);

async function checkout(root: string) {
  const dirt = await git(root, "status", "--porcelain", "--untracked-files=normal");
  if (dirt.code || dirt.out) throw Error("Clean the Runvo checkout before deploying.");
  const head = await git(root, "rev-parse", "HEAD");
  if (head.code || !isSha(head.out)) throw Error("Could not read the checkout's commit.");
  return head.out;
}

async function checkMain(
  root: string,
  from: string,
  commit: string,
  signal = AbortSignal.timeout(60_000),
) {
  const git = (...args: string[]) =>
    command(root, ["git", "-c", "core.hooksPath=/dev/null", ...args], { signal });
  if (!isSha(from) || !isSha(commit) || from === commit)
    throw Error("Choose a commit newer than the installed one.");
  const origin = await git("remote", "get-url", "origin");
  if (
    origin.code ||
    !/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)highercomve\/runvo(?:\.git)?$/.test(
      origin.out,
    )
  )
    throw Error("The checkout's origin must be highercomve/runvo on GitHub.");
  if ((await git("fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main")).code)
    throw Error("Could not fetch origin/main.");
  if ((await git("merge-base", "--is-ancestor", commit, "refs/remotes/origin/main")).code)
    throw Error("The requested commit is not on origin/main.");
  if ((await git("merge-base", "--is-ancestor", from, commit)).code)
    throw Error("The requested commit does not follow the installed version.");
  const head = await checkout(root);
  if ((await git("merge-base", "--is-ancestor", head, commit)).code)
    throw Error("The checkout cannot fast-forward to the requested commit.");
  return head;
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : "Unexpected failure.";

async function rehearsal(
  root: string,
  settings: Settings,
  client: Reader,
  view: RunView,
  journal: Journal,
  persist: () => void,
  shutdown: AbortSignal,
) {
  const commit = target(view);
  const lab: Lab = {
    run: view.id,
    from: "",
    commit,
    label: `rehearsal-${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
    state: "working",
  };
  const deadline = (step(view, "rehearsal")?.begin ?? view.begin) + 40 * 60_000;
  const cancel = new AbortController();
  const timer = setTimeout(
    () => cancel.abort(Error("The rehearsal exceeded its 40-minute window.")),
    Math.max(0, deadline - Date.now()),
  );
  const signal = AbortSignal.any([cancel.signal, shutdown]);
  const stillWaiting = async () => {
    const now = await latest(await reader(root, settings), view.pipeline);
    if (now?.id !== view.id || now.replacedByStart || !waiting(now) || target(now) !== commit)
      throw Error("A newer start replaced the rehearsal or the run stopped waiting.");
  };
  let needsCleanup = false;
  let checking = false;
  const monitor = setInterval(async () => {
    if (checking || signal.aborted) return;
    checking = true;
    try {
      await stillWaiting();
    } catch (error) {
      cancel.abort(error);
    } finally {
      checking = false;
    }
  }, interval);
  try {
    await active(client, view);
    lab.from = await installed(client);
    await checkMain(root, lab.from, commit, signal);
    const memoryUntil = Date.now() + 20 * 60_000;
    while (!availableMemory()) {
      signal.throwIfAborted();
      const remaining = memoryUntil - Date.now();
      if (remaining <= 0) throw Error("8 GB of memory did not become available in 20 minutes.");
      await wait(Math.min(interval, remaining), signal);
    }
    await stillWaiting();
    await active(await reader(root, settings), view);
    if ((await installed(await reader(root, settings))) !== lab.from)
      throw Error("The installed version changed while waiting. Start a new deploy run.");
    signal.throwIfAborted();
    journal.lab = lab;
    persist();
    needsCleanup = true;
    try {
      await rehearse(root, lab, signal);
    } finally {
      await cleanLab(root, lab.label);
      needsCleanup = false;
    }
    signal.throwIfAborted();
    await stillWaiting();
    lab.state = "success";
  } catch (error) {
    // Leave an interrupted cleanup in the journal for the next poll.
    if (needsCleanup) throw error;
    lab.state = "failure";
    lab.reason = message(signal.aborted ? signal.reason : error);
  } finally {
    clearInterval(monitor);
    clearTimeout(timer);
  }
  journal.lab = lab;
  persist();
}

function availableMemory() {
  const available = Number(
    /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1],
  );
  if (!Number.isFinite(available)) throw Error("Could not read available memory.");
  return available >= 8 * 1024 * 1024;
}

function log(root: string, target: Target, outcome: string) {
  const line = `${target.run} ${target.commit} ${outcome.replace(/[\r\n]/g, " ")}`;
  const file = `${root}/.runvo/deploys.log`;
  if (
    !existsSync(file) ||
    !readFileSync(file, "utf8")
      .split("\n")
      .some((row) => row.endsWith(` ${line}`))
  ) {
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    sync(file);
    sync(`${root}/.runvo`);
    console.log(line);
  }
}

async function report(root: string, journal: Journal, persist: () => void) {
  for (const outcome of [...(journal.outcomes ?? [])]) {
    if (!outcome.reported) {
      log(root, outcome, outcome.words);
      if (Bun.which("notify-send"))
        await command(root, ["notify-send", "--", "Runvo deploy", outcome.words], {
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      outcome.reported = true;
      persist();
    }
    try {
      if (isSha(outcome.commit))
        await mark(
          root,
          outcome.commit,
          "runvo-deployed",
          outcome.success ? "success" : "failure",
          outcome.words,
        );
    } catch (error) {
      log(root, outcome, message(error));
      return;
    }
    journal.outcomes?.shift();
    persist();
  }
}

function outcome(
  journal: Journal,
  target: Target,
  success: boolean,
  words: string,
  persist: () => void,
) {
  journal.outcomes ??= [];
  journal.outcomes.push({ run: target.run, commit: target.commit, success, words });
  delete journal.intent;
  persist();
}

async function authorize(client: Reader, intent: Intent, draining = false) {
  const view = await latest(client, intent.pipeline);
  if (
    !view ||
    view.id !== intent.run ||
    view.replacedByStart ||
    !approved(view) ||
    target(view) !== intent.commit ||
    step(view, "deploy")?.approval?.message !==
      `Deploy ${short(intent.commit)}? Runvo restarts and is away for a few minutes.`
  )
    throw Error("The approval is no longer current. Start a new deploy run.");
  await active(client, view, draining);
}

async function verify(root: string, settings: Settings, intent: Intent, persist: () => void) {
  let current: string;
  try {
    current = await installed(await reader(root, settings));
  } catch {
    if (intent.unsureSince === undefined) {
      intent.unsureSince = Date.now();
      persist();
    }
    if (Date.now() - intent.unsureSince >= CONFIRM)
      throw Error(
        "The server, runner and proxy did not all confirm the deployed commit within 10 minutes. About shows what each one runs.",
      );
    log(
      root,
      intent,
      "Waiting for the server, runner and proxy to confirm the deployed commit. If they stay down, check ./start logs.",
    );
    return false;
  }
  if (current === intent.from) throw Error("The update was interrupted without a checkpoint.");
  if (current !== intent.commit) throw Error("Runvo reports a different installed version.");
  return true;
}

async function continueDeploy(
  root: string,
  settings: Settings,
  journal: Journal,
  persist: () => void,
) {
  const intent = journal.intent;
  if (!intent) return false;
  const dir = `${root}/.runvo`;
  try {
    if (intent.pipeline !== settings.pipeline || !isSha(intent.commit) || !isSha(intent.from))
      throw Error("The deploy intent does not match these settings.");
    if ((await command(root, ["flock", "-n", `${dir}/update.lock`, "true"])).code) return false;
    const phase = existsSync(`${dir}/update`)
      ? readFileSync(`${dir}/update`, "utf8").trim()
      : undefined;
    if (!phase && intent.stage === "started") {
      if (!(await verify(root, settings, intent, persist))) return false;
    } else {
      const head = await checkout(root);
      if (head !== intent.head && head !== intent.commit)
        throw Error("The checkout changed after approval.");
      if (existsSync(`${dir}/update-cancel`)) throw Error("Cancellation was requested.");
      if (phase !== undefined) {
        if (
          intent.stage !== "started" ||
          head !== intent.commit ||
          !existsSync(`${dir}/deployer-update`) ||
          readFileSync(`${dir}/deployer-update`, "utf8").trim() !== `${intent.run} ${intent.commit}`
        )
          throw Error("The update checkpoint does not belong to this approval.");
        const image = envOf(root).RUNVO_SERVER_IMAGE;
        if (!image) throw Error("The installed server image is unknown.");
        const recorded = await run(
          root,
          [
            "docker",
            "image",
            "inspect",
            "--format",
            '{{index .Config.Labels "runvo.commit"}}',
            "--",
            image,
          ],
          "Could not read the installed server image's commit.",
          {
            signal: AbortSignal.timeout(interval),
          },
        );
        if (recorded !== intent.from && recorded !== intent.commit)
          throw Error("The installed version changed during the update.");
        if (phase === "drain") {
          const client = await reader(root, settings);
          if (recorded !== intent.from || (await installed(client)) !== intent.from)
            throw Error("The installed version changed before draining.");
          await authorize(client, intent, true);
        }
      } else {
        await checkMain(root, intent.from, intent.commit);
        if ((await installed(await reader(root, settings))) !== intent.from)
          throw Error("The installed version changed after rehearsal.");
        await authorize(await reader(root, settings), intent);
        if (head !== intent.commit && (await git(root, "merge", "--ff-only", intent.commit)).code)
          throw Error("Could not fast-forward the checkout.");
        if ((await checkout(root)) !== intent.commit)
          throw Error("The checkout is not at the approved commit.");
        await authorize(await reader(root, settings), intent);
        intent.stage = "started";
        persist();
      }
      await run(root, ["./update"], "Update failed. See the deployer journal and ./start logs.", {
        env: {
          ...updateEnv(root),
          RUNVO_DEPLOY_RUN: intent.run,
          RUNVO_DEPLOY_COMMIT: intent.commit,
        },
        show: true,
      });
      if (existsSync(`${dir}/update`)) throw Error("The update left a checkpoint.");
      if (!(await verify(root, settings, intent, persist))) return false;
    }
    outcome(
      journal,
      intent,
      true,
      `Runvo deployed ${short(intent.commit)}. All three services agree.`,
      persist,
    );
    return true;
  } catch (error) {
    outcome(
      journal,
      intent,
      false,
      `${message(error)} Check ./start logs and the checkout before continuing ./update by hand.`,
      persist,
    );
    return false;
  }
}

export function unfinishedDeploy(root: string) {
  return Boolean(stateOf(root).intent || existsSync(`${root}/.runvo/update`));
}

export async function cleanInterruptedRehearsal(root: string, journal = stateOf(root)) {
  const lab = journal.lab;
  if (lab?.state !== "working") return;
  await cleanLab(root, lab.label);
  lab.state = "failure";
  lab.reason = "The rehearsal was interrupted. Start another deploy run.";
  save(`${root}/.runvo/deployer-state.json`, journal);
}

async function consider(
  root: string,
  settings: Settings,
  journal: Journal,
  persist: () => void,
  shutdown: AbortSignal,
) {
  const client = await reader(root, settings);
  const view = await latest(client, settings.pipeline);
  if (!view || journal.used.includes(view.id) || shutdown.aborted) return;
  if (waiting(view) && !view.replacedByStart && journal.lab?.run !== view.id)
    await rehearsal(root, settings, client, view, journal, persist, shutdown);
  const lab = journal.lab;
  if (
    lab?.run === view.id &&
    !lab.published &&
    lab.state !== "working" &&
    !shutdown.aborted &&
    waiting(view)
  ) {
    const current = await latest(await reader(root, settings), settings.pipeline);
    if (current?.id === view.id && !current.replacedByStart && waiting(current)) {
      const description = lab.from ? `from ${short(lab.from)} — ` : "";
      await mark(
        root,
        lab.commit,
        "update-rehearsal",
        lab.state,
        description + (lab.reason ?? "setup, update and smoke test passed"),
        lab.run,
      );
      lab.published = true;
      persist();
    }
  }
  if (!approved(view) || shutdown.aborted) return;
  let commit = "unknown";
  journal.used.push(view.id);
  try {
    commit = target(view);
    if (view.replacedByStart)
      throw Error("A newer start replaced the approval. Start a new deploy run.");
    if (lab?.run !== view.id || lab.commit !== commit || lab.state !== "success")
      throw Error(
        "No successful rehearsal from this watcher for the approved run. Start a new deploy run.",
      );
    await active(client, view);
    if ((await installed(client)) !== lab.from)
      throw Error("The installed version changed after rehearsal. Start a new deploy run.");
    const head = await checkMain(root, lab.from, commit);
    if (existsSync(`${root}/.runvo/update`)) throw Error("An update is already in progress.");
    shutdown.throwIfAborted();
    journal.intent = {
      run: view.id,
      pipeline: view.pipeline,
      from: lab.from,
      commit,
      head,
      stage: "ready",
    };
    persist();
  } catch (error) {
    outcome(journal, { run: view.id, commit }, false, message(error), persist);
  }
}

export async function poll(
  root: string,
  settings: Settings,
  shutdown = new AbortController().signal,
) {
  const journal = stateOf(root);
  const persist = () => save(`${root}/.runvo/deployer-state.json`, journal);
  await report(root, journal, persist);
  const pending = journal.outcomes?.at(-1);
  if (!journal.intent) {
    await cleanInterruptedRehearsal(root, journal);
    await consider(root, settings, journal, persist, shutdown);
  }
  const deployed = await continueDeploy(root, settings, journal, persist);
  if (journal.outcomes?.at(-1) !== pending) await report(root, journal, persist);
  return deployed;
}

if (import.meta.main) {
  const shutdown = new AbortController();
  process.on("SIGTERM", () => shutdown.abort(Error("The deployer was switched off.")));
  let last = "";
  while (!shutdown.signal.aborted) {
    try {
      if (await poll(root, settingsOf(root), shutdown.signal)) break;
      last = "";
    } catch (error) {
      const words = message(error);
      if (last !== words) console.error(words);
      last = words;
    }
    await wait(interval, shutdown.signal).catch(() => {});
  }
}
