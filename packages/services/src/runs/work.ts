import {
  type AgentCommand,
  type AgentEvent,
  type AgentJob,
  type Attempt,
  type AttemptId,
  automaticQuotaPick,
  canChangeModel,
  type ExecutionId,
  type FileId,
  FOOTER_RUNNER_UPDATE,
  id,
  maySuggest,
  ok,
  type RunJob,
  reached,
  stepFooter,
} from "@runvo/core";
import {
  type Mask,
  type Ports,
  type ReadTx,
  type Row,
  RUNNER_PROTOCOL_VERSION,
  type Taken,
  type Tx,
} from "@runvo/ports";
import { outputFits } from "../agents/schema";
import {
  explainerMask,
  HIDE_ALL,
  maskFor,
  maskRunText,
  openSecrets,
  UNREADABLE,
} from "../connections";
import type { Services } from "../interfaces";
import { jobsOfServices } from "../jobs";
import { launchMemories, memorySnapshot } from "../knowledge";
import { changeAddress, savePublishedChanges } from "../knowledge/idea-links";
import { learningDue, makeLearningWork, stopLearning } from "../knowledge/learner";
import { ageKnowledge, fittingKnowledge } from "../knowledge/tools";
import { sendPush } from "../notifications";
import { sendTelegram } from "../notifications/telegram/messages";
import { handleTelegramUpdate } from "../notifications/telegram/updates";
import { sendWebhook } from "../notifications/webhooks";
import { prepareImage, sendAllowedImages } from "../pipelines";
import { syncHook } from "../projects/setup/webhook";
import { DAY_MS, isPinned, syncPins, tidyUp } from "../retention";
import {
  activeSharedExecutions,
  launchSkills,
  pruneSkillRevisions,
  SHARED_SKILLS_USED,
  skillSnapshot,
} from "../skills";
import { signInEnded } from "../system";
import { beginRetentionHold, isBackupHoldActive } from "../system/backup";
import { endToolCheck } from "../tools";
import { toolImageCheckPrefix } from "../tools/definitions";
import { checkRenewedTools, toolForStep, toolStillAllowed, waitForTool } from "../tools/step";
import { dispatchRun } from "../triggers/run";
import {
  agentLimit,
  apply,
  type ExecutionFacts,
  executionOf,
  hasSlot,
  lastThatRan,
  mark,
  readyLogin,
  scriptLimit,
  startWaiting,
  unfinishedRuns,
} from "./change";
import { makeExplainer, REPAIR_EVIDENCE_END, repairInput } from "./explainer";
import { CLEANED, GAP, type Life, makeFollow } from "./follow";
import { HISTORY_HEADING, triedBefore } from "./history";
import { launchSpec, reuseCandidates } from "./launch";
import {
  allowsAgentLogin,
  approvalLoginChanged,
  pickAfterQuota,
  pickForAttempt,
  quotaLogins,
  refreshPickUsage,
} from "./modelPick";

function* outputAddresses(output: string): Iterable<string> {
  let value: unknown = output.trim();
  if (/^\s*[{"[]/.test(output)) {
    try {
      value = JSON.parse(output);
    } catch {
      return;
    }
  }
  const pending = [value];
  while (pending.length) {
    const part = pending.pop();
    if (typeof part === "string" && /^\s*https?:\/\//i.test(part)) yield part;
    if (part && typeof part === "object") {
      const children = Object.values(part);
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    }
  }
}

function publicChange(tx: ReadTx, mask: Mask, text: string): string | undefined {
  if (mask.text(text) !== text) return;
  const url = changeAddress(tx, text);
  if (url && mask.text(url) === url) return url;
}

const TICK = 500;
const LEASE_SECONDS = 10;
/**
 * Places for jobs that ask the runner for something that may take long. All others are worked on at
 * once, so nothing holds up a Stop.
 */
const PLACES = 50;

const AT_ONCE: Taken["job"]["do"][] = [
  "chat_work",
  "push",
  "telegram_message",
  "telegram_update",
  "look_again",
  "pick_model",
  "expire_resume",
  "expire_approval",
  "stop",
  "stop_explanation",
  "stop_learning",
  "learning_due",
  "stop_usage",
  "raise_epoch",
  "lock_runner",
  "schedule_due",
  "http_dispatch",
  "run_dispatch",
  "http_expire",
  "github_expire",
  "agent_command",
  "agent_time",
  "agent_stop",
  "agent_check_output",
];

const RECONCILE = 60_000;
const SOON = 1000;
/**
 * One kept copy goes each time while the disk is in an emergency, and the disk is measured in
 * between.
 */
const DISK_TIDY_EVERY = 60_000;

const REFUSED = {
  old_epoch: "This step was started again meanwhile.",
  blocked: "This step may not start any more.",
  update: "Runvo is being updated.",
  login_changed: "The login has changed.",
  checkout_missing: "The checkout is missing.",
  disk_full: "The disk is full.",
  locked: "The app is locked.",
  other_run: "The runner knows this start as another run.",
  footer_unavailable: FOOTER_RUNNER_UPDATE,
  tool_busy: "Waiting for another step to finish using this tool login.",
  tool_disabled: "A tool used by this step was switched off.",
  tool_image_pending: "The runner is receiving approval for this tool image.",
  tool_unavailable: "Update the Runvo runner to use the GitLab CLI.",
};

type Step = { run: Row<"runs">; attempt: Attempt; execution?: Row<"executions"> };

/** A job that is being worked on. `done` ends it together with what it changes. */
type Task = {
  done(work?: (tx: Tx) => void): void;
  again(milliseconds: number, work?: (tx: Tx) => void): void;
};

type StepJob = Exclude<
  RunJob["do"],
  | "look_again"
  | "pick_model"
  | "quota_pick"
  | "expire_resume"
  | "expire_approval"
  | "publish"
  | AgentJob["do"]
>;

type AgentWork = Extract<RunJob, { do: AgentJob["do"] }>;

/**
 * Turns saved jobs into requests to the runner, and what comes back into events. Every request may
 * be repeated.
 */
export function makeWork(ports: Ports, all: () => Services) {
  const { store, files, backend, clock } = ports;
  const theirs = jobsOfServices(ports);
  const prepareTool = toolForStep(ports);
  const learn = makeLearningWork(ports, all);
  const explain = makeExplainer(ports, () => all().connections);
  const life: Life = { over: false, connection: 0, ready: false };
  let compared = false;
  let notConnected: (() => void) | undefined;
  let lastDiskTidyAt = Number.NEGATIVE_INFINITY;
  let tidyingSkills = false;
  const { follow, openLog, follows } = makeFollow(ports, life, all);
  const reusePublications = new Map<string, Promise<void>>();
  const installingHooks = new Set<string>();

  function pinReuse(tx: Tx, run: Row<"runs">, attempt: Attempt, execution: ExecutionId) {
    const candidates = reuseCandidates(tx, run, attempt);
    const row = tx.table("executions").get(execution);
    const current = tx.table("runs").get(run.id);
    if (row && current && Object.keys(candidates).length) {
      mark(tx, execution, {
        reuseCandidates: [
          ...new Set([...(row.reuseCandidates ?? []), ...Object.values(candidates)]),
        ],
      });
      syncPins(tx, current);
    }
    return candidates;
  }

  function find(run: Row<"runs">["id"], id: AttemptId): Step | undefined {
    return store.read((tx) => {
      const row = tx.table("runs").get(run);
      const attempt = row?.facts.attempts.find((entry) => entry.id === id);
      const execution = executionOf(tx, id);
      return row && attempt && { run: row, attempt, ...(execution && { execution }) };
    });
  }

  async function launch({ run, attempt, execution }: Step, task: Task, launchVersion?: number) {
    if (!execution || attempt.state !== "starting" || attempt.stopRequested) return task.done();
    const allowed = () =>
      life.ready && all().system.locked() === undefined && !all().system.standby();
    if (!allowed()) return task.again(SOON);
    const entry = run.facts.compiled.steps.find((entry) => entry.step.id === attempt.step);
    const step = entry?.step;
    if (step?.type === "script" && attempt.checkRetries) {
      const version = `${run.pipeline}/${run.version}`;
      const problem = store.read(
        (tx) => tx.table("pipeline_versions").get(version)?.images[step.image]?.problem,
      );
      if (problem) await prepareImage(ports, version, step.image);
    }
    const spec = store.read((tx) => launchSpec(tx, run, attempt, execution, ports.agents));
    if (spec === "wait") return task.again(SOON);
    const refused = (reason: string, again: boolean, couldntCheck?: true) =>
      task.done((tx) => {
        mark(tx, execution.id, {
          logOver: true,
          end: clock.now(),
          slotAt: undefined,
          waitReason: undefined,
          reuseCandidates: undefined,
          notStarted: again ? reason : undefined,
          ...((!again || couldntCheck) && { disposition: "dropped" }),
        });
        apply(tx, clock, run.id, {
          is: "refused",
          attempt: attempt.id,
          reason,
          again,
          couldntCheck,
          ...(launchVersion !== undefined && { launchVersion }),
        });
      });

    const admitted = (facts: ExecutionFacts) => {
      task.done((tx) => {
        // Only noted as accepted. `follow` looks for itself.
        mark(tx, execution.id, {
          facts: { ...facts, state: "possibly_started" },
          notStarted: undefined,
        });
        apply(tx, clock, run.id, { is: "admitted", attempt: attempt.id });
      });
      void follow(execution.id);
    };

    /** Read again: a Stop or a new round may have come while the runner answered. */
    const stillWanted = () => {
      const now = find(run.id, attempt.id)?.attempt;
      return (
        now?.state === "starting" &&
        !now.stopRequested &&
        now.launchVersion === attempt.launchVersion
      );
    };

    const accepted = async (facts?: ExecutionFacts) => {
      if (facts?.cleaned && stillWanted()) {
        await all().system.lock(CLEANED);
        return task.done((tx) => {
          mark(tx, execution.id, {
            logOver: true,
            logMissing: GAP,
            cleaned: true,
            end: clock.now(),
          });
          apply(tx, clock, run.id, {
            is: "ended",
            attempt: attempt.id,
            ending: { known: false },
            powerCut: true,
          });
        });
      }
      admitted(
        facts ?? {
          execution: execution.id,
          state: "possibly_started",
          log: 0,
          result: "none",
          spool: 0,
        },
      );
    };
    if (!spec.ok) {
      const reason = spec.problems[0]?.text ?? "This step can't start.";
      const unavailable = /^The image .* can't be fetched:|^This CLI image isn't available/.test(
        reason,
      );
      return refused(reason, unavailable, unavailable || undefined);
    }
    // Save the task and previous tries before the agent can see either.
    const prompt = attempt.agent?.messages.find(({ kind }) => kind === "prompt");
    const hasEarlier = run.facts.attempts.some(
      ({ step, id }) => step === attempt.step && id !== attempt.id,
    );
    if (prompt && !attempt.historyGiven && (entry?.repair || hasEarlier)) {
      const input =
        entry?.repair && !prompt.text.split("\n").includes(REPAIR_EVIDENCE_END)
          ? await repairInput(ports, run, entry.repair)
          : ok("");
      if (!input.ok)
        return refused(input.problems[0]?.text ?? "Could not fill in the fix instructions.", false);
      return task.again(0, (tx) => {
        const table = tx.table("runs");
        const row = table.get(run.id);
        const current = row?.facts.attempts.find(({ id }) => id === attempt.id);
        const agent = current?.agent;
        const message = agent?.messages.find(({ id }) => id === prompt.id);
        if (
          !row ||
          !agent ||
          current?.state !== "starting" ||
          current.stopRequested ||
          current.launchVersion !== attempt.launchVersion ||
          message?.text !== prompt.text ||
          current.historyGiven
        )
          return;
        const known = explainerMask(tx, ports.vault);
        const used = maskRunText(tx, ports.vault, row.id);
        const destination =
          message.state === "due"
            ? message
            : agent.messages.findLast(
                ({ kind, state }) => state === "due" && (kind === "continue" || kind === "warning"),
              );
        const previous = row.facts.attempts
          .slice(0, row.facts.attempts.indexOf(current))
          .findLast(({ step }) => step === current.step);
        const carriedPrompt =
          previous?.historyGiven && previous.agent?.messages.some(({ id }) => id === prompt.id);
        const history = triedBefore(
          tx,
          row.facts,
          current,
          (text) => known(used(text)),
          carriedPrompt && destination !== message ? previous : undefined,
        );
        // Resume can carry over a prompt prepared but never sent.
        const oldHistory =
          carriedPrompt && destination === message
            ? message.text.lastIndexOf(`\n\n${HISTORY_HEADING}`)
            : -1;
        table.replace(row, {
          ...row,
          facts: {
            ...row.facts,
            attempts: row.facts.attempts.map((item) =>
              item.id === current.id
                ? {
                    ...item,
                    historyGiven: true,
                    agent: {
                      ...agent,
                      messages: agent.messages.map((saved) => {
                        const more = [
                          saved.id === prompt.id && input.value,
                          saved.id === destination?.id && history,
                        ].filter(Boolean);
                        if (!more.length) return saved;
                        const text =
                          saved.id === prompt.id && oldHistory >= 0
                            ? saved.text.slice(0, oldHistory)
                            : saved.text;
                        return { ...saved, text: [text, ...more].join("\n\n") };
                      }),
                    },
                  }
                : item,
            ),
          },
        });
      });
    }
    if (
      run.trust === "untrusted" &&
      (step?.type !== "script" || step.secrets?.length || step.tools?.length || execution.login)
    )
      return refused("This step cannot run from outside.", false);
    const tool = await prepareTool(run, attempt, execution);
    if (tool === "wait") return task.again(3000);
    if (!tool.ok) {
      store.change((tx) => {
        for (const { check } of execution.tools ?? []) if (check) endToolCheck(tx, check);
      });
      return refused(tool.problems[0]?.text ?? "The tool login is unavailable.", false);
    }
    const selected = tool.value;
    const slot = store.change((tx) => {
      const current = tx.table("executions").get(execution.id);
      const now = tx
        .table("runs")
        .get(run.id)
        ?.facts.attempts.find((entry) => entry.id === attempt.id);
      if (
        !current ||
        now?.state !== "starting" ||
        now.stopRequested ||
        now.launchVersion !== attempt.launchVersion
      )
        return "skip" as const;
      const login = current.agent ? readyLogin(tx, current.agent) : undefined;
      if (approvalLoginChanged(tx, run)) return "approval" as const;
      if (
        current.agent &&
        (run.trust === "untrusted" ||
          ((current.login || login) && !allowsAgentLogin(run, login ?? current.login)))
      )
        return "approval" as const;
      if (current.slotAt !== undefined || current.facts !== undefined) return "proceed" as const;
      if (selected?.some((tool) => !toolStillAllowed(tx, run, tool))) return "recheck" as const;
      if (!hasSlot(tx, current)) return "wait" as const;
      // Keep the slot, login, skills and secret references stable on retries.
      const chosen = all().connections.forStep(
        tx,
        run.project,
        (step?.type !== "approval" && step?.secrets) || [],
        run.trust,
      );
      if (!chosen.ok) return chosen;
      if (chosen.value.length) mark(tx, current.id, { secretRefs: chosen.value });
      const prior = current.agent && lastThatRan(tx, attempt.id);
      // An older execution without this field started with no skills.
      const skills =
        current.agent && (prior ? (prior.skills ?? { hash: "", entries: [] }) : skillSnapshot(tx));
      const remember = step?.type === "agent" && maySuggest(step.knowledge, run.trust);
      if (skills && skills.entries.length && !tx.table("settings").get(SHARED_SKILLS_USED)) {
        tx.table("settings").add({ id: SHARED_SKILLS_USED, value: true });
      }
      const footer = selected?.some(({ definition }) => !definition)
        ? stepFooter(tx.table("projects").get(run.project)?.footer, {
            pipeline: run.facts.compiled.pipeline.name,
            step: attempt.step,
            run: run.id,
          })
        : undefined;
      mark(tx, current.id, {
        footer,
        slotAt: clock.now(),
        waitReason: undefined,
        notStarted: undefined,
        ...(login && { login }),
        ...(skills && { skills }),
        ...(remember && { remember: true }),
      });
      return "proceed" as const;
    });
    if (slot === "recheck") return task.again(SOON);
    if (slot === "approval") return refused("This agent login needs approval.", false);
    if (slot === "skip")
      return task.done((tx) => mark(tx, execution.id, { waitReason: undefined }));
    // The job ends here: whatever frees a slot adds it again.
    if (slot === "wait")
      return task.done((tx) =>
        mark(tx, execution.id, {
          waitReason: waitReason(tx, execution),
          ...(selected && { tools: selected.map((tool) => ({ ...tool, checked: false })) }),
        }),
      );
    if (typeof slot === "object")
      return refused(slot.problems[0]?.text ?? "A secret of this step can't be used.", false);
    await ports.logs.create(execution.id);
    // The connection may have broken while the log was opened.
    if (!allowed()) return task.again(SOON);
    const reading = step?.type === "agent" && step.knowledge !== "off";
    // A lost reply can leave a launch accepted with the notes already saved for it.
    const previous =
      reading && (execution.slotAt !== undefined || execution.facts)
        ? await backend.inspect(execution.id)
        : undefined;
    if (!allowed()) return task.again(SOON);
    const secrets =
      run.trust === "untrusted"
        ? []
        : store.read((tx) =>
            openSecrets(
              tx,
              ports.vault,
              tx.table("executions").get(execution.id)?.secretRefs ?? [],
            ),
          );
    if (!secrets) {
      // An earlier request may have arrived although its answer was lost. After this it either
      // runs, or never will.
      await backend.stop(execution.id, "stopped");
      const facts = await backend.inspect(execution.id);
      if (!facts || facts.state === "never_started")
        return refused(
          `A secret of step ${attempt.step} was deleted or switched off, or can't be opened.`,
          false,
        );
      return admitted(facts);
    }
    if (previous) return accepted(previous);
    if (
      selected &&
      !store.read((tx) => selected.every((tool) => toolStillAllowed(tx, run, tool)))
    ) {
      const facts = await backend.inspect(execution.id);
      if (facts && facts.state !== "never_started") return admitted(facts);
      return refused("A tool login changed before this step could start.", true);
    }
    if (!stillWanted()) return task.done();
    if (reading)
      store.change((tx) => {
        ageKnowledge(tx, clock, run.project);
        const prior = lastThatRan(tx, attempt.id);
        const memories = memorySnapshot(
          tx,
          run.project,
          prior ? (prior.memories ?? { hash: "", entries: [] }) : undefined,
        );
        const words = [
          run.facts.compiled.pipeline.name,
          step.id,
          attempt.agent?.messages.find(({ kind }) => kind === "prompt")?.text ?? step.prompt,
        ].join(" ");
        const fitting = fittingKnowledge(
          tx,
          run.project,
          words,
          memories?.entries.map(({ id }) => id),
        );
        mark(tx, execution.id, {
          memories,
          fittingKnowledge: fitting?.fittingKnowledge,
          knowledgeNotes: fitting?.knowledgeNotes,
        });
        if (memories?.entries.length && !tx.table("settings").get(SHARED_SKILLS_USED))
          tx.table("settings").add({ id: SHARED_SKILLS_USED, value: true });
      });
    spec.value.secrets = secrets;
    const saved = store.read((tx) => {
      const row = tx.table("executions").get(execution.id);
      return {
        footer: row?.footer,
        login: row?.login,
        skills: launchSkills(tx, row?.skills),
        memories: launchMemories(tx, row?.memories),
        index: row?.memories?.index,
        remember: row?.remember,
        notes: row?.knowledgeNotes,
      };
    });
    if (run.trust !== "untrusted" && selected)
      spec.value.tools = selected.flatMap(({ tool, id, folder, host, definition }) =>
        folder || definition
          ? [
              {
                tool,
                ...(id && { id }),
                ...(folder && { folder }),
                ...(host && { host }),
                ...(definition && { definition }),
              },
            ]
          : [],
      );
    if (saved.footer && spec.value.tools.length) spec.value.footer = saved.footer;
    if (run.trust !== "untrusted" && saved.login) spec.value.login = saved.login;
    if (run.trust !== "untrusted" && saved.skills) spec.value.skills = saved.skills;
    if (run.trust !== "untrusted" && saved.memories) spec.value.memories = saved.memories;
    if (spec.value.agent && saved.index) spec.value.agent.memoryIndex = saved.index;
    if (spec.value.agent && step?.type === "agent") {
      spec.value.agent.knowledge =
        step.knowledge === "off" ? "off" : saved.remember ? "suggest" : "read";
      if (saved.remember) spec.value.agent.remember = saved.remember;
      if (saved.notes) spec.value.agent.knowledgeNotes = saved.notes;
    }
    if (run.trust === "run_as_trusted" && store.read((tx) => approvalLoginChanged(tx, run)))
      return refused("This agent login needs approval.", false);
    if (spec.value.reuse)
      spec.value.reuse.candidates = store.change((tx) => pinReuse(tx, run, attempt, execution.id));
    reached("server.launch_saved");
    const answer = await backend.launch(spec.value);
    reached("server.launch_sent");
    if (!answer.admitted) {
      if (
        answer.why === "update" ||
        answer.why === "tool_busy" ||
        answer.why === "tool_image_pending"
      ) {
        return task.again(SOON, (tx) => {
          if (answer.why === "tool_busy") waitForTool(tx, clock, execution.id, answer.holder);
          mark(tx, execution.id, {
            slotAt: undefined,
            secretRefs: undefined,
            login: undefined,
            skills: undefined,
            footer: undefined,
            memories: undefined,
            remember: undefined,
            knowledgeNotes: undefined,
            fittingKnowledge: undefined,
            reuseCandidates: undefined,
            ...(selected && { tools: selected.map((tool) => ({ ...tool, checked: false })) }),
            waitReason: answer.why === "tool_busy" ? undefined : REFUSED[answer.why],
          });
          startWaiting(tx);
        });
      }
      if (answer.why === "old_epoch" && stillWanted())
        await all().system.lock("The runner knows a newer round of a step than the database.");
      if (answer.why === "other_run" && stillWanted())
        await all().system.lock("The runner knows the start of a run as another run.");
      if (answer.why === "disk_full" && clock.now() - lastDiskTidyAt >= DISK_TIDY_EVERY) {
        lastDiskTidyAt = clock.now();
        store.change((tx) =>
          tx.jobs.add({ key: "tidy_up_now", notBefore: clock.now(), job: { do: "tidy_up" } }),
        );
      }
      return refused(REFUSED[answer.why], answer.again, answer.why === "disk_full" || undefined);
    }
    return accepted(answer.facts);
  }

  function waitReason(tx: ReadTx, { agent }: Row<"executions">): string {
    if (agent === undefined)
      return `Waiting for a free script slot (${scriptLimit(tx)} run at a time).`;
    const name = ports.agents?.facts(agent).name ?? agent;
    return readyLogin(tx, agent)
      ? `Waiting for other steps with ${name} (${agentLimit(tx)} run at a time).`
      : `Sign in to ${name}. Then this step starts.`;
  }

  async function stop({ run, attempt, execution }: Step, task: Task) {
    if (!execution) return task.done();
    await backend.stop(execution.id, "stopped");
    task.done((tx) => {
      const current = tx.table("executions").get(execution.id);
      const waitingForSlot = current && current.slotAt === undefined && current.facts === undefined;
      for (const { check } of current?.tools ?? []) if (check) endToolCheck(tx, check);
      mark(tx, execution.id, {
        stopReason: "stopped",
        ...(waitingForSlot && { waitReason: undefined, slotAt: undefined }),
      });
      apply(tx, clock, run.id, { is: "stop_confirmed", attempt: attempt.id });
    });
    void follow(execution.id);
  }

  /**
   * From here on nothing of an earlier round of this step can start, and what runs is told to stop.
   */
  async function endOldRounds({ run, attempt }: Step) {
    await backend.raise_epoch({ owner: `${run.id}/${attempt.step}`, epoch: attempt.epoch });
    const old = store
      .read((tx) => tx.table("executions").find({ run: run.id, step: attempt.step }))
      .filter((entry) => !entry.explanation && entry.epoch < attempt.epoch && !entry.logOver);
    for (const { id } of old) await backend.stop(id, "restarted");
    return old;
  }

  async function raiseEpoch(step: Step, task: Task) {
    const old = await endOldRounds(step);
    task.done((tx) => {
      for (const { id } of old) mark(tx, id, { stopReason: "restarted" });
      apply(tx, clock, step.run.id, { is: "epoch_confirmed", attempt: step.attempt.id });
    });
    for (const { id } of old) void follow(id);
  }

  /** A broken connection throws, so that the job is tried again. */
  async function copyArtifact({ id, size }: { id: FileId; size: number }, lookForAddress: boolean) {
    for (let left = 3; left > 0; left--) {
      const { connection } = life;
      const small = lookForAddress && size <= 4096 ? new Uint8Array(size) : undefined;
      let written = 0;
      async function* pieces() {
        for await (const piece of backend.read_artifact(id)) {
          const bytes = Buffer.from(piece, "base64");
          if (small && written + bytes.length <= small.length) small.set(bytes, written);
          written += bytes.length;
          yield bytes;
        }
      }
      try {
        if ((await files.save(id, pieces())).size === size)
          return { text: small && new TextDecoder().decode(small) };
      } catch (error) {
        if (!life.ready || life.connection !== connection) throw error;
      }
    }
  }

  async function collect({ run, attempt, execution }: Step, task: Task) {
    if (!execution || attempt.state !== "collecting" || attempt.publication) return task.done();
    if (!execution.logOver) return task.again(SOON);
    const found = await backend.collect(execution.id);
    const mask = store.read((tx) => maskFor(tx, ports.vault, run.id));
    const artifacts = found.ok
      ? found.value.artifacts.map((artifact) => ({ ...artifact, name: mask.text(artifact.name) }))
      : [];
    const step = run.facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
    const reuseWithResults =
      run.trust !== "untrusted" &&
      step?.type === "script" &&
      step.reuse &&
      found.ok &&
      (found.value.output || artifacts.length);
    let problem =
      mask === HIDE_ALL
        ? UNREADABLE
        : found.ok
          ? undefined
          : mask.text(found.problems[0]?.text ?? "The result can't be read.");
    if (!problem && reuseWithResults)
      problem = "A step with reuse cannot write output or artifacts.";
    const fits = checkOutput(run, attempt, attempt.output ?? "");
    if (!problem && !fits.ok) problem = fits.problems[0]?.text;
    const forIdea =
      run.trust !== "untrusted" && store.read((tx) => !!tx.table("idea_runs").get(run.id));
    const addresses = new Map<FileId, string>();
    for (const artifact of artifacts) {
      if (problem) break;
      const copied = await copyArtifact(artifact, forIdea);
      if (!copied) problem = `The file ${artifact.name} can't be saved.`;
      else if (copied.text) {
        const address = store.read((tx) => publicChange(tx, mask, copied.text ?? ""));
        if (address) addresses.set(artifact.id, address);
      }
    }
    reached("server.result_copied");
    task.done((tx) => {
      const about = { run: run.id, step: attempt.step, execution: execution.id, at: clock.now() };
      if (problem) {
        // Failed collection: note artifacts as removed and schedule tidy_up so both copies are
        // deleted.
        for (const { id, name, size } of artifacts)
          tx.table("artifacts").add({
            id,
            name,
            size,
            ...about,
            removedAt: about.at,
            ...(forIdea && { published: false }),
          });
        if (artifacts.length > 0)
          tx.jobs.add({ key: "tidy_up_now", notBefore: about.at, job: { do: "tidy_up" } });
        return void apply(tx, clock, run.id, {
          is: "not_saved",
          attempt: attempt.id,
          reason: problem,
        });
      }
      for (const { id, name, size } of artifacts)
        tx.table("artifacts").add({
          id,
          name,
          size,
          ...about,
          changeRef: addresses.get(id),
          ...(forIdea && { published: false }),
        });
      apply(tx, clock, run.id, { is: "publishing", attempt: attempt.id });
      const file = tx
        .table("runs")
        .get(run.id)
        ?.facts.attempts.find((entry) => entry.id === attempt.id)?.publicationFile;
      if (file) tx.table("generations").add({ id: file, state: "publishing", ...about });
      const updated = tx.table("runs").get(run.id);
      if (updated) syncPins(tx, updated);
    });
    reached("server.publish_noted");
  }

  function markFiles(tx: Tx, id: FileId | undefined, fields: Partial<Row<"generations">>) {
    const row = id && tx.table("generations").get(id);
    if (row) tx.table("generations").replace(row, { ...row, ...fields });
  }

  function recordReuse(
    tx: Tx,
    run: Row<"runs">,
    attempt: Attempt,
    file: FileId,
    execution: ExecutionId,
    reuse: NonNullable<
      Extract<Awaited<ReturnType<typeof backend.publish>>, { ok: true }>["value"]["reuse"]
    >,
  ) {
    const at = clock.now();
    const table = tx.table("generations");
    if ("from" in reuse) {
      const source = table.get(reuse.from);
      if (!source?.reuse || source.state !== "published")
        throw new Error("The reused workspace has no published record.");
      const { usedBy, savedAt } = source.reuse;
      table.replace(source, {
        ...source,
        reuse: {
          ...source.reuse,
          lastUsed: at,
          usedBy: [...new Set([...usedBy, run.id])].slice(0, 3),
        },
      });
      markFiles(tx, file, { layer: source.id });
      return reuse.installed
        ? undefined
        : `Reused from ${source.run}, ${new Date(savedAt).toISOString()}`;
    }
    const existing = table
      .find({ step: attempt.step, state: "published" })
      .find(
        ({ reuse: saved }) =>
          saved?.project === run.project && saved.key === reuse.key && !saved.retired,
      );
    if (existing?.reuse)
      table.replace(existing, { ...existing, reuse: { ...existing.reuse, retired: true } });
    const layer = id<"file">().parse(execution);
    table.add({
      id: layer,
      run: run.id,
      step: attempt.step,
      execution,
      state: "published",
      at,
      reuse: {
        key: reuse.key,
        bytes: reuse.bytes,
        project: run.project,
        pipeline: run.pipeline,
        savedAt: at,
        lastUsed: at,
        usedBy: [run.id],
      },
    });
    markFiles(tx, file, { layer });
  }

  async function publish(step: Step, task: Task, tries: number) {
    const { run, attempt } = step;
    const definition = run.facts.compiled.steps.find(
      (entry) => entry.step.id === attempt.step,
    )?.step;
    if (
      run.trust === "untrusted" ||
      definition?.type !== "script" ||
      !definition.reuse ||
      attempt.state === "failed" ||
      attempt.failedAfterPublish ||
      !step.execution
    ) {
      return publishFiles(step, task, tries);
    }
    const key = `${run.project}/${attempt.step}`;
    const previous = reusePublications.get(key);
    const save = async () => {
      if (!life.over) await publishFiles(step, task, tries, true);
    };
    const publishing = (previous ?? Promise.resolve()).then(save, save);
    reusePublications.set(key, publishing);
    try {
      await publishing;
    } finally {
      if (reusePublications.get(key) === publishing) reusePublications.delete(key);
    }
  }

  function recordPublishedChanges(
    tx: Tx,
    run: Row<"runs">,
    attempt: Attempt,
    execution: ExecutionId,
    mask?: Mask,
    output?: string,
  ) {
    if (!tx.table("idea_runs").get(run.id)) return;
    const current = tx
      .table("runs")
      .get(run.id)
      ?.facts.attempts.find(({ id }) => id === attempt.id);
    if (current?.publication !== "publishing") return;
    if (run.trust === "untrusted") return;
    const refs =
      mask && output
        ? [...outputAddresses(output)].map((text) => publicChange(tx, mask, text))
        : [];
    const artifacts = tx.table("artifacts");
    for (const file of artifacts.find({ run: run.id, execution })) {
      if (file.removedAt !== undefined) continue;
      artifacts.replace(file, { ...file, published: true });
      refs.push(file.changeRef);
    }
    savePublishedChanges(tx, run.id, refs);
  }

  async function publishFiles(
    { run, attempt, execution }: Step,
    task: Task,
    tries: number,
    reusable = false,
  ) {
    if (attempt.publication !== "publishing") return task.done();
    if (!execution)
      return task.done(
        (tx) =>
          void apply(tx, clock, run.id, {
            is: "publish_failed",
            attempt: attempt.id,
            reason: "The step's files are missing.",
          }),
      );
    if (!execution.logOver) return task.again(SOON);
    const file = attempt.publicationFile;
    const epoch = { owner: `${run.id}/${attempt.step}`, epoch: attempt.epoch };
    const candidates =
      reusable && file ? store.change((tx) => pinReuse(tx, run, attempt, execution.id)) : undefined;
    const moved = !file
      ? undefined
      : candidates
        ? await backend.publish(execution.id, file, epoch, candidates)
        : await backend.publish(execution.id, file, epoch);
    if (
      moved?.ok === false &&
      moved.problems.some(({ code }) => code === "unavailable") &&
      tries < 3
    )
      return task.again(5_000);
    reached("server.published");
    if (attempt.state === "failed") {
      task.done((tx) => {
        if (!moved?.ok)
          return void apply(tx, clock, run.id, {
            is: "publish_failed",
            attempt: attempt.id,
            reason: "The step's files can't be saved.",
          });
        markFiles(tx, file, {
          state: "published",
          hash: moved.value.hash,
          lower: moved.value.lower,
        });
        recordPublishedChanges(tx, run, attempt, execution.id);
        apply(tx, clock, run.id, { is: "saved", attempt: attempt.id, output: "", files: file });
      });
      reached("server.result_saved");
      return;
    }
    const result = moved?.ok === false ? moved : await backend.collect(execution.id);
    const mask = store.read((tx) => maskFor(tx, ports.vault, run.id));
    task.done((tx) => {
      if (mask === HIDE_ALL)
        return void apply(tx, clock, run.id, {
          is: "publish_failed",
          attempt: attempt.id,
          reason: UNREADABLE,
        });
      if (!result.ok)
        return void apply(tx, clock, run.id, {
          is: "publish_failed",
          attempt: attempt.id,
          reason: mask.text(result.problems[0]?.text ?? "The files can't be saved."),
        });
      markFiles(tx, file, {
        state: "published",
        ...(moved?.ok && { hash: moved.value.hash, lower: moved.value.lower }),
      });
      const reuse = moved?.ok && moved.value.reuse;
      const note =
        file && reusable && reuse
          ? recordReuse(tx, run, attempt, file, execution.id, reuse)
          : undefined;
      const output = attempt.agent ? (attempt.output ?? "") : mask.text(result.value.output);
      recordPublishedChanges(
        tx,
        run,
        attempt,
        execution.id,
        mask,
        attempt.agent ? attempt.output : result.value.output,
      );
      apply(tx, clock, run.id, {
        is: "saved",
        attempt: attempt.id,
        output,
        ...(file && { files: file }),
        ...(moved?.ok && moved.value.changedPaths && { changedPaths: moved.value.changedPaths }),
        ...(note && { note }),
      });
      const updated = tx.table("runs").get(run.id);
      if (updated) syncPins(tx, updated);
    });
    reached("server.result_saved");
  }

  async function takeBack({ run, attempt, execution }: Step, task: Task) {
    if (attempt.publication !== "taking_back") return task.done();
    const file = attempt.publicationFile;
    const back = file && execution ? await backend.take_back(file, execution.id) : undefined;
    // Until the files are back nothing can go on with them.
    if (
      back?.ok === false &&
      !(attempt.state === "failed" && back.problems[0]?.code === "not_found")
    )
      throw new Error("the files can't be taken back");
    task.done((tx) => {
      markFiles(tx, file, { state: "taken_back" });
      apply(tx, clock, run.id, {
        is: "not_saved",
        attempt: attempt.id,
        reason: attempt.reason ?? "The files can't be saved.",
      });
    });
  }

  /**
   * Container and network go at once, the step's own files only when Resume can't need them any
   * more. `release_files` comes back here.
   */
  async function cleanUp({ run, attempt, execution }: Step, task: Task) {
    const wanted =
      !attempt.filesReleased &&
      (attempt.resumeUntil !== undefined ||
        run.facts.attempts.some((entry) => entry.resumeFrom === attempt.id));
    if (run.facts.spaceReleasedAt === undefined || wanted)
      return cleanExecution({ run, attempt, execution }, task, wanted);
    if (isBackupHoldActive()) return task.again(SOON);
    const release = beginRetentionHold();
    try {
      await cleanExecution({ run, attempt, execution }, task, wanted);
    } finally {
      release();
    }
  }

  async function cleanExecution({ run, attempt, execution }: Step, task: Task, wanted: boolean) {
    if (attempt.agent) return cleanUpAgent({ run, attempt, execution }, task, wanted);
    if (!execution || execution.filesGone || (execution.cleaned && wanted)) return task.done();
    if (
      !wanted &&
      run.facts.spaceReleasedAt !== undefined &&
      store.read((tx) => isPinned(tx, execution.id))
    )
      return task.again(RECONCILE);
    const disposition = attempt.state === "replaced" ? "dropped" : "saved";
    if (execution.facts || execution.stopReason) {
      if (!execution.logOver) return task.again(SOON);
      if (!(await checkRenewedTools(ports, execution))) return task.again(SOON);
      await backend.cleanup(execution.id, disposition, wanted ? "files" : "nothing");
    }
    task.done((tx) => {
      mark(tx, execution.id, {
        cleaned: true,
        filesGone: !wanted,
        disposition,
        slotAt: undefined,
        waitReason: undefined,
      });
      const updated = tx.table("runs").get(run.id);
      if (updated) syncPins(tx, updated);
    });
  }

  /**
   * An agent step has an execution for each time it went on. The newest has the files and the
   * conversation, the ones before are used up.
   */
  async function cleanUpAgent({ run, attempt }: Step, task: Task, wanted: boolean) {
    const goesOn = ["pending", "starting", "running", "waiting_input", "collecting"].includes(
      attempt.state,
    );
    const { rows, newest } = store.read((tx) => ({
      rows: tx.table("executions").find({ attempt: attempt.id, logOver: true }),
      newest: lastThatRan(tx, attempt.id)?.id,
    }));
    const disposition = attempt.state === "replaced" ? "dropped" : "saved";
    const done: { id: ExecutionId; keep: boolean }[] = [];
    let pinned = false;
    for (const row of rows.sort((a, b) => b.generation - a.generation)) {
      const keep = row.id === newest && (wanted || goesOn);
      if (row.filesGone || (row.cleaned && keep)) continue;
      if (
        !keep &&
        run.facts.spaceReleasedAt !== undefined &&
        store.read((tx) => isPinned(tx, row.id))
      ) {
        pinned = true;
        continue;
      }
      if (row.facts || row.stopReason) {
        if (!(await checkRenewedTools(ports, row))) return task.again(SOON);
        await backend.cleanup(row.id, disposition, keep ? "files" : "nothing");
      }
      done.push({ id: row.id, keep });
    }
    const save = (tx: Tx) => {
      for (const { id, keep } of done)
        mark(tx, id, { cleaned: true, filesGone: !keep, disposition });
      if (run.facts.spaceReleasedAt !== undefined) {
        const updated = tx.table("runs").get(run.id);
        if (updated) syncPins(tx, updated);
      }
    };
    if (pinned) task.again(RECONCILE, save);
    else task.done(save);
  }

  const checkOutput = (run: Row<"runs">, attempt: Attempt, text: string) => {
    const step = run.facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
    return step?.type === "agent" && step.output_schema
      ? outputFits(text, step.output_schema)
      : ok(null);
  };

  /** Whether the agent still waits for exactly this. */
  function isWanted({ agent }: Attempt, command: AgentCommand): boolean {
    if (agent?.box !== "ready") return false;
    return command.do === "decide"
      ? agent.waits.some((wait) => wait.ask === command.ask && wait.decision?.until !== undefined)
      : agent.command?.wire.id === command.id;
  }

  async function agentWork(job: AgentWork, { run, attempt }: Step, task: Task) {
    const tell = (
      tx: Tx,
      event: Extract<AgentEvent, { is: "command_refused" | "output_checked" }>,
    ) =>
      void apply(tx, clock, run.id, {
        is: "agent",
        attempt: attempt.id,
        launchVersion: job.launchVersion,
        event,
      });
    if (job.do === "agent_time")
      return task.done((tx) => {
        apply(tx, clock, run.id, { is: "agent", attempt: attempt.id, event: { is: "time" } });
        // A step that is over doesn't expire any more, but nobody may answer its questions either.
        for (const ask of tx.table("asks").find({ attempt: attempt.id, state: "open" }))
          if (ask.until !== undefined && ask.until <= clock.now())
            all().inbox.close(tx, ask.id, "expired");
      });
    if (job.do === "agent_check_output")
      return task.done((tx) =>
        tell(tx, {
          is: "output_checked",
          turn: job.turn,
          valid: checkOutput(run, attempt, job.text).ok,
        }),
      );
    const execution = store.read(
      (tx) =>
        tx
          .table("executions")
          .find({ attempt: attempt.id, launchVersion: job.launchVersion }, { limit: 1 })[0],
    );
    if (!execution || attempt.launchVersion !== job.launchVersion || attempt.quiet)
      return task.done();
    if (job.do === "agent_stop") {
      // Noted first, so that its end isn't taken for something that went wrong.
      store.change((tx) =>
        mark(tx, execution.id, { stopReason: "stopped", waitReason: undefined }),
      );
      await backend.stop(execution.id, "stopped");
      task.done();
      return void follow(execution.id);
    }
    // It is told to stop, so it can't take anything any more. What is due goes to the next one.
    if (job.do !== "agent_command" || execution.stopReason || !isWanted(attempt, job.command))
      return task.done();
    const wire = job.command;
    const answer =
      all().system.locked() === undefined ? await all().agents.send(execution.id, wire) : undefined;
    if (!answer) return task.again(SOON);
    const { command } = job;
    task.done((tx) => {
      // A decision that came too late wasn't taken: its time limit goes on until the shim says that
      // the request is over.
      if (command.do === "decide") {
        if (answer.done)
          apply(tx, clock, run.id, {
            is: "agent",
            attempt: attempt.id,
            event: { is: "decision_taken", ask: command.ask },
          });
      } else if (!answer.done && answer.why !== "no_picture" && answer.why !== "no_secret")
        tell(tx, { is: "command_refused", id: command.id, why: answer.why });
    });
  }

  const steps: {
    [J in StepJob]: (step: Step, task: Task, launchVersion?: number) => Promise<void> | void;
  } = {
    launch,
    stop,
    raise_epoch: raiseEpoch,
    collect,
    take_back: takeBack,
    cleanup: cleanUp,
    release_files: cleanUp,
  };

  async function selectModel(
    runId: Row<"runs">["id"],
    job: Extract<RunJob, { do: "pick_model" }>,
    key: string,
    task: Task,
  ) {
    const pending = (tx: ReadTx) => {
      const run = tx.table("runs").get(runId);
      if (!run || run.facts.wantStop || run.queueState === "waiting") return;
      const attempt = run.facts.attempts.find(({ id }) => id === job.attempt);
      if (
        !attempt ||
        attempt.held ||
        attempt.modelPickAt !== job.at ||
        (attempt.state !== "pending" && attempt.state !== "waiting_input")
      )
        return;
      if (run.facts.attempts.findLast(({ step }) => step === attempt.step)?.id !== attempt.id)
        return;
      const step = run.facts.compiled.steps.find(({ step }) => step.id === attempt.step)?.step;
      if (step?.type === "agent" && step.pick_from) return { run, attempt, step };
    };
    const current = store.read(pending);
    if (!current) return task.done();
    const allowed = () =>
      !life.over && life.ready && all().system.locked() === undefined && !all().system.standby();
    if (!allowed() || current.run.facts.restart || current.run.facts.restarting)
      return task.again(SOON);
    await refreshPickUsage(
      ports,
      current.run,
      current.step,
      () => allowed() && !!store.read(pending),
      quotaLogins(current.run, current.step.id, clock.now()),
    );
    if (!allowed()) return task.again(SOON);
    task.done((tx) => {
      const fresh = pending(tx);
      if (!fresh) return;
      const { run, step, attempt } = fresh;
      const pick = pickForAttempt(tx, run, step, ports.agents, clock.now());
      apply(tx, clock, run.id, { is: "model_picked", attempt: attempt.id, at: job.at, pick });
      if (pending(tx)) tx.jobs.add({ key, run: run.id, notBefore: clock.now() + SOON, job });
    });
  }

  const telegramSending = new Set<string>();
  async function selectAfterQuota(
    runId: Row<"runs">["id"],
    job: Extract<RunJob, { do: "quota_pick" }>,
    task: Task,
  ) {
    const pending = (tx: ReadTx) => {
      const run = tx.table("runs").get(runId);
      if (!run || run.facts.wantStop || run.queueState === "waiting") return;
      const attempt = run.facts.attempts.find(({ id }) => id === job.attempt);
      if (
        !attempt?.quotaReached ||
        attempt.quotaReached.offer ||
        !canChangeModel(run.facts, attempt) ||
        attempt.launchVersion !== job.launchVersion ||
        attempt.quotaReached.until <= clock.now()
      )
        return;
      const step = run.facts.compiled.steps.find(({ step }) => step.id === attempt.step)?.step;
      if (
        step?.type === "agent" &&
        run.facts.attempts.findLast(({ step: id }) => id === step.id)?.id === attempt.id
      )
        return { run, attempt, step };
    };
    const current = store.read(pending);
    if (!current) return task.done();
    const allowed = () =>
      !life.over && life.ready && all().system.locked() === undefined && !all().system.standby();
    if (!allowed()) return task.again(SOON);
    if (automaticQuotaPick(current.run.facts, current.attempt, clock.now()))
      await refreshPickUsage(
        ports,
        current.run,
        current.step,
        () => allowed() && !!store.read(pending),
        quotaLogins(current.run, current.step.id, clock.now(), current.attempt),
      );
    if (!allowed()) return task.again(SOON);
    let switched = false;
    task.done((tx) => {
      const fresh = pending(tx);
      if (!fresh) return;
      const { run, attempt } = fresh;
      const {
        choices = [],
        nextReset,
        ...pick
      } = pickAfterQuota(tx, run, attempt, ports.agents, clock.now());
      apply(tx, clock, run.id, {
        is: "quota_choices",
        attempt: attempt.id,
        pick,
        choices,
        nextReset,
      });
      switched = !!tx
        .table("runs")
        .get(run.id)
        ?.facts.attempts.some(({ quotaFrom }) => quotaFrom === attempt.id);
    });
    if (switched) reached("server.quota_switch_saved");
  }

  async function perform({ run, job, key, tries }: Taken, task: Task): Promise<void> {
    switch (job.do) {
      case "learning_due":
        return learningDue(ports, all, job.project, job.at, task, life.ready);
      case "learn":
        return learn(job.session, task, () => !life.over && life.ready);
      case "stop_learning":
        await backend.stop(job.execution, "stopped");
        return task.done();
      case "explain_failure":
        return explain(
          job.execution,
          task,
          () =>
            !life.over &&
            life.ready &&
            all().system.locked() === undefined &&
            !all().system.standby(),
        );
      case "stop_explanation": {
        const checkout = store.read(
          (tx) => tx.table("executions").get(job.execution)?.explanation?.checkout,
        );
        await backend.stop(job.execution, "stopped");
        if (checkout) await backend.stop(checkout.execution, "stopped");
        return task.done();
      }
      case "webhook":
        return sendWebhook(ports, job, task);
      case "telegram_update":
        return handleTelegramUpdate(ports, all(), job.update, task);
      case "telegram_message": {
        if (telegramSending.has(job.message)) return task.again(TICK);
        telegramSending.add(job.message);
        try {
          return await sendTelegram(
            ports,
            job.message,
            task,
            () => life.over || all().system.locked() !== undefined,
            job.expire,
          );
        } finally {
          telegramSending.delete(job.message);
        }
      }
      case "chat_work": {
        if (!life.ready && all().system.locked() === undefined) return task.again(SOON);
        const wait = await all().chat.work(job.conversation, () => !life.over && life.ready);
        return wait === undefined ? task.done() : task.again(wait);
      }
      case "chat_files":
        return (await all().chat.tidyFiles()) ? task.done() : task.again(SOON);
      case "push":
        return sendPush(ports, job.batch, task);
      case "quota_pick":
        return run ? selectAfterQuota(run, job, task) : task.done();
      case "pick_model":
        return run ? selectModel(run, job, key, task) : task.done();
      case "look_again":
        return task.done((tx) => run && void apply(tx, clock, run, { is: "time" }));
      case "expire_resume":
        return task.done(
          (tx) => run && void apply(tx, clock, run, { is: "resume_expired", attempt: job.attempt }),
        );
      case "publish": {
        const step = run && find(run, job.attempt);
        return step ? publish(step, task, tries) : task.done();
      }
      case "expire_approval":
        return task.done(
          (tx) =>
            run && void apply(tx, clock, run, { is: "approval_expired", attempt: job.attempt }),
        );
      case "agent_check_output":
      case "agent_command":
      case "agent_time":
      case "agent_stop": {
        const step = run && find(run, job.attempt);
        return step ? agentWork(job, step, task) : task.done();
      }
      // Done in the transaction of the event that brought them.
      case "agent_open":
      case "agent_close":
        return task.done();
      case "end_tool_check": {
        await backend.stop(job.execution, "stopped");
        const facts = await backend.inspect(job.execution);
        if (facts?.state === "running" || facts?.state === "possibly_started")
          return task.again(SOON);
        await backend.cleanup(job.execution, "dropped", "nothing");
        return task.done((tx) => {
          tx.table("settings").remove(toolImageCheckPrefix + job.execution);
          if (job.stopped) signInEnded(tx, clock.now(), job.stopped);
        });
      }
      case "tool_sign_in":
      case "tool_test": {
        const wait = await all().tools.perform(job.do, job.login);
        return wait === undefined ? task.done() : task.again(wait);
      }
      case "sign_in":
      case "ask_models":
      case "ask_usage":
      case "stop_usage":
      case "clean_login": {
        const wait = await all().agents.perform(job);
        return wait === undefined ? task.done() : task.again(wait);
      }
      // Jobs of other modules. Each may be repeated, and throws if it must be tried again.
      case "allow_tool_images":
      case "prepare_image":
      case "lock_runner":
      case "cleanup_check":
      case "delete_check_file":
        await theirs(job);
        return task.done();
      case "check_start":
        await all().starts.check(job.start);
        return task.done();
      case "block_secret":
        await backend.block({ secret: job.secret, version: job.version });
        for (const id of job.executions) {
          await backend.stop(id, "stopped");
          void follow(id);
        }
        return task.done();
      case "setup_webhook": {
        if (all().system.locked() || all().system.standby()) return task.again(RECONCILE);
        if (installingHooks.has(job.trigger)) return task.again(TICK);
        installingHooks.add(job.trigger);
        try {
          await syncHook(ports, job.trigger, task, tries);
        } finally {
          installingHooks.delete(job.trigger);
        }
        return;
      }
      case "github_dispatch":
        if (all().system.locked() !== undefined) return task.again(RECONCILE);
        try {
          await all().triggers.dispatchGitHub(job.start);
        } catch {
          throw new Error("The repository event could not be dispatched.");
        }
        return task.done();
      case "github_expire":
        all().triggers.expireGitHub(job.start);
        return task.done();
      case "run_dispatch":
        if (all().system.locked() !== undefined) return task.again(RECONCILE);
        dispatchRun(ports, all(), job.start);
        return task.done();
      case "http_dispatch":
        if (all().system.locked() !== undefined) return task.again(RECONCILE);
        all().triggers.dispatchHttp(job.start);
        return task.done();
      case "http_expire":
        all().triggers.expireHttp(job.start);
        return task.done();
      case "schedule_due":
        if (all().system.locked() !== undefined) return task.again(RECONCILE);
        all().triggers.due(clock.now(), job.trigger);
        return task.done();
      case "tidy_up": {
        if (all().system.locked() !== undefined) return task.again(RECONCILE);
        const cleanup = job.spaceCleanup;
        if (cleanup) {
          if (isBackupHoldActive()) return task.again(SOON);
          const pending = store.read((tx) =>
            cleanup.some(({ executions }) =>
              executions.some((id) => {
                const row = tx.table("executions").get(id);
                return row && !row.filesGone && !isPinned(tx, id);
              }),
            ),
          );
          if (pending) return task.again(SOON);
          const files = new Set(cleanup.flatMap(({ generations }) => generations));
          if (files.size) await tidyUp(ports, files);
          return task.done((tx) => {
            const table = tx.table("runs");
            const at = clock.now();
            for (const { run: id, generations, executions } of cleanup) {
              const run = table.get(id);
              if (!run || run.spaceFreedAt !== undefined || run.spaceCleanupEnded) continue;
              const deleted =
                generations.some(
                  (file) => tx.table("generations").get(file)?.state === "removed",
                ) ||
                executions.some((execution) => tx.table("executions").get(execution)?.filesGone);
              table.replace(
                run,
                deleted ? { ...run, spaceFreedAt: at } : { ...run, spaceCleanupEnded: true },
              );
              tx.events.add({
                at,
                about: { run: id, project: run.project },
                is: "run",
                data: null,
              });
            }
          });
        }
        await tidyUp(ports);
        return task.done((tx) => {
          ageKnowledge(tx, clock);
          tx.jobs.add({ key: "tidy_up", notBefore: clock.now() + DAY_MS, job: { do: "tidy_up" } });
        });
      }
      default: {
        const step = run && find(run, job.attempt);
        return step
          ? steps[job.do](step, task, "launchVersion" in job ? job.launchVersion : undefined)
          : task.done();
      }
    }
  }

  /**
   * Tells the runner every Stop and new round that it hasn't confirmed. Their jobs note the answer.
   */
  async function sendFences() {
    for (const row of store.read((tx) => tx.table("executions").find({ logOver: false }))) {
      if (row.explanation && (row.stopReason || row.explanation.result))
        await backend.stop(row.id, "explanation ended");
    }
    for (const run of store.read(unfinishedRuns)) {
      for (const attempt of run.facts.attempts) {
        if (attempt.epochConfirmed === false) await endOldRounds({ run, attempt });
        const execution =
          attempt.stopRequested && !attempt.stopConfirmed && !attempt.quiet
            ? find(run.id, attempt.id)?.execution
            : undefined;
        if (execution) await backend.stop(execution.id, "stopped");
        if (attempt.quiet || !attempt.agent) continue;
        const ofAgent = find(run.id, attempt.id)?.execution;
        if (ofAgent && (ofAgent.stopReason || attempt.agent.ending || attempt.agent.interrupting))
          await backend.stop(ofAgent.id, "stopped");
      }
    }
  }

  /**
   * Once after a start: no kept log may know more lines than the database, whatever became of its
   * step.
   */
  async function compareAllLogs(): Promise<void> {
    if (compared) return;
    const numbers = await ports.logs.numbers();
    // The rows are read after the numbers, so a line that is saved meanwhile is no difference.
    const older =
      numbers.ok &&
      store.read((tx) =>
        [...numbers.value].some(
          ([id, number]) => number > (tx.table("executions").get(id)?.position ?? -1),
        ),
      );
    // biome-ignore format: tests/crash look for this exact text
    if (!numbers.ok || older) await all().system.lock(numbers.ok ? "The database is older than the log." : (numbers.problems[0]?.text ?? "A log is damaged."));
    compared = true;
  }

  /** From before the first request on, so that no lost connection is missed. */
  function listen() {
    notConnected ??= backend.connected((now) => {
      if (now) void reconcile();
      else {
        life.connection++;
        life.ready = false;
        if (!life.over) all().chat.runnerLost();
      }
    });
  }

  async function tidySkills() {
    if (
      tidyingSkills ||
      !ports.agents ||
      !store.read((tx) => tx.table("settings").get(SHARED_SKILLS_USED))
    )
      return;
    tidyingSkills = true;
    try {
      const active = store.change((tx) => {
        const executions = activeSharedExecutions(tx);
        const skills = executions.flatMap(({ skills }) => (skills?.entries.length ? [skills] : []));
        pruneSkillRevisions(tx, skills);
        return [
          ...skills.map(({ hash }) => hash),
          ...executions.flatMap(({ memories }) => (memories ? [memories.hash] : [])),
        ];
      });
      // The runner also keeps sets in use by containers and launches admitted meanwhile.
      await backend.tidy_skills([...new Set(active)]);
      all().system.problem("shared_skills", undefined);
    } catch {
      if (!life.over)
        all().system.problem(
          "shared_skills",
          "Could not remove old shared skill copies. Runvo will try again.",
        );
    } finally {
      tidyingSkills = false;
    }
  }

  async function reconcile(): Promise<void> {
    if (life.over) return;
    listen();
    const { connection } = life;
    const open: ExecutionId[] = [];
    try {
      await compareAllLogs();
      const usage = await backend.usage();
      all().system.problem(
        "disk",
        usage.disk ? "The disk is nearly full. No new steps start until there is room." : undefined,
      );
      if (usage.locked !== undefined) {
        await all().system.lock(usage.locked);
        return;
      }
      if (usage.protocolVersion !== RUNNER_PROTOCOL_VERSION) {
        all().system.problem(
          "runner_version",
          "The parts of Runvo have different versions. Run ./setup, then ./start.",
        );
        if (life.connection === connection) life.ready = false;
        return;
      }
      all().system.problem("runner_version", undefined);
      if (!(await all().system.ensureLiveClaim())) {
        if (life.connection === connection) life.ready = false;
        return;
      }
      const rows = store
        .read((tx) => tx.table("executions").find({ logOver: false }))
        .filter((row) => !row.explanation && (row.facts || row.stopReason));
      for (const row of rows) if (follows(row.id) || (await openLog(row))) open.push(row.id);
      const locked = all().system.locked();
      if (locked !== undefined) await backend.lock(locked);
      await sendFences();
      await all().chat.fences();
      if (!life.ready) await sendAllowedImages({ store, backend });
      // What was told on an earlier connection says nothing about this one.
      if (life.connection === connection) life.ready = true;
      // Freed slots do this by themselves; this is for a limit that was raised.
      store.change(startWaiting);
      // Catch up schedules after downtime or clock changes, yielding between schedules.
      if (all().system.locked() === undefined) {
        const ids = store.read((tx) =>
          tx
            .table("triggers")
            .find({ kind: "schedule", on: true })
            .filter((row) => row.removedAt === undefined && row.nextAt !== undefined)
            .map((row) => row.id),
        );
        for (let i = 0; i < ids.length; i++) {
          if (i > 0) await new Promise<void>((done) => setTimeout(done, 0));
          all().triggers.due(clock.now(), ids[i]);
        }
      }
    } catch {
      // The runner can't be reached. Nothing changes and nothing starts until it is back.
      if (life.connection === connection) life.ready = false;
    }
    for (const id of open) void follow(id);
    if (life.ready && all().system.locked() === undefined) await tidySkills();
  }

  function work() {
    type Running = { taken: Taken; settled: boolean; next?: Taken };
    const running = new Map<string, Running>();
    const waiting: (() => void)[] = [];
    let places = PLACES;
    let nextTick = () => {};
    let nextReconcile = () => {};

    async function start(taken: Taken) {
      const mine: Running = { taken, settled: false };
      running.set(taken.id, mine);
      const end = (work: (tx: Tx) => void) => {
        if (life.over || mine.settled) return;
        store.change(work);
        mine.settled = true;
      };
      const task: Task = {
        done: (work) => end((tx) => void (tx.jobs.done(taken.id, taken.lease) && work?.(tx))),
        again: (milliseconds, work) =>
          end(
            (tx) =>
              void (tx.jobs.again(taken.id, taken.lease, clock.now() + milliseconds) && work?.(tx)),
          ),
      };
      let needsPlace = false;
      try {
        const { job } = taken;
        const stoppingCheck =
          job.do === "check_start" &&
          store.read((tx) => tx.table("start_requests").get(job.start)?.checkStopping);
        needsPlace = !AT_ONCE.includes(job.do) && !stoppingCheck;
        if (needsPlace && places === 0) await new Promise<void>((done) => waiting.push(done));
        else if (needsPlace) places--;
        if (!life.over) await perform(taken, task);
      } catch (error) {
        // Most often the runner is away for a moment. The job stays until it works.
        if (taken.tries === 5)
          console.error(
            `The job ${taken.job.do} doesn't work yet: ${error instanceof Error ? error.message : "unknown"}`,
          );
        try {
          task.again(Math.min(15_000, 250 * 2 ** taken.tries));
        } catch {
          // Not even this can be saved. The lease ends, and then the job is taken again.
        }
      }
      const next = needsPlace ? waiting.shift() : undefined;
      if (next) next();
      else if (needsPlace) places++;
      running.delete(taken.id);
      if (mine.next && !life.over) void start(mine.next);
      tick();
    }

    function take() {
      try {
        return store.change((tx) => tx.jobs.take(clock.now(), LEASE_SECONDS));
      } catch {
        // The database can't be written just now, for example on a full disk. The next tick tries
        // again.
        return undefined;
      }
    }

    function tick() {
      nextTick();
      if (life.over) return;
      nextTick = clock.after(TICK, tick);
      // Every due job is taken, also those that then wait here for a place.
      for (;;) {
        const taken = take();
        if (!taken) return;
        const mine = running.get(taken.id);
        if (!mine) void start(taken);
        // A requeued job may be taken before its previous invocation returns.
        else if (mine.settled) mine.next = taken;
        // A job still working can finish with the renewed lease.
        else mine.taken.lease = taken.lease;
      }
    }

    async function compare() {
      nextReconcile();
      if (life.over) return;
      nextReconcile = clock.after(RECONCILE, () => void compare());
      await reconcile();
    }

    const notSaved = store.saved(tick);
    try {
      store.change((tx) => {
        stopLearning(tx, clock, "Learning was interrupted by a restart.");
        tx.jobs.add({ key: "tidy_up", job: { do: "tidy_up" } });
      });
    } catch {
      // A full disk or crash at start must not stop the worker loop; the next start adds it.
    }
    listen();
    nextReconcile = clock.after(RECONCILE, () => void compare());
    tick();
    return {
      /**
       * Doesn't wait for the runner: what isn't saved yet is simply done again after the next
       * start.
       */
      async stop() {
        life.over = true;
        all().agents.close();
        nextTick();
        nextReconcile();
        notSaved();
        notConnected?.();
      },
    };
  }
  return { reconcile, work };
}
