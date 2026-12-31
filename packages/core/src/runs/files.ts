// How long the files of an attempt are kept, and when they are released.
// They stay while another attempt or a Resume needs them, unless they are unsafe or a finished run
// must free space.
import { type Attempt, id, type RunFacts, type RunJob } from "../types";
import { isTerminal, state } from "./state";
import { active, affected, current, entryOf, failed, restartingRoots, restartRoots } from "./steps";

export const fileId = id<"file">();
const retention = 14 * 24 * 60 * 60 * 1000;

const hasReader = (facts: RunFacts, attempt: Attempt) => {
  const entry = entryOf(facts, attempt.step);
  if (
    attempt.state === "succeeded" ||
    (attempt.toleratedBy !== undefined && entry?.group !== undefined)
  ) {
    const dependents = new Set(
      affected(facts, current(facts), attempt.step)
        .filter((item) => item.step !== attempt.step)
        .map((item) => item.step),
    );
    return facts.attempts.some(
      (other) =>
        dependents.has(other.step) &&
        other.epoch >= attempt.epoch &&
        (other.state === "pending" ||
          active(other) ||
          !other.quiet ||
          other.resumeFrom === attempt.id),
    );
  }
  return facts.attempts.some(
    (other) =>
      other.resumeFrom === attempt.id &&
      (other.state === "pending" || active(other) || !other.quiet),
  );
};

export const needsFiles = (facts: RunFacts, attempt: Attempt) =>
  attempt.publication !== undefined ||
  attempt.resumeUntil !== undefined ||
  (facts.restart?.resume === true && restartRoots(facts.restart).includes(attempt.step)) ||
  hasReader(facts, attempt);

export function release(attempt: Attempt, jobs: RunJob[]) {
  if (attempt.filesReleased) return;
  attempt.filesReleased = true;
  delete attempt.resumeUntil;
  delete attempt.releaseWhenUnused;
  if (attempt.mayHaveRun || attempt.keptFiles)
    jobs.push({ do: "release_files", attempt: attempt.id });
}

export function releaseSource(facts: RunFacts, attempt: Attempt, jobs: RunJob[]) {
  const source = facts.attempts.find((entry) => entry.id === attempt.resumeFrom);
  delete attempt.resumeFrom;
  if (source && needsFiles(facts, source)) {
    source.releaseWhenUnused = true;
    return;
  }
  if (source) release(source, jobs);
}

export function releaseDeferred(facts: RunFacts, jobs: RunJob[]) {
  for (const attempt of facts.attempts) {
    if (attempt.releaseWhenUnused && !attempt.filesReleased && !needsFiles(facts, attempt)) {
      release(attempt, jobs);
      releaseSource(facts, attempt, jobs);
    }
  }
}

export function keep(attempt: Attempt, now: number, jobs: RunJob[]) {
  attempt.resumeUntil = now + retention;
  jobs.push({ do: "expire_resume", attempt: attempt.id, at: attempt.resumeUntil });
}

export function canExpireRestartEarly(facts: RunFacts): boolean {
  return (
    !facts.restartsExpired &&
    isTerminal(state(facts)) &&
    current(facts).every((attempt) => attempt.state !== "lost") &&
    facts.attempts.every(
      (attempt) =>
        attempt.quiet &&
        !active(attempt) &&
        attempt.epochConfirmed !== false &&
        !attempt.publication,
    )
  );
}

export function expireRestart(facts: RunFacts, now: number, jobs: RunJob[], freeSpace?: true) {
  if (freeSpace) {
    if (!canExpireRestartEarly(facts)) return;
    facts.restartsExpired = true;
    facts.spaceReleasedAt = now;
    // No attempt in this finished run can start again, including blocked pending steps.
    for (const attempt of facts.attempts) {
      delete attempt.resumeFrom;
      if (attempt.resumeUntil !== undefined || attempt.mayHaveRun || attempt.keptFiles)
        releaseCopy(facts, attempt, jobs, true);
    }
    return;
  }
  if (facts.restartsExpired || !isTerminal(state(facts))) return;
  if (facts.endedAt !== undefined && now < facts.endedAt + retention) return;
  facts.restartsExpired = true;
  for (const attempt of facts.attempts) {
    if (attempt.filesReleased) continue;
    if (attempt.mayHaveRun || attempt.keptFiles) {
      if (!needsFiles(facts, attempt)) {
        release(attempt, jobs);
        releaseSource(facts, attempt, jobs);
      } else {
        delete attempt.resumeUntil;
        attempt.releaseWhenUnused = true;
      }
    }
  }
}

export function releaseCopy(
  facts: RunFacts,
  attempt: Attempt | undefined,
  jobs: RunJob[],
  expired = false,
) {
  if (!attempt || attempt.filesReleased || attempt.publication) return;
  if (expired) return release(attempt, jobs);
  if (!failed(attempt) && attempt.state !== "stopped") return;
  const resumedBy = facts.attempts.some(
    (other) =>
      other.resumeFrom === attempt.id &&
      (other.state === "pending" || active(other) || !other.quiet),
  );
  if (resumedBy || hasReader(facts, attempt)) return;
  const steps = current(facts);
  if (
    facts.restart &&
    affected(facts, steps, restartRoots(facts.restart)).some((entry) => entry.step === attempt.step)
  )
    return;
  const rRoots = restartingRoots(facts);
  if (
    rRoots.length > 0 &&
    affected(facts, steps, rRoots).some((entry) => entry.step === attempt.step)
  )
    return;
  release(attempt, jobs);
}
