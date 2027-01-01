// What the runner reports about a step, one function for each kind of event; the reports of an agent are in agents.ts.
// Reports can come late or twice, so each one counts only while the attempt is in the state it
// belongs to.
import type { Attempt, Given, RunEvent, RunFacts, RunJob } from "../types";
import { agentRefused, agentReported } from "./agents";
import { closeApproval } from "./approval";
import { finish, tryLimit } from "./ending";
import { fileId, keep, needsFiles, release, releaseDeferred, releaseSource } from "./files";
import { active, entryOf, fresh, restartRoots, willBeReplaced } from "./steps";

export function observe(
  facts: RunFacts,
  event: Exclude<
    RunEvent,
    {
      is:
        | "tap"
        | "time"
        | "model_picked"
        | "expire_restart"
        | "release_copy"
        | "quota_choices"
        | "quota_answer";
    }
  >,
  given: Given,
  jobs: RunJob[],
) {
  const attempt = facts.attempts.find((entry) => entry.id === event.attempt);
  if (!attempt) return;
  if (event.is === "agent") return agentReported(facts, attempt, event, given, jobs);
  if (attempt.agent && attempt.state !== "collecting") {
    // The same agent attempt can have more than one execution. Only the launch refusal already
    // carries a version.
    if (event.is === "refused") return agentRefused(facts, attempt, event, given, jobs);
    if (
      event.is === "ended" ||
      event.is === "never_started" ||
      event.is === "quiet" ||
      event.is === "started"
    )
      return;
  }
  if (event.is === "approval_decided" || event.is === "approval_expired")
    return closeApproval(facts, attempt, event, given, jobs);
  if (
    event.is === "refused" &&
    event.launchVersion !== undefined &&
    event.launchVersion !== attempt.launchVersion
  )
    return;
  if (event.is === "resume_expired") resumeExpired(facts, attempt, given.now, jobs);
  if (event.is === "epoch_confirmed") confirmEpoch(attempt);
  if (event.is === "stop_confirmed") confirmStop(attempt);
  if (attempt.state === "replaced") return cleanUpReplaced(attempt, event, jobs);
  if (event.is === "started") scriptStarted(attempt);
  if (event.is === "quiet") scriptQuiet(attempt);
  if (event.is === "never_started" && (attempt.state === "starting" || attempt.state === "running"))
    neverStarted(facts, attempt, event, given, jobs);
  if (event.is === "refused" && attempt.state === "starting")
    launchRefused(facts, attempt, event, given, jobs);
  if (event.is === "ended" && (attempt.state === "starting" || attempt.state === "running"))
    scriptEnded(facts, attempt, event, given, jobs);
  // Manual fixes can publish the retained workspace of a step that has already ended.
  if (attempt.state === "failed" && attempt.publication)
    return repairFilesReported(facts, attempt, event, jobs);
  if (attempt.state !== "collecting") return;
  if (event.is === "publishing" && !attempt.publication)
    startPublishing(facts, attempt, given, jobs);
  if (event.is === "publish_failed" && attempt.publication === "publishing")
    publishFailed(attempt, event, jobs);
  if (event.is === "not_saved" && attempt.publication !== "publishing") {
    if (event.reason === "The disk is full." && !attempt.failedAfterPublish)
      attempt.couldntCheck = true;
    finish(facts, attempt, "failed", event.reason, given, jobs);
  }
  if (
    event.is === "saved" &&
    attempt.publication === "publishing" &&
    event.files === attempt.publicationFile
  )
    filesSaved(facts, attempt, event, given, jobs);
}

function resumeExpired(facts: RunFacts, attempt: Attempt, now: number, jobs: RunJob[]) {
  const expired = attempt.resumeUntil !== undefined && attempt.resumeUntil <= now;
  if (!expired || (facts.restart?.resume && restartRoots(facts.restart).includes(attempt.step)))
    return;
  delete attempt.resumeUntil;
  if (!needsFiles(facts, attempt)) {
    release(attempt, jobs);
    releaseSource(facts, attempt, jobs);
  } else {
    attempt.releaseWhenUnused = true;
  }
}

function confirmEpoch(attempt: Attempt) {
  if (attempt.epochConfirmed === false) attempt.epochConfirmed = true;
}

function confirmStop(attempt: Attempt) {
  if (!attempt.quiet) attempt.stopConfirmed = true;
}

function cleanUpReplaced(attempt: Attempt, event: RunEvent, jobs: RunJob[]) {
  if (
    !attempt.quiet &&
    (event.is === "quiet" ||
      event.is === "ended" ||
      event.is === "never_started" ||
      event.is === "refused")
  ) {
    attempt.quiet = true;
    jobs.push({ do: "cleanup", attempt: attempt.id });
  }
}

function scriptStarted(attempt: Attempt) {
  if (attempt.state === "starting") attempt.state = "running";
}

function scriptQuiet(attempt: Attempt) {
  if (active(attempt)) attempt.quiet = true;
}

function neverStarted(
  facts: RunFacts,
  attempt: Attempt,
  event: Extract<RunEvent, { is: "never_started" }>,
  given: Given,
  jobs: RunJob[],
) {
  attempt.mayHaveRun = false;
  attempt.quiet = true;
  jobs.push({ do: "cleanup", attempt: attempt.id });
  if (facts.wantStop || attempt.held || attempt.stopRequested) {
    attempt.state = "stopped";
    attempt.keptFiles = event.keepFiles;
    if (event.keepFiles || attempt.resumeFrom) keep(attempt, given.now, jobs);
  } else {
    const next = fresh(attempt.step, given, attempt.epoch, attempt.tries);
    next.resumeFrom = attempt.resumeFrom;
    next.when = attempt.when;
    next.checkRetries = attempt.checkRetries;
    if (attempt.refreshReuse) next.refreshReuse = true;
    next.neverStarted = Math.min((attempt.neverStarted ?? 0) + 1, 6);
    next.nextTryAt = given.now + next.neverStarted * 10_000;
    facts.attempts[facts.attempts.indexOf(attempt)] = next;
    jobs.push({ do: "look_again", at: next.nextTryAt });
  }
}

function launchRefused(
  facts: RunFacts,
  attempt: Attempt,
  event: Extract<RunEvent, { is: "refused" }>,
  given: Given,
  jobs: RunJob[],
) {
  attempt.quiet = true;
  attempt.mayHaveRun = false;
  if (event.couldntCheck && !facts.wantStop && !attempt.held && !attempt.stopRequested) {
    attempt.couldntCheck = true;
    finish(facts, attempt, "failed", event.reason, given, jobs, false, event.again);
  } else if (event.again && !facts.wantStop && !attempt.held && !attempt.stopRequested) {
    attempt.state = "pending";
    attempt.nextTryAt = given.now + 60_000;
    jobs.push({ do: "look_again", at: attempt.nextTryAt });
  } else
    finish(
      facts,
      attempt,
      facts.wantStop || attempt.held || attempt.stopRequested ? "stopped" : "failed",
      event.reason,
      given,
      jobs,
    );
}

function scriptEnded(
  facts: RunFacts,
  attempt: Attempt,
  event: Extract<RunEvent, { is: "ended" }>,
  given: Given,
  jobs: RunJob[],
) {
  const { ending } = event;
  const stopping = facts.wantStop || attempt.held || attempt.stopRequested || attempt.stopConfirmed;
  attempt.quiet = true;
  if (event.powerCut || event.filesUnsafe || (!ending.known && !stopping))
    finish(facts, attempt, "lost", "The step's result is unclear.", given, jobs, event.filesUnsafe);
  else if (!ending.known || (stopping && !ending.endedBeforeSignal))
    finish(facts, attempt, "stopped", "Stopped.", given, jobs, event.filesUnsafe);
  else if (
    !ending.success &&
    (event.couldntCheck ||
      ending.reason === "exit code 75" ||
      ending.reason === "disk" ||
      ending.reason === "It ran out of memory.")
  ) {
    attempt.couldntCheck = true;
    const reason =
      ending.reason === "exit code 75"
        ? (event.words ?? "The script reported that the check could not run.")
        : ending.reason === "disk"
          ? "The disk is full."
          : (ending.reason ?? "The step could not start.");
    finish(facts, attempt, "failed", reason, given, jobs);
  } else if (!ending.success) {
    if (event.words) attempt.words = event.words;
    if (event.failureLog) attempt.failureLog = event.failureLog;
    const entry = entryOf(facts, attempt.step);
    const step = entry?.step;
    const limit = tryLimit(step?.type === "script" ? step : undefined);
    if (
      entry?.group &&
      step &&
      step.type !== "approval" &&
      step.continue_on_error &&
      step.workspace === undefined &&
      !event.filesUnsafe &&
      attempt.tries >= limit &&
      !stopping &&
      !willBeReplaced(facts, attempt)
    ) {
      attempt.failedAfterPublish = ending.reason ?? "The script failed.";
      attempt.state = "collecting";
      jobs.push({ do: "collect", attempt: attempt.id });
    } else
      finish(
        facts,
        attempt,
        "failed",
        ending.reason ?? "The script failed.",
        given,
        jobs,
        event.filesUnsafe,
      );
  } else {
    attempt.state = "collecting";
    jobs.push({ do: "collect", attempt: attempt.id });
  }
}

function repairFilesReported(facts: RunFacts, attempt: Attempt, event: RunEvent, jobs: RunJob[]) {
  if (event.is === "publish_failed" && attempt.publication === "publishing") {
    attempt.publication = "taking_back";
    jobs.push({ do: "take_back", attempt: attempt.id });
  }
  if (
    (event.is === "saved" &&
      attempt.publication === "publishing" &&
      event.files === attempt.publicationFile) ||
    (event.is === "not_saved" && attempt.publication === "taking_back")
  ) {
    if (event.is === "saved") attempt.files = event.files;
    delete attempt.publication;
    delete attempt.publicationFile;
    releaseDeferred(facts, jobs);
  }
}

function startPublishing(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  attempt.publication = "publishing";
  const step = entryOf(facts, attempt.step)?.step;
  if (step && step.type !== "approval" && step.workspace === undefined)
    attempt.publicationFile = fileId.parse(given.newId());
  jobs.push({ do: "publish", attempt: attempt.id });
}

function publishFailed(
  attempt: Attempt,
  event: Extract<RunEvent, { is: "publish_failed" }>,
  jobs: RunJob[],
) {
  attempt.publication = "taking_back";
  attempt.reason = event.reason;
  jobs.push({ do: "take_back", attempt: attempt.id });
}

function filesSaved(
  facts: RunFacts,
  attempt: Attempt,
  event: Extract<RunEvent, { is: "saved" }>,
  given: Given,
  jobs: RunJob[],
) {
  if (attempt.failedAfterPublish !== undefined) {
    attempt.files = event.files;
    finish(facts, attempt, "failed", attempt.failedAfterPublish, given, jobs);
    return;
  }
  attempt.state = "succeeded";
  attempt.output = event.output;
  if (event.changedPaths) attempt.changedPaths = event.changedPaths;
  if (event.note) attempt.reason = event.note;
  attempt.files = event.files;
  delete attempt.publication;
  delete attempt.publicationFile;
  jobs.push({ do: "cleanup", attempt: attempt.id });
  releaseSource(facts, attempt, jobs);
  releaseDeferred(facts, jobs);
}
