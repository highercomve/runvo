import { requestsFull } from "../knowledge";
import {
  type AgentCommand,
  type AgentEvent,
  type AgentFacts,
  type AgentHistory,
  type AgentJob,
  type AgentMessage,
  type AgentRules,
  type AgentSettings,
  type AgentSpoolEvent,
  type AgentUse,
  type AskId,
  type Given,
  id,
  type Wait,
} from "../types";

import { sessionTurn } from "./session";

export { sessionTurn } from "./session";

const minute = 60_000;
const HUMAN_WAIT_GRACE = 10 * minute;
const retryMinutes = [1, 5, 15, 30, 60];
const quotaWaitLimit = 4;
const askId = id<"ask">();
const CALLS = 500;
/** Of a step that names none. */
export const STEP_TIMEOUT = "2h";
/** Characters of the record that a new conversation gets instead of the old one. */
const RECORD = 200_000;
/** And of one result or text in it, so that a huge one leaves room for others. */
const RECORD_TEXT = 20_000;
/** An unloadable conversation is tried so often. */
const LOADS = 2;
type Change = { facts: AgentFacts; jobs: AgentJob[]; given: Given; settings: AgentSettings };
type TurnEnd = Extract<AgentSpoolEvent, { is: "turn_ended" }>;

export function agentText(
  kind:
    | "continue"
    | "warning"
    | "closed"
    | "expired"
    | "question_sent"
    | "permission_pending"
    | "work_limit"
    | "finish"
    | "output"
    | "correct_output",
  calls: string[] = [],
): string {
  switch (kind) {
    case "continue":
      return calls.length
        ? `Continue. These may or may not have taken effect. Check their real state before you repeat them.\n${calls.join("\n")}`
        : "Continue.";
    case "warning":
      return "Continue. What you allowed may have run: check first.";
    case "closed":
      return "What you had asked was closed without an answer. Ask again if you still need it.";
    case "expired":
      return "No answer in time. Decide yourself.";
    case "question_sent":
      return "Your question was sent. Finish what you can, then end your turn. The answer will come as the next message.";
    case "permission_pending":
      return "Not decided yet. End your turn";
    case "work_limit":
      return "The agent reached its work limit.";
    case "finish":
      return "Finish the step or write to the agent.";
    case "output":
      return `End with JSON only, without any other text. It must match this schema:\n${calls.join("\n")}`;
    case "correct_output":
      return "Return JSON that matches the output schema.";
  }
}

const empty = (): AgentFacts => ({
  box: "off",
  spool: 0,
  turn: 0,
  active: false,
  messages: [],
  waits: [],
  requests: [],
  inDoubt: [],
  goingOn: 0,
});

const due = (facts: AgentFacts) => facts.messages.filter((message) => message.state === "due");

const message = (given: Given, kind: AgentMessage["kind"], text: string): AgentMessage => ({
  id: given.newId(),
  kind,
  text,
  state: "due",
});

function add(
  { facts, given }: Change,
  kind: AgentMessage["kind"],
  text: string,
  about?: string,
  ask?: AskId,
) {
  facts.messages.push({
    ...message(given, kind, text),
    ...(about && { about }),
    ...(ask && { ask }),
  });
}

const humanWait = (wait: Wait) => wait.for === "question" || wait.for === "finish";

export function agentRequests(facts: AgentFacts | undefined) {
  if (!facts) return { open: 0, all: 0 };
  const open = facts.waits.filter(
    (item) =>
      item.for === "question" ||
      (item.for === "permission" && (!item.ask || facts.requests.includes(item.ask))),
  ).length;
  return { open, all: facts.requests.length };
}

function checkpointDeadline({ facts, jobs }: Change, at: number) {
  const deadline = at + HUMAN_WAIT_GRACE;
  if (facts.checkpointAt !== undefined && facts.checkpointAt >= deadline) return;
  facts.checkpointAt = deadline;
  jobs.push({ do: "agent_time", at: deadline });
}

function open(
  change: Change,
  wait: Omit<Wait, "until"> & { ask: NonNullable<Wait["ask"]> },
  at = change.given.now,
) {
  const { facts, jobs, given, settings } = change;
  if (wait.for === "work_limit" && given.nobodyToAsk) {
    end(change, {
      state: "failed",
      reason: `Used all ${facts.allowedCalls ?? settings.callLimit ?? CALLS} tool calls. Nobody can allow more.`,
    });
    return;
  }
  const item = { ...wait, until: given.now + settings.waitMs };
  facts.waits.push(item);
  if (humanWait(item) && !facts.ending) checkpointDeadline(change, at);
  if (!facts.ending)
    jobs.push({ do: "agent_open", wait: item }, { do: "agent_time", at: item.until });
}

function close(
  { facts, jobs }: Change,
  wait: Wait,
  outcome: Extract<AgentJob, { do: "agent_close" }>["outcome"],
) {
  facts.waits = facts.waits.filter((item) => item !== wait);
  if (wait.ask && !wait.decision) jobs.push({ do: "agent_close", ask: wait.ask, outcome });
}

function end({ facts, jobs }: Change, ending: NonNullable<AgentFacts["ending"]>) {
  if (facts.ending && ending.state !== "replaced") return;
  facts.ending = ending;
  if (facts.box !== "off") jobs.push({ do: "agent_stop" });
}

function retry(change: Change, reason: string, couldntCheck = false) {
  const { facts, given, jobs } = change;
  if (facts.tryAt !== undefined || facts.ending) return;
  const checks = facts.checkRetries ?? 0;
  const delay = couldntCheck
    ? checks < 2 && !facts.inDoubt.length
      ? retryMinutes[checks]
      : undefined
    : retryMinutes[facts.goingOn];
  if (delay === undefined) {
    end(change, {
      state: "failed",
      reason,
      ...(couldntCheck ? { couldntCheck: true } : { retry: true }),
    });
    return;
  }
  if (couldntCheck) {
    facts.checkRetries = checks + 1;
    facts.checkReason = reason;
  } else facts.goingOn++;
  facts.tryAt = given.now + delay * minute;
  jobs.push({ do: "agent_time", at: facts.tryAt });
}

export const quotaDelay = (count: number) => Math.min(5 * 2 ** count, 6 * 60) * minute;
const quotaQuestion = (wait: Wait) => wait.for === "quota" && wait.ask !== undefined;

function startQuota({ facts, jobs, settings }: Change, count: number, at: number) {
  const deadline = at + settings.waitMs;
  facts.quota = { count, deadline };
  jobs.push({ do: "agent_time", at: deadline });
  return deadline;
}

function waitForQuota(change: Change, event: TurnEnd) {
  const { facts, given, jobs } = change;
  const count = facts.quota?.count ?? 0;
  const deadline = facts.quota?.deadline ?? startQuota(change, count, event.at || given.now);
  if (expireQuota(change)) return;
  if (facts.waits.some(quotaQuestion)) {
    if (event.until !== undefined)
      facts.waits = facts.waits.map((wait) =>
        quotaQuestion(wait) ? { ...wait, resetAt: event.until } : wait,
      );
    return;
  }
  if (count >= quotaWaitLimit) {
    facts.waits = facts.waits.filter((wait) => wait.for !== "quota");
    delete facts.tryAt;
    const wait = {
      for: "quota" as const,
      ask: askId.parse(given.newId()),
      until: deadline,
      resetAt: event.until,
      text: "The usage limit was reached 5 times without a finished turn.",
      choices: ["Try again", "Stop"],
    };
    facts.waits.push(wait);
    jobs.push({ do: "agent_open", wait });
    return;
  }
  const until = Math.max(event.until ?? given.now, given.now + quotaDelay(count));
  facts.quota = { deadline, count: count + 1 };
  facts.waits.push({ for: "quota", until, text: event.reason ?? "" });
  jobs.push({ do: "agent_time", at: until });
}

function expireQuota(change: Change) {
  const { facts } = change;
  if (
    facts.ending ||
    facts.result ||
    facts.quota?.deadline === undefined ||
    change.given.now < facts.quota.deadline
  )
    return false;
  for (const wait of facts.waits.filter(quotaQuestion)) close(change, wait, "expired");
  end(change, { state: "failed", reason: "The usage limit wait expired." });
  return true;
}

/** Several answers may go in one message, so each names its question. */
const said = ({ text, about }: AgentMessage) =>
  about ? `You asked: ${about}\nAnswer: ${text}` : text;

function tell(change: Change, work: "message" | "checkpoint" | "finish", humanCheckpoint?: true) {
  const { facts, jobs, given, settings } = change;
  const id = given.newId();
  const items = work === "message" ? due(facts) : [];
  const wire: AgentCommand =
    work === "message"
      ? {
          id,
          do: "message",
          text: items.map(said).join("\n\n"),
          ...(items.some(({ kind }) => kind === "answer") && { ownerAnswer: true as const }),
          ...(facts.grant && { moreCalls: settings.callLimit ?? CALLS }),
        }
      : { id, do: work, turn: facts.turn };
  facts.command = {
    wire,
    messages: items.map((item) => item.id),
    ...(humanCheckpoint && { humanCheckpoint }),
  };
  if (work === "message") {
    facts.command.until = given.now + 5 * minute;
    jobs.push({ do: "agent_time", at: facts.command.until });
  }
  jobs.push({ do: "agent_command", command: wire });
}

/**
 * For a new conversation: what the old one was about. All calls come before any result, and the
 * newest before the older ones.
 */
function record(facts: AgentFacts, { items, missing }: AgentHistory): string {
  const known = facts.messages.filter((item) => item.state === "applied");
  const prompt = known.find((item) => item.kind === "prompt");
  const answers = known.filter((item) => item.kind === "answer");
  const doubts = [...(facts.doubtBefore ?? []), ...facts.inDoubt.map((item) => item.text)];
  const part = (title: string, lines: string[], between = "\n") =>
    lines.length ? [`${title}\n${lines.join(between)}`] : [];
  const parts = [
    "Your earlier conversation about this task can't be loaded. This is what is known about it. Check the real state before you repeat something.",
    ...part("The task:", prompt ? [prompt.text] : []),
    ...part("The owner wrote:", answers.map(said), "\n\n"),
    ...part("Nobody knows whether this took effect:", doubts),
    ...(missing ? ["Some of what you did is no longer known."] : []),
  ];
  let room = RECORD - parts.join("\n\n").length - 200;
  let isCut = false;
  const newest = items.map((item) => ({ ...item, shown: "" })).reverse();
  for (const item of newest) {
    if (!item.call) continue;
    const fits = item.call.length < room;
    if (fits) item.shown = item.call;
    else isCut = true;
    room = fits ? room - item.call.length - 1 : 0;
  }
  for (const item of newest) {
    if (!item.text) continue;
    const before = item.call ? "\n  Result: " : "You said: ";
    const most = Math.min(room - before.length - 2, RECORD_TEXT);
    if (item.text.length > most) isCut = true;
    if (most <= 0) break;
    const text = before + (item.text.length > most ? `${item.text.slice(0, most)}…` : item.text);
    item.shown += text;
    room -= text.length + 1;
  }
  const lines = newest.flatMap(({ shown }) => shown || []).reverse();
  return [
    ...parts,
    ...part(
      isCut
        ? "What you did last (older or long things are left out or shortened):"
        : "What you did:",
      lines,
    ),
  ].join("\n\n");
}

function warning(change: Change) {
  const { facts } = change;
  if (facts.warn) add(change, "warning", agentText("warning"));
  if (facts.closed) add(change, "closed", agentText("closed"));
  delete facts.warn;
  delete facts.closed;
}

/** What a new container may still use. */
export function agentLeft(
  { used, allowedCalls }: AgentFacts,
  {
    callLimit = CALLS,
    workMs = Number.POSITIVE_INFINITY,
  }: Pick<AgentSettings, "callLimit" | "workMs">,
): AgentUse {
  return {
    calls: (allowedCalls ?? callLimit) - (used?.calls ?? 0),
    milliseconds: workMs - (used?.milliseconds ?? 0),
  };
}

/** Before a new container: a limit that the old one used up counts as if it had happened there. */
function checkLeft(change: Change) {
  const { facts, given, settings } = change;
  if (facts.result || facts.waits.length || facts.tryAt !== undefined || !due(facts).length) return;
  const left = agentLeft(facts, settings);
  if (left.milliseconds <= 0) end(change, { state: "failed", reason: "timeout" });
  else if (left.calls <= 0 && !facts.grant)
    open(change, {
      for: "work_limit",
      ask: askId.parse(given.newId()),
      text: agentText("work_limit"),
    });
}

function waitForCheckpoint(change: Change, event: AgentEvent["is"]) {
  const { facts, given, jobs } = change;
  if (facts.waits.some((wait) => wait.for === "permission")) return;
  if (facts.waits.some((wait) => wait.for === "quota")) {
    tell(change, "checkpoint", true);
    return;
  }
  if (event === "checkpoint") {
    tell(change, "checkpoint");
    return;
  }
  if (facts.waits.some((wait) => wait.for === "work_limit")) {
    if (event === "time") tell(change, "checkpoint", true);
    else jobs.push({ do: "agent_time", at: given.now });
    return;
  }
  if (!facts.waits.every(humanWait)) return;
  if (facts.checkpointAt === undefined) checkpointDeadline(change, given.now);
  else if (facts.checkpointAt <= given.now) {
    if (event === "time") tell(change, "checkpoint", true);
    else jobs.push({ do: "agent_time", at: facts.checkpointAt });
  }
}

function calculate(change: Change, event: AgentEvent["is"]) {
  const { facts, given, settings } = change;
  if (facts.box === "off" && !facts.ending) checkLeft(change);
  if (facts.ending) {
    if (facts.box === "off" && facts.ending.state !== "lost") {
      for (const wait of facts.waits) {
        if (wait.for === "question") facts.closed = true;
        close(change, wait, "cancelled");
      }
    }
    return;
  }
  if (!facts.waits.some(humanWait)) delete facts.checkpointAt;
  if (
    facts.result ||
    facts.box !== "ready" ||
    facts.active ||
    facts.command ||
    facts.checkpointed ||
    facts.awaitTurn !== undefined ||
    facts.interrupting
  )
    return;
  if (facts.waits.length) {
    waitForCheckpoint(change, event);
    return;
  }
  if (facts.tryAt !== undefined) return;
  warning(change);
  if (due(facts).length) tell(change, "message");
  else if (settings.interactive && !facts.finishAllowed) {
    open(change, { for: "finish", ask: askId.parse(given.newId()), text: agentText("finish") });
    waitForCheckpoint(change, event);
  } else if (!settings.checkOutput || facts.outputCheck?.valid) tell(change, "finish");
  else if (facts.outputCheck === undefined) {
    facts.outputCheck = { turn: facts.turn, valid: false };
    change.jobs.push({ do: "agent_check_output", turn: facts.turn, text: facts.lastText ?? "" });
  }
}

function handed(facts: AgentFacts, turn: number, id?: string) {
  if (turn <= facts.turn) return;
  facts.turn = turn;
  facts.active = true;
  if (facts.sessionCheck)
    facts.sessionCheck = {
      ...facts.sessionCheck,
      turns: [
        ...facts.sessionCheck.turns,
        { ...(id !== undefined && { message: id }), ended: false },
      ],
    };
  delete facts.lastActivity;
  delete facts.lastTold;
  delete facts.outputCheck;
  if (facts.command?.wire.id !== id || !facts.command) return;
  const ids = facts.command.messages;
  facts.messages = facts.messages.map((item) =>
    ids.includes(item.id) ? { ...item, state: "handed" } : item,
  );
  if (facts.command.wire.do === "message" && facts.command.wire.moreCalls) {
    delete facts.grant;
    facts.allowedCalls = (facts.used?.calls ?? 0) + facts.command.wire.moreCalls;
  }
  delete facts.command;
}

function doubt(facts: AgentFacts, calls: string[], reason: string) {
  noSuccess(facts);
  facts.inDoubt.push(...calls.map((text) => ({ kind: "call" as const, text })), {
    kind: "turn",
    text: reason,
  });
  facts.messages = facts.messages.map((item) => {
    if (item.state !== "handed") return item;
    if (item.kind === "warning") facts.warn = true;
    if (item.kind === "closed") facts.closed = true;
    return { ...item, state: item.kind === "answer" ? "in_doubt" : "withdrawn" };
  });
}

/** After this a step that the owner had stopped can't count as complete any more. */
function noSuccess(facts: AgentFacts) {
  if (facts.ending?.state === "stopped") facts.ending = { ...facts.ending, force: true };
}

function cutOff(change: Change, reason: string, calls: string[]) {
  const { facts } = change;
  facts.active = false;
  facts.inDoubt.push(...calls.map((text) => ({ kind: "call" as const, text })));
  facts.messages = facts.messages.map((item) =>
    item.state === "handed" ? { ...item, state: "applied" } : item,
  );
  noSuccess(facts);
  end(change, { state: "failed", reason });
}

function turnEnded(change: Change, event: TurnEnd) {
  const { facts, given } = change;
  if (!facts.active || event.turn !== facts.turn) return;
  facts.active = false;
  const openCalls = event.calls.open.filter(
    (call) => !["search_knowledge", "read_knowledge", "ask_history"].includes(call),
  );
  const early = event.how !== "normal" && event.how !== "work_limit";
  const ownerAnswer = facts.messages.some(
    (item) => item.state === "handed" && item.kind === "answer",
  );
  if (facts.sessionCheck) facts.sessionCheck = sessionTurn(facts.sessionCheck, event, ownerAnswer);
  if (!facts.ending && facts.waits.some(humanWait))
    checkpointDeadline(change, event.at || given.now);
  facts.lastText = event.text ?? facts.lastText;
  if (event.used) {
    const { calls = 0, milliseconds = 0 } = facts.usedBefore ?? {};
    facts.used = {
      calls: calls + event.used.calls,
      milliseconds: milliseconds + event.used.milliseconds,
    };
  }
  if (event.how === "timeout") return cutOff(change, "timeout", event.calls.open);
  if (openCalls.length) {
    doubt(facts, openCalls, event.text || "The turn ended with a call still open.");
    end(change, { state: "lost", reason: "The agent's last turn is unclear." });
    return;
  }
  // Every call has its result, so what was allowed is over too.
  for (const wait of facts.waits.filter((item) => item.for === "permission"))
    close(change, wait, "cancelled");
  // The agent was given the answer, whatever it did with it. Only the owner may send it again.
  if (early && !event.calls.total && ownerAnswer) {
    const why = event.reason ?? "The agent could not go on.";
    doubt(facts, [], why);
    end(change, {
      state: "lost",
      reason: `The agent stopped right after it got your answer: ${why}`,
    });
    return;
  }
  facts.messages = facts.messages.map((item) =>
    item.state === "handed"
      ? { ...item, state: early && !event.calls.total ? "due" : "applied" }
      : item,
  );
  if (event.how === "normal") {
    facts.goingOn = 0;
    delete facts.quota;
    facts.waits = facts.waits.filter((wait) => wait.for !== "quota" || wait.ask);
    return;
  }
  if (event.how === "work_limit") {
    open(change, {
      for: "work_limit",
      ask: askId.parse(given.newId()),
      text: agentText("work_limit"),
    });
    return;
  }
  if (facts.ending) return;
  if (event.calls.total || !due(facts).length)
    add(
      change,
      event.calls.failed.length ? "call_warning" : "continue",
      agentText("continue", event.calls.failed),
    );
  if (event.how === "sign_in") {
    const until = given.now + change.settings.waitMs;
    facts.waits.push({ for: "sign_in", until, text: event.reason ?? "" });
    // Its container has the folder of the old login.
    facts.interrupting = true;
    change.jobs.push({ do: "agent_time", at: until }, { do: "agent_stop" });
  } else if (event.how === "quota") waitForQuota(change, event);
  else if (
    event.couldntCheck ||
    event.reason === "Codex is busy. Try again later." ||
    event.reason === "Codex couldn't reach its provider."
  )
    retry(change, event.reason ?? "The provider did not answer.", true);
  else retry(change, event.reason ?? "The agent could not go on.");
}

function spool(change: Change, event: AgentSpoolEvent) {
  const { facts } = change;
  if (facts.box === "off" || event.number <= facts.spool) return;
  facts.spool = event.number;
  if (event.is === "ready") {
    facts.box = "ready";
    delete facts.notLoaded;
    if (event.session !== undefined) {
      // A legacy session with no verification record must go through the load recovery path.
      if (facts.session !== event.session) facts.sessionCheck = { turns: [] };
      facts.session = event.session;
    }
    if (event.model !== undefined) facts.model = event.model;
  } else if (event.is === "turn_began") {
    handed(facts, event.turn, event.message);
    if (facts.awaitTurn !== undefined && facts.turn > facts.awaitTurn) delete facts.awaitTurn;
  } else if (event.is === "turn_ended") {
    turnEnded(change, event);
  } else if (event.is === "log_limit") {
    cutOff(change, "log_limit", facts.active && facts.lastActivity ? [facts.lastActivity] : []);
  } else if (event.is === "activity" && facts.active) {
    facts.lastActivity = event.activity.title;
    if (
      ["tool_call", "mcp_call", "command", "file_edit", "search", "subagent"].includes(
        event.activity.kind,
      )
    )
      facts.lastWork = event.activity.title;
    facts.lastTold = { kind: event.activity.kind, at: event.at };
    if (facts.sessionCheck && event.savedCall !== undefined)
      facts.sessionCheck = { ...facts.sessionCheck, call: event.savedCall };
  } else if (event.is === "asks" && !facts.result && !facts.requests.includes(event.ask)) {
    const requests = agentRequests(facts);
    if (requestsFull(requests.open, requests.all)) {
      end(change, {
        state: "failed",
        reason: "The agent asked too many questions or permissions.",
      });
      return;
    }
    if (
      requestsFull(
        requests.open + (event.memories?.open ?? 0),
        requests.all + (event.memories?.all ?? 0),
      )
    ) {
      const text = "Your request was refused because this attempt has reached its request limit.";
      if (!facts.messages.some((item) => item.kind === "continue" && item.text === text))
        add(change, "continue", text);
      if (event.kind === "permission") {
        const until = change.given.now + 2 * minute;
        facts.waits.push({
          for: "permission",
          ask: event.ask,
          text,
          until,
          decision: { allow: false, until },
        });
        change.jobs.push(
          {
            do: "agent_command",
            command: { id: change.given.newId(), do: "decide", ask: event.ask, allow: false },
          },
          { do: "agent_time", at: until },
        );
      }
      return;
    }
    facts.requests.push(event.ask);
    open(
      change,
      {
        for: event.kind,
        ask: event.ask,
        text: event.text,
        ...(event.choices && { choices: event.choices }),
      },
      event.at || change.given.now,
    );
  } else if (event.is === "settled") {
    const wait = facts.waits.find((item) => item.for === "permission" && item.ask === event.ask);
    if (wait) close(change, wait, "cancelled");
  } else if (
    event.is === "finished" &&
    !facts.active &&
    (!facts.ending || (facts.ending.state === "stopped" && !facts.ending.force)) &&
    !facts.waits.length &&
    !due(facts).length &&
    facts.command?.wire.do === "finish" &&
    facts.command.wire.turn === facts.turn
  ) {
    facts.result = {
      output:
        facts.turn === 0 && facts.finishAllowed ? (facts.lastText ?? event.output) : event.output,
    };
  } else if (
    (event.is === "checkpointed" || event.is === "checkpoint_failed") &&
    !facts.active &&
    facts.command?.wire.do === "checkpoint" &&
    facts.command.wire.turn === facts.turn
  ) {
    if (event.is === "checkpoint_failed") facts.command.saveFailed = true;
    else {
      facts.checkpointed = true;
      delete facts.command;
    }
  }
}

function gone(change: Change, event: Extract<AgentEvent, { is: "gone" }>) {
  const { facts } = change;
  if (facts.box === "off") return;
  const checkpointed = facts.checkpointed;
  const finishing =
    facts.finishAllowed && (facts.box === "starting" || facts.command?.wire.do === "finish");
  const notLoaded =
    facts.box === "starting" &&
    facts.session !== undefined &&
    !event.again &&
    !facts.ending &&
    !facts.interrupting;
  const command = facts.command;
  if (event.spool === "unreadable" && command?.wire.do === "message")
    handed(facts, facts.turn + 1, command.wire.id);
  if (event.spool === "unreadable" && !facts.result) facts.active = true;
  if (event.filesUnsafe || event.ending) {
    facts.ending = event.filesUnsafe
      ? { state: "lost", reason: "The agent's files are unsafe." }
      : event.ending;
    delete facts.result;
  } else if (facts.result) delete facts.ending;
  const completeBeforeStop =
    !event.ending &&
    !event.filesUnsafe &&
    facts.ending?.state === "stopped" &&
    !facts.ending.force &&
    !facts.active &&
    !facts.waits.length &&
    !due(facts).length &&
    !facts.tryAt &&
    (!change.settings.checkOutput || facts.outputCheck?.valid) &&
    (!change.settings.interactive || facts.finishAllowed);
  facts.box = "off";
  delete facts.command;
  delete facts.checkpointed;
  delete facts.checkpointAt;
  delete facts.awaitTurn;
  delete facts.interrupting;
  delete facts.outputCheck;
  for (const wait of facts.waits.filter((item) => item.for === "permission")) {
    if (wait.decision?.allow) {
      facts.warn = true;
      facts.inDoubt.push({ kind: "permission", text: wait.text });
    } else facts.closed = true;
    close(change, wait, "cancelled");
  }
  if (facts.active) {
    doubt(facts, [], facts.lastActivity || "The agent was cut off during a turn.");
    end(change, { state: "lost", reason: "The agent's last turn is unclear." });
  } else if (completeBeforeStop) {
    delete facts.ending;
    facts.result ??= { output: facts.lastText ?? "" };
  } else if (command?.saveFailed) {
    useRecord(change, event.history);
  } else if (event.checkReason && !facts.ending) {
    retry(change, event.checkReason, true);
  } else if (event.again && !facts.ending) {
    facts.tryAt = change.given.now + minute;
    change.jobs.push({ do: "agent_time", at: facts.tryAt });
  } else if (
    !checkpointed &&
    !command?.humanCheckpoint &&
    !facts.ending &&
    !facts.result &&
    !facts.waits.some((wait) => wait.for === "sign_in" || wait.for === "quota") &&
    (finishing || due(facts).length)
  ) {
    retry(change, "The agent did not take the message.");
  }
  facts.active = false;
  if (!notLoaded) return;
  facts.notLoaded = (facts.notLoaded ?? 0) + 1;
  if (facts.notLoaded < LOADS) return;
  useRecord(change, event.history);
}

function useRecord(
  { facts, given }: Change,
  history: AgentHistory = { items: [], missing: false },
) {
  delete facts.session;
  delete facts.sessionCheck;
  delete facts.notLoaded;
  delete facts.tryAt;
  facts.messages.unshift(message(given, "record", record(facts, history)));
}

function decide(
  change: Change,
  wait: Wait,
  id: NonNullable<Wait["ask"]>,
  allow: boolean,
  outcome: "answered" | "expired",
) {
  const { facts, jobs, given } = change;
  if (facts.box !== "ready" || wait.decision) return;
  const until = given.now + 2 * minute;
  const command: AgentCommand = { id: given.newId(), do: "decide", ask: id, allow };
  facts.waits = facts.waits.map((item) =>
    item === wait ? { ...item, decision: { allow, until } } : item,
  );
  jobs.push(
    { do: "agent_close", ask: id, outcome },
    { do: "agent_command", command },
    { do: "agent_time", at: until },
  );
}

function expire(change: Change) {
  const { facts, given, settings, jobs } = change;
  if (facts.waits.some((wait) => wait.for === "quota") && expireQuota(change)) return;
  if (facts.ending || facts.result) return;
  if (facts.tryAt !== undefined && facts.tryAt <= given.now) {
    delete facts.tryAt;
    delete facts.checkReason;
  }
  for (const wait of facts.waits) {
    const until = wait.decision ? wait.decision.until : wait.until;
    if (until === undefined || until > given.now) continue;
    if (wait.decision) {
      end(change, { state: "lost", reason: "The agent did not take the permission decision." });
    } else if (wait.for === "quota" && !wait.ask) {
      close(change, wait, "expired");
    } else if (settings.onTimeout === "continue" && wait.for === "question") {
      close(change, wait, "expired");
      add(change, "expired", agentText("expired"), wait.text);
    } else if (settings.onTimeout === "continue" && wait.for === "permission" && wait.ask) {
      decide(change, wait, wait.ask, false, "expired");
    } else {
      if (wait.for === "question") facts.closed = true;
      close(change, wait, "expired");
      end(change, {
        state: "failed",
        reason:
          wait.for === "quota"
            ? "The usage limit wait expired."
            : wait.for === "sign_in"
              ? "The sign-in wait expired."
              : wait.for === "work_limit"
                ? `Used all ${facts.allowedCalls ?? settings.callLimit ?? CALLS} tool calls, and nobody allowed more in time.`
                : wait.for === "question"
                  ? `Nobody answered its question in time: ${wait.text}`
                  : wait.for === "permission"
                    ? "Nobody answered its permission request in time."
                    : "Nobody answered its request in time.",
      });
    }
    if (facts.ending) return;
  }
  if (facts.command?.until !== undefined && facts.command.until <= given.now) {
    if (facts.active) end(change, { state: "lost", reason: "The agent did not take the message." });
    else {
      delete facts.command.until;
      facts.interrupting = true;
      jobs.push({ do: "agent_stop" });
    }
  }
}

function owner(change: Change, event: Extract<AgentEvent, { ask: unknown }>) {
  expire(change);
  const { facts } = change;
  if (
    facts.result ||
    (facts.ending &&
      !(facts.ending.state === "lost" && facts.box === "off" && event.is === "answer"))
  )
    return;
  const wait = facts.waits.find((item) => item.ask === event.ask && item.until > change.given.now);
  if (!wait) return;
  if (event.is === "permission" && wait.for === "permission")
    decide(change, wait, event.ask, event.allow, "answered");
  if (event.is === "answer" && (wait.for === "question" || wait.for === "finish")) {
    close(change, wait, "answered");
    add(change, "answer", event.text, wait.for === "question" ? wait.text : undefined, event.ask);
  }
  if (event.is === "finish" && wait.for === "finish") {
    close(change, wait, "answered");
    facts.finishAllowed = true;
  }
  if (event.is === "work" && !event.goOn && (wait.for === "work_limit" || wait.for === "quota")) {
    close(change, wait, "answered");
    const reason =
      wait.for === "quota" ? "Stopped at the usage limit." : "Stopped at the work limit.";
    end(change, {
      state: "stopped",
      reason,
      force: true,
      ...(event.stoppedBy && { stoppedBy: { ...event.stoppedBy, reason } }),
    });
    return;
  }
  if (event.is === "work" && wait.for === "work_limit") {
    close(change, wait, "answered");
    facts.grant = true;
    add(change, "continue", agentText("continue"));
  }
  if (event.is === "work" && wait.for === "quota") {
    close(change, wait, "answered");
    facts.quota = { count: 0 };
    delete facts.tryAt;
    if (wait.resetAt !== undefined && wait.resetAt > change.given.now) {
      facts.waits.push({ for: "quota", until: wait.resetAt, text: "" });
      change.jobs.push({ do: "agent_time", at: wait.resetAt });
    }
  }
}

export const agentRules: AgentRules = {
  begin(prompt, given) {
    return { ...empty(), messages: [message(given, "prompt", prompt)] };
  },
  next(old, event, settings, given) {
    const facts: AgentFacts = {
      ...old,
      messages: [...old.messages],
      waits: [...old.waits],
      requests: [...old.requests],
      inDoubt: [...old.inDoubt],
      ...(old.command && { command: { ...old.command } }),
    };
    const jobs: AgentJob[] = [];
    const change = { facts, jobs, settings, given };
    if (!facts.quota && !facts.ending) {
      // Legacy turn outcomes weren't kept. Leave ambiguous retries in the provider budget.
      const known = facts.waits.filter((wait) => wait.for === "quota" && !wait.ask).length;
      if (known) {
        facts.goingOn = Math.max(0, facts.goingOn - known);
        startQuota(change, known, given.now);
      }
    }
    if (
      event.is === "launch" &&
      facts.box === "off" &&
      !facts.ending &&
      !facts.result &&
      !facts.waits.length &&
      facts.tryAt === undefined
    ) {
      facts.box = "starting";
      facts.spool = 0;
      facts.turn = 0;
      if (facts.used) facts.usedBefore = facts.used;
    } else if (event.is === "spool") spool(change, event.event);
    else if (event.is === "gone") gone(change, event);
    else if (event.is === "end") end(change, event.ending);
    else if (event.is === "time") expire(change);
    else if (event.is === "try_quota_now" && !facts.ending && !facts.result) {
      if (
        facts.waits.some((wait) => wait.for === "quota" && !wait.ask && wait.until > given.now) &&
        !expireQuota(change)
      ) {
        facts.waits = facts.waits.filter((wait) => wait.for !== "quota" || wait.ask);
        delete facts.tryAt;
      }
    } else if (event.is === "decision_taken")
      facts.waits = facts.waits.map((wait) =>
        wait.for === "permission" && wait.ask === event.ask && wait.decision
          ? { ...wait, decision: { allow: wait.decision.allow } }
          : wait,
      );
    else if (event.is === "signed_in")
      facts.waits = facts.waits.filter((wait) => wait.for !== "sign_in");
    else if (
      event.is === "output_checked" &&
      !facts.ending &&
      !facts.active &&
      facts.outputCheck?.turn === event.turn &&
      !facts.outputCheck.valid
    ) {
      if (event.valid) facts.outputCheck = { turn: event.turn, valid: true };
      else if (facts.corrected)
        end(change, { state: "failed", reason: "The agent's output does not match the schema." });
      else {
        facts.corrected = true;
        delete facts.outputCheck;
        add(change, "continue", agentText("correct_output"));
      }
    } else if ("ask" in event) owner(change, event);
    else if (event.is === "command_refused" && facts.command?.wire.id === event.id) {
      if (
        event.why === "too_late" ||
        (!facts.active && "turn" in facts.command.wire && facts.command.wire.turn === facts.turn)
      )
        facts.awaitTurn = facts.turn;
      delete facts.command;
    }
    calculate(change, event.is);
    return { facts, jobs };
  },
  resume(old, sendAgain, given) {
    const again = sendAgain
      ? old.messages
          .filter((item) => item.state === "in_doubt")
          .map((item): AgentMessage => ({ ...item, state: "due" }))
      : [];
    const messages = old.messages
      .filter((item) => !sendAgain || item.state !== "in_doubt")
      .map((item): AgentMessage => {
        if (item.state === "in_doubt") return { ...item, state: "withdrawn" };
        if (item.state === "due" && ["continue", "warning", "closed"].includes(item.kind))
          return { ...item, state: "withdrawn" };
        return item;
      });
    const warn = old.warn || due(old).some((item) => item.kind === "warning");
    const closed = old.closed || due(old).some((item) => item.kind === "closed");
    messages.push(
      message(given, warn ? "warning" : "continue", agentText(warn ? "warning" : "continue")),
    );
    if (closed) messages.push(message(given, "closed", agentText("closed")));
    const waits = old.waits.filter((wait) => wait.for === "question");
    const doubtBefore = [...(old.doubtBefore ?? []), ...old.inDoubt.map((item) => item.text)];
    return {
      ...empty(),
      session: old.session,
      sessionCheck: old.sessionCheck,
      model: old.model,
      messages: [...again, ...messages],
      waits,
      requests: waits.flatMap((wait) => (wait.ask ? [wait.ask] : [])),
      lastText: old.lastText,
      ...(doubtBefore.length && { doubtBefore }),
    };
  },
  state(facts) {
    if (facts.box === "off" && facts.result) return "collecting";
    if (facts.ending) return facts.box === "off" ? facts.ending.state : "running";
    if (facts.box === "starting") return "starting";
    if (facts.active)
      return facts.waits.some((item) => item.for === "permission" && !item.decision)
        ? "waiting_input"
        : "running";
    if (facts.waits.length || facts.tryAt !== undefined) return "waiting_input";
    return facts.box === "off" ? "pending" : "running";
  },
};
