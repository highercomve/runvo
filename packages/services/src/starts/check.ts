import {
  type ExecutionId,
  type FileId,
  isCommitSha,
  isValidGitRef,
  type PipelineId,
  parseRepoUrl,
  parseSourceCheckResult,
  policyRules,
  queueRules,
  type RunId,
  type StepName,
  trustRules,
} from "@runvo/core";
import type { Clock, Ports, Row, Tx } from "@runvo/ports";
import type { Services } from "../interfaces";
import { newerStart, queueKeyOf, queueLine, queueStops } from "../queue";
import { syncPins } from "../retention";
import { changed } from "../system";
import { checkTools } from "../tools";
import { recordScheduleStartResult } from "../triggers";
import { GITHUB_LIMIT, MINUTE, providerName, providerOfStart } from "../triggers/provider";
import { runStartChanged } from "../triggers/run";
import { eventLifetime, outsideHold, saveTextConfirmations } from "../triggers/text-review";
import { checkPinnedRepository, isTrustedRepo, trustedReposKey } from "./github-repository";
import { recordTriggerTrust } from "./request";

export { trustedReposKey } from "./github-repository";

const CHECK_TIMEOUT_SECONDS = 15 * 60;
const MAX_CHECK_ATTEMPTS = 3;
const CHECK_POLL_MS = 1000;
const OUTSIDE_UNKNOWN =
  "Runvo doesn't know this computer's outside address yet. Run ./start again or enter it.";
const DISK_LOW = "The disk is nearly full. No new steps start until there is room.";

const heldByPause = (row: Row<"start_requests">): Partial<Row<"start_requests">> =>
  row.runTrigger
    ? { runPaused: true }
    : { httpPaused: true, ...(row.githubEvent && { githubPaused: true }) };

type LaunchSpec = Parameters<Ports["backend"]["launch"]>[0];

function reopenTextReview(row: Row<"start_requests">): Partial<Row<"start_requests">> {
  return row.textConfirmed
    ? {
        inputs: {},
        textReview: true,
        textConfirmed: undefined,
        githubTapped: undefined,
        checkPublished: false,
        checkoutFile: undefined,
        outsideApproved: undefined,
        pullRef: undefined,
      }
    : {};
}

function sourceCheckProblem(output: string | undefined): string {
  const line = output
    ?.split(/\r?\n/)
    .filter(Boolean)
    .at(-1)
    ?.replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/https?:\/\/\S+/gi, "the repository address")
    .trim()
    .slice(0, 180);
  if (!line) return "The repository ref could not be checked.";
  if (/outside address/i.test(line)) return OUTSIDE_UNKNOWN;
  if (/remote ref|pathspec|unknown revision|couldn't find.*ref|not a valid ref/i.test(line))
    return "There is no such branch or tag in the repository.";
  if (
    /repository not found|authentication failed|not found|permission denied|password|username|token/i.test(
      line,
    )
  )
    return "The repository was not found or is private.";
  if (
    /could not resolve|network is unreachable|no route to host|failed to connect|couldn't connect|connection timed out/i.test(
      line,
    )
  )
    return "Runvo could not reach the repository. Check the internet connection.";
  return `The repository ref could not be checked: ${line}`;
}

function scheduleCheck(tx: Tx, clock: Clock, startId: string, delayMs = CHECK_POLL_MS): void {
  tx.jobs.add({
    key: `check_start:${startId}`,
    notBefore: clock.now() + delayMs,
    job: { do: "check_start", start: startId },
  });
}

function waitForLimit(tx: Tx, clock: Clock, startId: string, until: number): void {
  updateRequest(tx, clock, startId, { limitedUntil: until, reason: GITHUB_LIMIT });
  scheduleCheck(tx, clock, startId, Math.min(until - clock.now(), MINUTE));
}

function enqueueCleanup(tx: Tx, execution: ExecutionId, disposition: "saved" | "dropped"): void {
  tx.jobs.add({
    key: `cleanup_check:${execution}`,
    job: { do: "cleanup_check", execution, disposition },
  });
}

function enqueueDeleteFile(
  tx: Tx,
  file: FileId,
  execution?: ExecutionId,
  owner?: string,
  epoch?: number,
): void {
  tx.jobs.add({
    key: `delete_check_file:${file}`,
    job: {
      do: "delete_check_file",
      file,
      ...(execution && { execution }),
      ...(owner && { owner }),
      ...(epoch !== undefined && { epoch }),
    },
  });
}

function updateRequest(tx: Tx, clock: Clock, id: string, patch: Partial<Row<"start_requests">>) {
  const current = tx.table("start_requests").get(id);
  if (current?.state !== "checking" || current.checkStopping) return;
  const newReason = "reason" in patch && current.reason !== patch.reason;
  tx.table("start_requests").replace(current, {
    ...current,
    ...patch,
    ...(newReason && { reasonSince: clock.now() }),
  });
  if (newReason) changed(tx, clock.now(), "triggers");
}

function refuseStart(
  ports: Ports,
  id: string,
  problem: string,
  extra?: Partial<Row<"start_requests">>,
  cleanup?: { execution: ExecutionId; disposition: "saved" | "dropped" },
  deleteFile?: { file: FileId; execution?: ExecutionId; owner?: string; epoch?: number },
  hold = false,
  outsideCode = false,
): void {
  ports.store.change((tx) => {
    const current = tx.table("start_requests").get(id);
    if (current?.state !== "checking" || (current.checkStopping && !extra?.checkStopping)) return;
    const held =
      (hold || current.textCheck || current.textConfirmed) &&
      (current.httpTrigger || current.runTrigger) &&
      !current.checkStopping &&
      !extra?.checkStopping;
    tx.table("start_requests").replace(current, {
      ...current,
      ...extra,
      ...(held
        ? {
            ...reopenTextReview(current),
            state: "held",
            reason: problem,
            ...(outsideCode && outsideHold(tx, current, ports.clock.now(), problem)),
          }
        : { state: "refused", problem, textConfirmed: undefined, checkEndedAt: ports.clock.now() }),
    });
    changed(tx, ports.clock.now(), "triggers");
    if (held && !extra?.httpPaused && !extra?.runPaused)
      recordTriggerTrust(tx, ports.clock, current, false);
    runStartChanged(tx, ports.clock, current);
    recordScheduleStartResult(tx, ports.clock.now(), current, {
      outcome: "failed",
      reason: problem,
    });
    if (cleanup) enqueueCleanup(tx, cleanup.execution, cleanup.disposition);
    if (deleteFile)
      enqueueDeleteFile(
        tx,
        deleteFile.file,
        deleteFile.execution,
        deleteFile.owner,
        deleteFile.epoch,
      );
    if (tx.table("settings").get("stop_all")) {
      tx.events.add({ at: ports.clock.now(), about: {}, is: "changed", data: { what: "system" } });
    }
  });
}

/** Runs the saved `cleanup_check` job. Repeatable after any crash. */
export async function cleanupCheck(
  { backend }: Pick<Ports, "backend">,
  execution: ExecutionId,
  disposition: "saved" | "dropped",
): Promise<void> {
  await backend.cleanup(execution, disposition, "nothing");
}

/**
 * Runs the saved `delete_check_file` job.
 * Fences the owner epoch and waits until the execution is quiet so it can never overtake a `publish` in flight.
 */
export async function deleteCheckFile(
  { backend }: Pick<Ports, "backend">,
  job: { file: FileId; execution?: ExecutionId; owner?: string; epoch?: number },
): Promise<void> {
  if (job.owner && job.epoch !== undefined) {
    await backend.raise_epoch({ owner: job.owner, epoch: job.epoch + 1 });
  }
  if (job.execution) {
    await backend.stop(job.execution, "cancelled");
    const facts = await backend.inspect(job.execution);
    if (facts && facts.state !== "over" && facts.state !== "never_started") {
      throw new Error(`Check execution ${job.execution} is still running.`);
    }
    await backend.cleanup(job.execution, "dropped", "nothing");
  }
  await backend.delete_files([job.file]);
}

export function stopCheckingStart(
  tx: Tx,
  clock: Clock,
  row: Row<"start_requests">,
  problem: string,
  { stoppedBy, endNow }: { stoppedBy?: string; endNow?: boolean } = {},
): void {
  if (row.checkStopping) return;
  const stopping = row.state === "checking" && row.checkExecution !== undefined;
  tx.table("start_requests").replace(row, {
    ...row,
    problem,
    stoppedBy,
    checkStopping: true,
    ...(stopping && !endNow
      ? { reason: "Stopping.", reasonSince: clock.now() }
      : { state: "refused" as const, checkEndedAt: clock.now(), textConfirmed: undefined }),
  });
  if (row.state === "checking" && row.checkoutFile)
    enqueueDeleteFile(
      tx,
      row.checkoutFile,
      row.checkExecution,
      stopping ? checkOwner(row, "checkout") : undefined,
      stopping ? (row.checkTry ?? 1) : undefined,
    );
  if (stopping)
    tx.jobs.wake({ key: `check_start:${row.id}`, job: { do: "check_start", start: row.id } });
  if (endNow)
    recordScheduleStartResult(tx, clock.now(), row, { outcome: "failed", reason: problem });
  changed(tx, clock.now(), "triggers");
  runStartChanged(tx, clock, row);
}

export function stopCheckingStarts(
  tx: Tx,
  clock: Clock,
  { pipeline, stoppedBy }: { pipeline?: PipelineId; stoppedBy?: string },
): void {
  const rows = tx.table("start_requests").find({ pipeline });
  for (const row of rows)
    if (
      row.state === "checking" ||
      row.state === "pending" ||
      (row.state === "held" && (!pipeline || row.httpTrigger || row.runTrigger))
    )
      stopCheckingStart(tx, clock, row, pipeline ? "The pipeline was deleted." : "Stopped.", {
        stoppedBy,
      });
}

function checkOwner(
  req: Pick<Row<"start_requests">, "id" | "checkRound">,
  step: "source_check" | "checkout",
) {
  return req.checkRound ? `${req.id}/${step}/${req.checkRound}` : `${req.id}/${step}`;
}

export function buildSpec(
  req: Pick<Row<"start_requests">, "id" | "startKey" | "checkRound">,
  kind: "source_check" | "checkout",
  execution: ExecutionId,
  epoch: number,
  host: string,
  env: Record<string, string>,
): LaunchSpec {
  return {
    owner: checkOwner(req, kind),
    epoch,
    execution,
    startKey: `check:${req.startKey}`,
    generation: epoch,
    kind,
    image: "helper",
    env,
    secrets: [],
    tools: [],
    files: { from: kind === "checkout" ? "empty" : "none", siblings: {} },
    hosts: [host],
    limits: {
      seconds: CHECK_TIMEOUT_SECONDS,
      cpu: 1,
      memoryMb: 512,
      diskMb: 10_240,
      logMb: 10,
    },
  };
}

/**
 * One step of the crash-safe `check_start` state machine.
 * Never blocks waiting for the runner; every verdict, retry, and cleanup/delete is saved atomically in a transaction.
 */
export async function checkStart(ports: Ports, services: Services, startId: string): Promise<void> {
  const { store, clock, backend } = ports;
  const loaded = store.read((tx) => {
    const req = tx.table("start_requests").get(startId);
    // A single Stop ends the request before the runner confirms its fence.
    if (
      req?.state !== "checking" &&
      !(req?.state === "refused" && req.stoppedBy && req.checkStopping && req.checkExecution)
    )
      return undefined;
    const pipeline = tx.table("pipelines").get(req.pipeline);
    const saved = pipeline && tx.table("pipeline_versions").get(`${req.pipeline}/${req.version}`);
    const trusted = pipeline
      ? tx.table("settings").get(trustedReposKey(pipeline.project))?.value
      : undefined;
    return { req, pipeline, saved, trusted };
  });
  if (!loaded) return;
  const { req, pipeline, saved, trusted } = loaded;
  const stopping = Boolean(
    req.checkStopping || !pipeline || pipeline.removedAt !== undefined || !saved,
  );
  const trust = trustRules.of(req.origin);
  const outside = !!req.outside && (req.outsideApproved === true || !!req.textCheck);
  const hold =
    !outside && !stopping && !!(req.httpTrigger || req.runTrigger) && trust.trust !== "trusted";
  const stopReason = hold
    ? trust.because
    : req.stoppedBy && req.problem
      ? req.problem
      : !pipeline || pipeline.removedAt !== undefined
        ? "The pipeline was deleted."
        : (req.problem ?? "Stopped.");

  if (stopping || hold || !saved) {
    if (req.checkExecution) {
      if (req.checkStopping && req.checkStep)
        await backend.raise_epoch({
          owner: checkOwner(req, req.checkStep),
          epoch: (req.checkTry ?? 1) + 1,
        });
      await backend.stop(req.checkExecution, stopReason);
      const facts = await backend.inspect(req.checkExecution);
      if (facts && facts.state !== "over" && facts.state !== "never_started") {
        store.change((tx) => scheduleCheck(tx, clock, startId));
        return;
      }
    }
    const exec = req.checkExecution;
    const file = req.checkoutFile;
    const owner = req.checkStep === "checkout" ? checkOwner(req, "checkout") : undefined;
    const epoch = req.checkTry ?? 1;
    if (req.state === "refused") {
      store.change((tx) => {
        const current = tx.table("start_requests").get(startId);
        if (
          current?.state !== "refused" ||
          !current.checkStopping ||
          current.checkExecution !== exec
        )
          return;
        tx.table("start_requests").replace(current, {
          ...current,
          checkExecution: undefined,
          checkAdmitted: false,
        });
        if (exec) enqueueCleanup(tx, exec, "dropped");
        if (tx.table("settings").get("stop_all")) changed(tx, clock.now(), "system");
      });
      return;
    }
    return refuseStart(
      ports,
      startId,
      stopReason,
      { checkStopping: stopping, checkExecution: undefined, checkAdmitted: false },
      exec ? { execution: exec, disposition: "dropped" } : undefined,
      file ? { file, execution: exec, owner, epoch } : undefined,
      hold,
    );
  }

  if (
    (req.httpTrigger || req.runTrigger) &&
    req.untapped &&
    !req.checkExecution &&
    pipeline &&
    services.system.pausedAt(pipeline.project, clock.now())
  )
    return refuseStart(
      ports,
      startId,
      "Runvo was paused.",
      heldByPause(req),
      undefined,
      undefined,
      true,
    );

  const repoUrl = req.repo;
  const ref = req.ref;
  if (!repoUrl || !ref) return refuseStart(ports, startId, "The repository or ref is missing.");
  const parsed = parseRepoUrl(repoUrl);
  if (!parsed.ok)
    return refuseStart(
      ports,
      startId,
      parsed.problems[0]?.text ?? "The repository URL is invalid.",
    );
  if (!isValidGitRef(ref)) return refuseStart(ports, startId, "The repository ref is invalid.");

  if ((!outside || req.pull?.fork) && !isTrustedRepo(trusted, parsed.value.url, req)) {
    const verdict = trustRules.of({
      starter: req.origin.starter,
      code: { repositoryListed: false, sameRepository: true, onBranch: false },
      text: req.origin.text,
    });
    return refuseStart(
      ports,
      startId,
      verdict.because,
      undefined,
      undefined,
      undefined,
      true,
      !outside,
    );
  }

  if (req.checkPublished && req.commit && req.checkoutFile) {
    return finishRun(ports, services, startId, parsed.value.url, saved.compiled);
  }

  const step: "source_check" | "checkout" = req.commit ? "checkout" : "source_check";
  const attempt = req.checkStep === step && req.checkTry ? req.checkTry : 1;
  let execution = req.checkStep === step ? req.checkExecution : undefined;
  let checkoutFile = req.checkStep === "checkout" ? req.checkoutFile : undefined;
  let admitted = req.checkStep === step && Boolean(req.checkAdmitted);

  if (!execution || (step === "checkout" && !checkoutFile)) {
    execution = clock.newId() as ExecutionId;
    if (step === "checkout") checkoutFile = clock.newId() as FileId;
    admitted = false;
    store.change((tx) => {
      const current = tx.table("start_requests").get(startId);
      if (current?.state !== "checking") return;
      tx.table("start_requests").replace(current, {
        ...current,
        checkStep: step,
        checkTry: attempt,
        checkExecution: execution,
        checkAdmitted: false,
        ...(step === "checkout" && { checkoutFile }),
      });
    });
  }

  const stillChecking = () =>
    store.read((tx) => {
      const current = tx.table("start_requests").get(startId);
      return (
        current?.state === "checking" &&
        !current.checkStopping &&
        current.checkExecution === execution
      );
    });

  const env: Record<string, string> =
    step === "source_check"
      ? { RUNVO_GIT_URL: parsed.value.url, RUNVO_GIT_REF: ref }
      : { RUNVO_GIT_URL: parsed.value.url, RUNVO_GIT_COMMIT: req.commit ?? "" };
  if (step === "checkout" && req.outsideApproved) {
    if (req.pullRef) env.RUNVO_GIT_PULL_REF = req.pullRef;
    else if (!isCommitSha(ref)) env.RUNVO_GIT_REF = ref;
  }
  const spec = buildSpec(req, step, execution, attempt, parsed.value.host, env);
  if (req.connection) {
    const selected = store.read((tx) =>
      services.connections.forCheckout(
        tx,
        req.connection ?? "",
        new URL(parsed.value.url).origin,
        req.connectionVersion,
      ),
    );
    if (!selected.ok || selected.value.id !== req.connectionId) {
      // An earlier request may have arrived although its answer was lost.
      await backend.stop(execution, "cancelled");
      return refuseStart(
        ports,
        startId,
        "The repository connection is unavailable. Enter its token again.",
        { checkExecution: undefined, checkAdmitted: false },
        { execution, disposition: "dropped" },
      );
    }
    spec.secrets = [
      {
        id: selected.value.id,
        version: selected.value.version,
        as: "RUNVO_GIT_TOKEN",
        value: selected.value.value,
      },
    ];
  }

  if (!admitted) {
    // Looked at every minute, so that a stop doesn't wait for the end of the limit.
    const wait = (until: number) => store.change((tx) => waitForLimit(tx, clock, startId, until));
    if (req.limitedUntil && req.limitedUntil > clock.now()) return wait(req.limitedUntil);
    const repositoryProblem = await checkPinnedRepository(
      services,
      ports,
      trusted,
      repoUrl,
      req,
      spec.secrets[0]?.value,
    );
    if (repositoryProblem && "until" in repositoryProblem && repositoryProblem.until)
      return wait(repositoryProblem.until);
    if (repositoryProblem) {
      await backend.stop(execution, "cancelled");
      return refuseStart(
        ports,
        startId,
        `${providerName(repositoryProblem.provider)} did not verify the trusted repository.`,
        {
          checkExecution: undefined,
          checkAdmitted: false,
          ...(req.githubEvent && repositoryProblem.unavailable && { githubPaused: true }),
        },
        { execution, disposition: "dropped" },
        undefined,
        true,
      );
    }
    if (!stillChecking()) return;
    let launched: Awaited<ReturnType<typeof backend.launch>>;
    try {
      launched = await backend.launch(spec);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("outside address yet")) {
        if (req.connection)
          throw new Error("The private repository check could not reach the runner.");
        throw error;
      }
      store.change((tx) => {
        updateRequest(tx, clock, startId, { reason: OUTSIDE_UNKNOWN });
        scheduleCheck(tx, clock, startId);
      });
      return;
    }
    if (!stillChecking()) return;
    if (!launched.admitted) {
      if (launched.again) {
        store.change((tx) => {
          updateRequest(tx, clock, startId, {
            reason:
              launched.why === "update"
                ? "Runvo is being updated."
                : launched.why === "disk_full"
                  ? DISK_LOW
                  : `The ${step === "source_check" ? "source check" : "checkout"} is waiting for the runner.`,
          });
          scheduleCheck(tx, clock, startId);
        });
        return;
      }
      return refuseStart(
        ports,
        startId,
        `The ${step === "source_check" ? "source check" : "checkout"} could not start: ${launched.why}.`,
      );
    }
    // Item 7: if the runner returned a different execution id (restored older DB) or already cleaned it, lock the app.
    if (launched.facts && launched.facts.execution !== execution) {
      const why = "The runner knows another execution for this start check.";
      await services.system.lock(why);
      return refuseStart(ports, startId, why, { checkExecution: undefined, checkAdmitted: false });
    }
    if (launched.facts?.cleaned) {
      const why = "The runner has cleaned up a start check that the database still wants.";
      await services.system.lock(why);
      return refuseStart(ports, startId, why, { checkExecution: undefined, checkAdmitted: false });
    }
    store.change((tx) => {
      updateRequest(tx, clock, startId, {
        checkAdmitted: true,
        reason: undefined,
        limitedUntil: undefined,
      });
      scheduleCheck(
        tx,
        clock,
        startId,
        launched.facts &&
          (launched.facts.state === "over" || launched.facts.state === "never_started")
          ? 0
          : CHECK_POLL_MS,
      );
    });
    return;
  }

  const facts = await backend.inspect(execution);
  if (!stillChecking()) return;
  if (!facts || facts.state === "possibly_started" || facts.state === "running") {
    store.change((tx) => scheduleCheck(tx, clock, startId));
    return;
  }

  if (facts.cleaned) {
    const why = "The runner has cleaned up a start check that the database still wants.";
    await services.system.lock(why);
    return refuseStart(ports, startId, why, { checkExecution: undefined, checkAdmitted: false });
  }

  if (facts.state === "never_started" && facts.why === "Runvo is being updated.") {
    store.change((tx) => {
      const current = tx.table("start_requests").get(startId);
      if (
        current?.state !== "checking" ||
        current.checkStopping ||
        current.checkExecution !== execution
      )
        return;
      enqueueCleanup(tx, execution, "dropped");
      updateRequest(tx, clock, startId, {
        checkExecution: clock.newId() as ExecutionId,
        checkAdmitted: false,
        reason: facts.why,
      });
      scheduleCheck(tx, clock, startId);
    });
    return;
  }

  if (step === "source_check") {
    if (facts.state !== "over" || !facts.ending?.known || !facts.ending.success) {
      // Item 6: source checks retry up to 2 more times (3 total) with a fresh execution id after saving cleanup of the old one.
      if (attempt < MAX_CHECK_ATTEMPTS) {
        const oldExec = execution;
        store.change((tx) => {
          const current = tx.table("start_requests").get(startId);
          if (current?.state !== "checking" || current.checkStopping) return;
          enqueueCleanup(tx, oldExec, "dropped");
          tx.table("start_requests").replace(current, {
            ...current,
            checkStep: "source_check",
            checkTry: attempt + 1,
            checkExecution: clock.newId() as ExecutionId,
            checkAdmitted: false,
          });
          scheduleCheck(tx, clock, startId, 0);
        });
        return;
      }
      const lines: string[] = [];
      if (facts.state === "over")
        for await (const line of backend.read_log(execution, 0))
          if (line.stream === "err") lines.push(line.text);
      const raw =
        lines.at(-1) ??
        (facts.state === "over" && facts.ending?.known && !facts.ending.success
          ? facts.ending.reason
          : undefined) ??
        facts.why;
      return refuseStart(
        ports,
        startId,
        req.connection
          ? "The private repository could not be checked. Check its address and connection."
          : sourceCheckProblem(raw),
        { checkExecution: undefined, checkAdmitted: false },
        { execution, disposition: "dropped" },
      );
    }

    // Item 3: read log BEFORE any cleanup, then save verdict AND cleanup_check job in ONE transaction.
    const lines: string[] = [];
    for await (const line of backend.read_log(execution, 0)) {
      if (line.stream === "out") lines.push(line.text);
    }
    const checked = parseSourceCheckResult(lines);
    if (checked && isCommitSha(ref) && checked.commit !== ref) {
      return refuseStart(
        ports,
        startId,
        "The resolved commit does not match the requested commit.",
        { checkExecution: undefined, checkAdmitted: false },
        { execution, disposition: "saved" },
      );
    }
    const verdict = trustRules.of({
      starter: req.origin.starter,
      code: { repositoryListed: true, sameRepository: true, onBranch: Boolean(checked?.onBranch) },
      text: req.origin.text,
    });
    if (!checked || (!outside && verdict.trust !== "trusted")) {
      return refuseStart(
        ports,
        startId,
        verdict.because,
        {
          ...(checked && { commit: checked.commit }),
          checkExecution: undefined,
          checkAdmitted: false,
        },
        { execution, disposition: "saved" },
        undefined,
        true,
        !!checked && !outside,
      );
    }
    const approvedRef = req.textConfirmed?.ref;
    if (approvedRef && checked.commit !== approvedRef.commit) {
      return refuseStart(
        ports,
        startId,
        "The workspace ref moved during the code check. Read the event again.",
        {
          textCheck: { key: approvedRef.key, commit: checked.commit },
          checkExecution: undefined,
          checkAdmitted: false,
        },
        { execution, disposition: "saved" },
      );
    }
    const oldExec = execution;
    store.change((tx) => {
      const current = tx.table("start_requests").get(startId);
      if (current?.state !== "checking" || current.checkStopping) return;
      enqueueCleanup(tx, oldExec, "saved");
      if (current.textCheck) {
        tx.table("start_requests").replace(current, {
          ...current,
          state: "held",
          reason: undefined,
          textCheck: { ...current.textCheck, commit: checked.commit },
          checkExecution: undefined,
          checkAdmitted: false,
        });
        changed(tx, clock.now(), "triggers");
        return;
      }
      tx.table("start_requests").replace(current, {
        ...current,
        commit: checked.commit,
        ...(current.httpTrigger &&
          !current.outsideApproved && {
            origin: {
              ...current.origin,
              code: { repositoryListed: true, sameRepository: true, onBranch: true },
            },
          }),
        checkStep: "checkout",
        checkTry: 1,
        checkExecution: clock.newId() as ExecutionId,
        checkoutFile: clock.newId() as FileId,
        checkAdmitted: false,
        checkPublished: false,
      });
      scheduleCheck(tx, clock, startId, 0);
    });
    return;
  }

  // step === "checkout"
  if (facts.state === "over" && facts.ending?.known && facts.ending.success) {
    if (!checkoutFile) throw new Error("checkoutFile must be reserved before publish");
    const published = await backend.publish(execution, checkoutFile, {
      owner: spec.owner,
      epoch: spec.epoch,
    });
    if (!published.ok) {
      return refuseStart(
        ports,
        startId,
        req.connection
          ? "The private repository could not be saved."
          : (published.problems[0]?.text ?? "The checked-out files could not be saved."),
        { checkExecution: undefined, checkAdmitted: false },
        { execution, disposition: "dropped" },
        { file: checkoutFile, execution, owner: spec.owner, epoch: spec.epoch },
      );
    }
    // Item 5: save checkPublished + cleanup_check job in ONE transaction so cleanup outlives the start request.
    const oldExec = execution;
    store.change((tx) => {
      const current = tx.table("start_requests").get(startId);
      if (current?.state !== "checking" || current.checkStopping) return;
      enqueueCleanup(tx, oldExec, "saved");
      tx.table("start_requests").replace(current, { ...current, checkPublished: true });
    });
    return finishRun(ports, services, startId, parsed.value.url, saved.compiled);
  }

  if (attempt < MAX_CHECK_ATTEMPTS) {
    const oldExec = execution;
    const oldFile = checkoutFile;
    store.change((tx) => {
      const current = tx.table("start_requests").get(startId);
      if (current?.state !== "checking" || current.checkStopping) return;
      enqueueCleanup(tx, oldExec, "dropped");
      if (oldFile) enqueueDeleteFile(tx, oldFile);
      tx.table("start_requests").replace(current, {
        ...current,
        checkStep: "checkout",
        checkTry: attempt + 1,
        checkExecution: clock.newId() as ExecutionId,
        checkoutFile: clock.newId() as FileId,
        checkAdmitted: false,
      });
      scheduleCheck(tx, clock, startId, 0);
    });
    return;
  }
  const reason = req.connection
    ? "The private repository could not be checked out. Check its address and connection."
    : facts.state === "over" && facts.ending?.known && !facts.ending.success && facts.ending.reason
      ? `The checkout failed: ${facts.ending.reason}.`
      : "The repository could not be checked out.";
  return refuseStart(
    ports,
    startId,
    reason,
    { checkExecution: undefined, checkAdmitted: false },
    { execution, disposition: "dropped" },
    checkoutFile ? { file: checkoutFile } : undefined,
  );
}

async function finishRun(
  ports: Ports,
  services: Services,
  startId: string,
  repoUrl: string,
  compiled: Row<"pipeline_versions">["compiled"],
): Promise<void> {
  const checked = ports.store.read((tx) => tx.table("start_requests").get(startId));
  if (checked?.state !== "checking" || checked.checkStopping || !checked.checkPublished) return;
  if (checked.limitedUntil && checked.limitedUntil > ports.clock.now()) {
    const until = checked.limitedUntil;
    ports.store.change((tx) => waitForLimit(tx, ports.clock, startId, until));
    return;
  }
  const text = checked.textConfirmed
    ? await services.triggers.recheckTextStart(startId)
    : undefined;
  ports.store.change((tx) => {
    const current = tx.table("start_requests").get(startId);
    if (
      current?.state !== "checking" ||
      current.run ||
      current.checkoutFile !== checked.checkoutFile ||
      current.checkRound !== checked.checkRound
    )
      return;
    const deleteCheckout = () => {
      if (current.checkoutFile)
        enqueueDeleteFile(
          tx,
          current.checkoutFile,
          current.checkExecution,
          checkOwner(current, "checkout"),
          current.checkTry ?? 1,
        );
    };

    const refuseIt = (
      problem: string,
      outcome: "skipped" | "failed" = "skipped",
      state: "refused" | "skipped" = "refused",
    ) => {
      deleteCheckout();
      tx.table("start_requests").replace(current, {
        ...current,
        state,
        problem,
        checkEndedAt: ports.clock.now(),
        textReview: undefined,
        textConfirmed: undefined,
        checkExecution: undefined,
        checkAdmitted: false,
      });
      recordScheduleStartResult(tx, ports.clock.now(), current, { outcome, reason: problem });
    };
    if (current.checkStopping) return;
    if (text?.ok && text.value.limitedUntil !== undefined) {
      waitForLimit(tx, ports.clock, startId, text.value.limitedUntil);
      return;
    }
    changed(tx, ports.clock.now(), "triggers");
    runStartChanged(tx, ports.clock, current);
    if (current.outside && current.at + eventLifetime <= ports.clock.now())
      return refuseIt("This event expired.");
    if (
      current.outsideAgain &&
      tx.table("runs").get(current.outsideAgain.run)?.facts.basis !== current.outsideAgain.basis
    )
      return refuseIt("The run changed. Request a restart again.");
    const pipeline = tx.table("pipelines").get(current.pipeline);
    if (!pipeline || pipeline.removedAt !== undefined) return refuseIt("The pipeline was deleted.");
    if (!pipeline.on) return refuseIt("The pipeline was switched off.");
    const trigger = current.httpTrigger ? tx.table("triggers").get(current.httpTrigger) : undefined;
    if (current.httpTrigger && (!trigger?.on || trigger.removedAt !== undefined))
      return refuseIt(
        current.githubEvent
          ? `The ${providerName(providerOfStart(current.id))} trigger was switched off.`
          : "The web call was switched off.",
      );
    const triggerChanged =
      current.githubEvent && trigger?.githubRevision !== current.githubRevision;
    const triggerProblem = `The ${providerName(providerOfStart(current.id))} trigger changed or is unavailable.`;
    if (current.githubEvent && (services.system.locked() || services.system.standby()))
      return refuseIt(triggerProblem);
    if (text && !text.ok && text.problems[0]?.code === "not_allowed")
      return refuseIt(text.problems[0].text, "skipped", "skipped");
    if (
      current.textConfirmed &&
      ((!current.outsideAgain && current.version !== pipeline.version) ||
        (text && !text.ok) ||
        (current.outside && triggerChanged))
    ) {
      deleteCheckout();
      tx.table("start_requests").replace(current, {
        ...current,
        state: "held",
        ...reopenTextReview(current),
        reason:
          text && !text.ok
            ? text.problems[0]?.text
            : triggerChanged
              ? "The trigger changed during the code check. Read it again."
              : "The pipeline changed during the code check.",
        checkExecution: undefined,
        checkAdmitted: false,
      });
      return;
    }
    if (triggerChanged) return refuseIt(triggerProblem);
    if (current.runTrigger && !tx.table("triggers").get(current.runTrigger)?.on)
      return refuseIt("The run trigger was switched off.");
    const trust = trustRules.of(current.origin);
    const outside =
      current.outsideApproved === true && !!current.outside && !!current.textConfirmed;
    const trustProblem =
      (!outside || current.pull?.fork) &&
      !isTrustedRepo(
        tx.table("settings").get(trustedReposKey(pipeline.project))?.value,
        repoUrl,
        current,
      )
        ? "The repository isn't on the project's trusted list."
        : !outside && (current.httpTrigger || current.runTrigger) && trust.trust !== "trusted"
          ? trust.because
          : undefined;
    if (trustProblem) {
      deleteCheckout();
      tx.table("start_requests").replace(current, {
        ...current,
        state: "held",
        reason: trustProblem,
        checkExecution: undefined,
        checkAdmitted: false,
        ...reopenTextReview(current),
        ...outsideHold(tx, current, ports.clock.now(), trustProblem),
      });
      recordTriggerTrust(tx, ports.clock, current, false);
      return;
    }
    if (current.untapped && services.system.pausedAt(pipeline.project, ports.clock.now())) {
      if (!current.httpTrigger && !current.runTrigger) return refuseIt("Runvo was paused.");
      if (current.checkoutFile) enqueueDeleteFile(tx, current.checkoutFile);
      tx.table("start_requests").replace(current, {
        ...current,
        state: "held",
        reason: "Runvo was paused.",
        ...heldByPause(current),
        checkExecution: undefined,
        checkAdmitted: false,
      });
      return;
    }
    if (current.scheduleId !== undefined) {
      const schedule = tx.table("triggers").get(current.scheduleId);
      if (!schedule || schedule.removedAt !== undefined)
        return refuseIt("The schedule was deleted.");
      if (!schedule.on) return refuseIt("The schedule was switched off.");
    }
    const saved = tx.table("pipeline_versions").get(`${current.pipeline}/${current.version}`);
    if (!saved) return refuseIt("The pipeline version is unavailable.");
    const tools = outside
      ? policyRules.check(saved.compiled, {
          project: pipeline.project,
          trust: "untrusted",
          images: Object.keys(saved.images),
        })
      : checkTools(tx, compiled, pipeline.project);
    if (!tools.ok) return refuseIt(tools.problems[0]?.text ?? "A tool is unavailable.");
    recordTriggerTrust(tx, ports.clock, current, !outside);
    const queueKey = queueKeyOf(current.pipeline, compiled, current.inputs);
    if (!queueKey.ok)
      return refuseIt(queueKey.problems[0]?.text ?? "Invalid concurrency key.", "failed");
    if (
      !current.untapped &&
      "user" in current.by &&
      queueKey.value !== undefined &&
      compiled.pipeline.concurrency?.on_conflict === "cancel_previous"
    ) {
      if (newerStart(tx, queueKey.value, current.startKey))
        return refuseIt("A newer start replaced this request.");
    }
    if (
      current.chatStops &&
      JSON.stringify(current.chatStops) !== JSON.stringify(queueStops(tx, queueKey.value))
    )
      return refuseIt(
        "The runs this start would stop changed during checkout. Ask the agent for a new card.",
      );
    if (queueKey.value !== undefined && compiled.pipeline.concurrency?.on_conflict === "skip") {
      const { holder, waiting } = queueLine(tx, queueKey.value);
      const decision = queueRules.arrive(
        "skip",
        holder?.id,
        waiting.map((run) => run.id),
        current.startKey as RunId,
      );
      if (decision.skip)
        return refuseIt(
          "Skipped because another run with the same key is already running or waiting.",
        );
    }
    const run = services.runs.create(
      tx,
      {
        pipeline: current.pipeline,
        inputs: current.inputs,
        by: current.by,
        startKey: current.startKey,
        origin: current.origin,
        tapped: !current.untapped,
      },
      compiled,
      outside ? "untrusted" : "trusted",
    );
    if (current.textConfirmed) saveTextConfirmations(tx, current.textConfirmed.texts);
    const runRow = tx.table("runs").get(run);
    if (runRow) {
      const updated = {
        ...runRow,
        repo: repoUrl,
        commit: current.commit,
        checkoutFile: current.checkoutFile,
      };
      tx.table("runs").replace(runRow, updated);
      if (current.checkoutFile && !tx.table("generations").get(current.checkoutFile)) {
        tx.table("generations").add({
          id: current.checkoutFile,
          run,
          step: "checkout" as StepName,
          execution: (current.checkExecution ?? current.id) as ExecutionId,
          state: "published",
          at: ports.clock.now(),
        });
      }
      syncPins(tx, updated);
    }
    tx.table("start_requests").replace(current, {
      ...current,
      state: "started",
      checkEndedAt: ports.clock.now(),
      run,
      reason: undefined,
      limitedUntil: undefined,
      textReview: undefined,
      textConfirmed: undefined,
      ...(current.githubEvent && { githubAdmittedAt: ports.clock.now() }),
      checkExecution: undefined,
      checkAdmitted: false,
    });
    runStartChanged(tx, ports.clock, current, run);
    recordScheduleStartResult(tx, ports.clock.now(), current, {
      outcome: "started",
      reason: "Started.",
      run,
    });
  });
}
