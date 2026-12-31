import { test } from "bun:test";
import { deepStrictEqual, equal } from "node:assert/strict";
import { type Attempt, id, type RunFacts, type RunJob } from "../../packages/core/src";
import {
  days14,
  driver,
  entry,
  fixture,
  latest,
  type Model,
  modelDriver,
  replay,
  runRules,
} from "./replay";

type Situation = {
  p:
    | "preparing"
    | "running"
    | "publishing"
    | "takingBack"
    | "restarting"
    | "ok"
    | "failed"
    | "stopped"
    | "lost";
  dir: number;
  d: { whole: string }[];
  canResume: boolean;
  held: boolean;
  want: boolean;
  tries: number;
  next: "none" | "due" | "runs" | "ending" | "done" | "lost";
  c: "none" | "runs" | "ok" | "bad" | "killed" | "vanished";
  exit: "" | "ok" | "bad" | "killed";
  signal: boolean;
  stop: boolean;
  g: { why: string };
};

type Setup = { retry: number; taps: number; power: number; crash: number };
const path = "../../plan/model/files.model.ts";

const { model, SETUPS }: { model(config: Setup): Model<Situation>; SETUPS: Setup[] } = await import(
  path
);

const expectedCounts = [227_109, 110_442, 28_783, 793_417];

const states: Record<Situation["p"], Attempt["state"]> = {
  preparing: "starting",
  running: "running",
  publishing: "collecting",
  takingBack: "collecting",
  restarting: "pending",
  ok: "succeeded",
  failed: "failed",
  stopped: "stopped",
  lost: "lost",
};

const nextStates: Record<Situation["next"], Attempt["state"]> = {
  none: "pending",
  due: "pending",
  runs: "running",
  ending: "pending",
  done: "succeeded",
  lost: "lost",
};

const file = id<"file">().parse("01890f3d-4f4a-7000-8000-000000000001");

for (const [index, setup] of SETUPS.entries()) {
  test(`replays every files-model move in setup ${index}`, () => {
    const { given, begin, fresh, names } = fixture(setup.retry);
    const first = entry(names, 0);
    const second = entry(names, 1);
    const { facts: initial } = begin();
    const start = driver(initial, given);
    start.time();
    start.work("launch", [latest(start.facts, first)]);
    const files = model(setup);
    let prior: Situation | undefined;
    let before = start.facts;
    let oldFirst: Attempt | undefined;
    let oldSecond: Attempt | undefined;

    function runState(s: Situation): RunFacts["state"] {
      if (
        s.want ||
        s.p === "restarting" ||
        s.next === "runs" ||
        s.next === "ending" ||
        ["preparing", "running", "publishing", "takingBack"].includes(s.p)
      )
        return "running";
      if (s.held || s.p === "stopped") return "stopped";
      if (s.p === "failed" || s.p === "lost" || s.next === "lost") return "failed";
      return s.next === "done" ? "succeeded" : "running";
    }

    const mayHaveRun = (s: Situation) =>
      s.p !== "restarting" && !(s.p === "stopped" && s.c === "none");

    function project(facts: RunFacts, expected: Situation, tries = setup.retry - expected.tries) {
      const main = latest(facts, first);
      const next = latest(facts, second);
      const stoppedBeforeLaunch =
        expected.p === "preparing" && expected.held && main.state === "stopped";
      equal(facts.state, stoppedBeforeLaunch ? "stopped" : runState(expected));
      equal(main.tries, expected.p === "restarting" ? 0 : tries);
      equal(
        main.quiet,
        stoppedBeforeLaunch || (expected.p !== "preparing" && expected.p !== "running"),
      );
      equal(Boolean(main.mayHaveRun), !stoppedBeforeLaunch && mayHaveRun(expected));
      equal(Boolean(next.mayHaveRun), ["runs", "done", "lost"].includes(expected.next));
      equal(main.epochConfirmed !== false, expected.p !== "restarting");
      equal(next.epochConfirmed !== false, expected.p !== "restarting");
      equal(main.state, stoppedBeforeLaunch ? "stopped" : states[expected.p], "first step");
      equal(next.state, nextStates[expected.next], "next step");
      equal(main.held, expected.held, "first step hold");
      equal(facts.restart?.step, expected.want ? first : undefined, "restart request");
      equal(
        facts.restarting,
        expected.p === "restarting" ? first : undefined,
        "restart in progress",
      );
      equal(
        main.publication,
        expected.p === "publishing"
          ? "publishing"
          : expected.p === "takingBack"
            ? "taking_back"
            : undefined,
      );
      if (expected.p === "ok" && main.files === undefined)
        throw new Error("Published result has no generation.");
      if (expected.p === "failed" || expected.p === "stopped" || expected.p === "lost") {
        const resume = runRules
          .buttons(facts)
          .some((button) => button.name === "resume_step" && button.step === first);
        equal(resume, expected.canResume && !expected.want, "resume availability");
      }
    }
    project(start.facts, files.start);

    const counts = replay(files, (s, { name, to }) => {
      // Docker, journal, log and folder operations stay below RunRules. Only a
      // start, a quiet execution, or a durable result crosses that boundary.
      const observed =
        /^(app: (it never|nobody knows|saves|notes where|begins the new|the old round)|runner: (starts the script|kills the old one)|disk: a result|next step:|time:|OWNER:|POWER CUT)/.test(
          name,
        ) && name !== "app: saves how far it has read";
      if (!observed) {
        deepStrictEqual(
          [s.p, s.next, s.held, s.want, s.canResume, s.tries],
          [to.p, to.next, to.held, to.want, to.canResume, to.tries],
        );
        return;
      }
      if (prior !== s) {
        prior = s;
        const main = fresh(first, states[s.p]);
        main.held = s.held;
        main.stopRequested = s.stop;
        main.quiet = s.p !== "preparing" && s.p !== "running";
        main.mayHaveRun = mayHaveRun(s);
        main.keptFiles = s.p === "stopped" && s.c === "none" && s.dir >= 0;
        main.filesReleased = main.keptFiles && !s.canResume;
        main.tries = s.p === "restarting" ? 0 : setup.retry - s.tries;
        if (s.canResume && s.dir >= 0) main.resumeUntil = given.now + days14;
        if (s.p === "publishing" || s.p === "takingBack") {
          main.publication = s.p === "publishing" ? "publishing" : "taking_back";
          main.publicationFile = file;
        }
        if (s.p === "ok") main.files = file;
        const next = fresh(second, nextStates[s.next]);
        next.quiet = s.next !== "runs";
        next.mayHaveRun = s.next === "runs" || s.next === "done" || s.next === "lost";
        if (s.next === "lost") next.resumeUntil = given.now + days14;
        oldFirst = undefined;
        oldSecond = undefined;
        if (s.p === "restarting") {
          main.epoch = next.epoch = 2;
          main.epochConfirmed = next.epochConfirmed = false;
          if (s.dir >= 0) {
            oldFirst = {
              ...fresh(first, "replaced"),
              quiet: s.c !== "runs",
              mayHaveRun: true,
              files: file,
            };
          }
          if (s.next === "ending")
            oldSecond = { ...fresh(second, "replaced"), quiet: false, mayHaveRun: true };
        }
        before = {
          ...initial,
          state: s.p === "preparing" ? "running" : runState(s),
          restart: s.want ? { step: first, resume: false } : undefined,
          restarting: s.p === "restarting" ? first : undefined,
          attempts: [
            ...(oldFirst ? [oldFirst] : []),
            ...(oldSecond ? [oldSecond] : []),
            main,
            next,
          ],
        };
      }

      const d = modelDriver(before, given, names);
      const expected: RunJob[] = [];
      const work = (
        type:
          | "release_files"
          | "raise_epoch"
          | "launch"
          | "stop"
          | "cleanup"
          | "collect"
          | "publish"
          | "take_back",
        ...attempts: Attempt[]
      ) => {
        expected.push(
          ...attempts.map(
            (attempt): RunJob =>
              type === "launch"
                ? { do: "launch", attempt: attempt.id, launchVersion: 1 }
                : { do: type, attempt: attempt.id },
          ),
        );
      };
      const main = latest(before, first);
      const next = latest(before, second);
      switch (name) {
        case "runner: starts the script":
          d.event({ is: "started", attempt: main.id });
          break;
        case "app: it never started, so it is stopped":
          d.event({
            is: "never_started",
            attempt: main.id,
            keepFiles: s.d[s.dir]?.whole === "disk",
          });
          work("cleanup", main);
          equal(Boolean(latest(d.facts, first).mayHaveRun), false);
          if (s.d[s.dir]?.whole === "disk")
            expected.push({ do: "expire_resume", attempt: main.id, at: given.now + days14 });
          break;
        case "app: nobody knows how it ended":
          d.ended(main, "unknown", true);
          break;
        case "app: saves “stopped”":
          d.ended(main, "stopped");
          break;
        case "app: saves “failed”":
          d.ended(main, "bad");
          break;
        case "app: notes where the files will go":
          d.ended(main, "ok");
          work("collect", main);
          d.publish(first);
          work("publish", main);
          break;
        case "disk: a result file can't be written for good":
          d.event({
            is: "publish_failed",
            attempt: main.id,
            reason: "Could not save an artifact.",
          });
          work("take_back", main);
          break;
        case "app: saves “failed”, the files are back":
          d.event({ is: "not_saved", attempt: main.id, reason: "Could not save an artifact." });
          break;
        case "app: saves the result, and the next step is ready":
          d.save(first);
          work("cleanup", main);
          if (!s.want && d.jobs.some((job) => job.do === "look_again") !== (to.next === "due"))
            throw new Error("The next launch was scheduled at the wrong time.");
          break;
        case "next step: starts, and reads the files":
          d.time();
          work("launch", next);
          d.event({ is: "started", attempt: next.id });
          break;
        case "next step: ends":
          d.ended(next, "ok");
          d.publish(second);
          d.save(second);
          work("collect", next);
          work("publish", next);
          work("cleanup", next);
          break;
        case "next step: has really ended":
        case "runner: kills the old one": {
          const old = name.startsWith("next") ? oldSecond : oldFirst;
          if (!old) throw new Error("Missing replaced execution.");
          d.event({ is: "quiet", attempt: old.id });
          work("cleanup", old);
          break;
        }
        case "app: begins the new round":
          d.time();
          work("raise_epoch", latest(d.facts, first), latest(d.facts, second));
          equal(latest(d.facts, first).epochConfirmed, false);
          equal(latest(d.facts, second).epochConfirmed, false);
          break;
        case "app: the old round is over":
          d.confirm(names);
          d.time();
          if (oldFirst) work("release_files", oldFirst);
          d.time();
          if (!s.held) work("launch", latest(d.facts, first));
          equal(latest(d.facts, first).epochConfirmed, true);
          equal(latest(d.facts, second).epochConfirmed, true);
          break;
        case "time: 14 days pass":
          d.event({ is: "resume_expired", attempt: main.id }, given.now + days14);
          work("release_files", main);
          break;
        case "OWNER: Stop":
          d.tap("stop_step", first);
          if ((s.p === "running" || s.p === "preparing") && !s.stop) work("stop", main);
          if (s.p === "ok" && s.want && s.next === "runs") work("stop", next);
          break;
        case "OWNER: Restart":
          d.tap("restart_step", first);
          break;
        case "OWNER: Resume":
          d.tap("resume_step", first);
          if (s.p !== "ok") {
            d.time();
            work("raise_epoch", latest(d.facts, first), latest(d.facts, second));
            d.confirm(names);
            d.time();
            equal(latest(d.facts, first).resumeFrom, s.dir >= 0 ? main.id : undefined);
            d.time();
            work("launch", latest(d.facts, first));
          }
          break;
        case "OWNER: Restart the next step":
          d.tap("restart_step", second);
          d.time();
          work("raise_epoch", latest(d.facts, second));
          d.confirm([second]);
          d.time();
          work("release_files", next);
          break;
        default:
          if (!name.startsWith("POWER CUT"))
            throw new Error(`Unrecognized files-model move ${name}`);
          if (s.next === "runs") {
            d.ended(next, "unknown", true);
            expected.push({ do: "expire_resume", attempt: next.id, at: given.now + days14 });
            work("cleanup", next);
          }
      }
      if (
        [
          "app: nobody knows how it ended",
          "app: saves “stopped”",
          "app: saves “failed”",
          "app: saves “failed”, the files are back",
        ].includes(name)
      ) {
        const retries = to.p === "preparing" && to.tries < s.tries;
        if (retries) work("release_files", main);
        else expected.push({ do: "expire_resume", attempt: main.id, at: given.now + days14 });
        work("cleanup", main);
        if (retries) {
          d.time();
          work("launch", latest(d.facts, first));
        }
      }
      const freshRound =
        name === "app: the old round is over" || (name === "OWNER: Resume" && s.p !== "ok");
      project(d.facts, to, freshRound ? 0 : setup.retry - to.tries);
      deepStrictEqual(
        d.jobs.filter((job) => job.do !== "look_again"),
        expected,
      );
    });
    equal(counts.situations, entry(expectedCounts, index));
  }, 120_000);
}
