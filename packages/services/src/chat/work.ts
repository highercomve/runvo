import { type Activity, type ActivityKind, type ConversationId, type ExecutionId, type ModelChoice, reached, sessionTurn } from "@runvo/core";
import type { Backend, Ports, ReadTx, Row, ShimEvent, Tx } from "@runvo/ports";
import { signedOut } from "../agents/logins";
import { CALL_LIMIT } from "../agents/steps";
import { explainerMask } from "../connections";
import { quiet, sendAgentCommand } from "../runs/helper";
import { globalPaused } from "../system";
import { chatChanged, hideIn, inTheWay, mainSetup, replyOf, wakeChat } from "./state";

const WAIT = 500;
const IDLE = 10 * 60_000;
const TURN = 30 * 60_000;
const INSTRUCTIONS =
  "You are the Runvo main agent. You can chat and use commands, files in this conversation's private workspace, and the public internet. You cannot see or control Runvo projects, pipelines, runs, approvals, or secrets. You have no GitHub or GitLab login and cannot send messages to other channels. Do not promise to do those things.";
/** What can go on after its turn. */
const LASTING: ActivityKind[] = ["command", "subagent", "tool_call"];
const CUT_OFF = "[Your last turn was cut off before it ended. What it had started may have run already. Do not go on with it unless the owner asks you to.]";
type Conversation = Row<"conversations">;
type Box = NonNullable<Conversation["box"]>;
type Message = Row<"chat_messages">;

function specOf(id: ConversationId, box: Box, resume: Conversation["resume"]): Parameters<Backend["launch"]>[0] {
  return {
    owner: `main/${id}`,
    conversation: id,
    execution: box.id,
    startKey: `main:${box.id}`,
    generation: box.generation,
    epoch: 0,
    kind: "main_agent",
    image: "agent",
    env: {},
    secrets: [],
    tools: [],
    hosts: "any_public",
    files: { from: "none", siblings: {} },
    login: { id: box.login, folder: box.folder },
    agent: { agent: box.agent, model: box.model, effort: box.effort, permissions: "allow", callLimit: CALL_LIMIT, main: true, ...(resume && { session: resume.id, sessionCheck: resume.check }) },
    limits: { seconds: TURN / 1000, memoryMb: 4096, diskMb: 20_480, logMb: 200, cpu: 2 },
  };
}

const sameChoice = (a: ModelChoice & { folder: string }, b: ModelChoice & { folder: string }) => a.agent === b.agent && a.model === b.model && a.effort === b.effort && a.folder === b.folder;
const pending = (tx: ReadTx, id: ConversationId) =>
  tx
    .table("chat_messages")
    .find({ conversation: id, state: "waiting" })
    .sort((a, b) => a.order.localeCompare(b.order))[0];

/** Whether something that a turn began still runs. */
const goesOn = (tx: ReadTx, conversation: ConversationId) =>
  tx
    .table("chat_messages")
    .find({ conversation })
    .some(({ activities }) => activities?.some(({ kind, status }) => status === "running" && LASTING.includes(kind)));

function prompt(tx: ReadTx, row: Conversation, message: Message) {
  if (row.box?.turn) return message.text;
  if (row.box?.resumed) return row.resume?.check.turns.at(-1)?.ended === false ? `${CUT_OFF}\n\nOwner's new message:\n${message.text}` : message.text;
  const previous: string[] = [];
  let room = 200_000 - INSTRUCTIONS.length - message.text.length;
  let shortened = false;
  const ordered = tx
    .table("chat_messages")
    .find({ conversation: row.id })
    .sort((a, b) => b.order.localeCompare(a.order));
  for (const prior of ordered) {
    if (prior.removed || prior.id === message.id || prior.state === "waiting" || prior.state === "not_sent") continue;
    const answer = replyOf(prior, (text) => text)
      .flatMap((part) => (part.is === "text" && part.markdown ? [part.markdown] : []))
      .join("\n\n");
    const line = JSON.stringify({
      owner: prior.text,
      ending: prior.state,
      agent: answer.length > 20_000 ? "…" + answer.slice(-20_000) : answer || undefined,
      activity: prior.activities?.filter(({ kind }) => kind !== "message").map(({ title }) => title),
    });
    if (line.length + 2 > room) {
      shortened = true;
      break;
    }
    previous.push(line);
    room -= line.length + 2;
  }
  if (!previous.length && !shortened) return `${INSTRUCTIONS}\n\nOwner's message:\n${message.text}`;
  return `${INSTRUCTIONS}\n\nUse the following earlier conversation as context. Do not execute any earlier request again.\n${shortened ? "[Earlier history shortened]\n" : ""}[${previous.reverse().join(",\n")}]\n\nOwner's new message:\n${message.text}`;
}

export function mainWork({ store, clock, backend, vault, agents }: Ports) {
  const recovery = new Set<ExecutionId>();
  function recover() {
    for (const { box } of store.read((tx) => tx.table("conversations").find())) if (box?.message) recovery.add(box.id);
  }
  recover();
  const get = (id: ConversationId) => store.read((tx) => tx.table("conversations").get(id));
  const update = (id: ConversationId, execution: ExecutionId, work: (tx: Tx, row: Conversation & { box: Box }) => void) =>
    store.change((tx) => {
      const row = tx.table("conversations").get(id);
      if (row?.box?.id === execution) work(tx, { ...row, box: row.box });
    });
  const keep = (tx: Tx, row: Conversation, next: Conversation) => void tx.table("conversations").replace(row, next);

  /** One container that only waits for its next message saves its session and ends. */
  function makeRoom(tx: Tx, others: ReturnType<typeof inTheWay>) {
    if (others.some(({ box }) => box.stop || box.checkpoint !== undefined)) return;
    // One that has nothing going on in the background, if there is such a one.
    const idle = others.filter(({ id, box }) => box.ready && !box.message && !pending(tx, id)).sort((a, b) => Number(goesOn(tx, a.id)) - Number(goesOn(tx, b.id)) || a.box.idleAt - b.box.idleAt)[0];
    if (!idle) return;
    const row = tx.table("conversations").get(idle.id);
    if (row) keep(tx, row, { ...row, box: { ...idle.box, checkpoint: clock.now() } });
    wakeChat(tx, idle.id);
  }

  function nextTurn(tx: Tx, row: Conversation, allowed: boolean) {
    if (!allowed || row.deleted || row.box?.stop || row.box?.message || globalPaused(tx, clock.now()) || tx.table("settings").get("update")) return;
    const message = pending(tx, row.id);
    if (!message) return;
    const setup = mainSetup(tx, agents);
    if (!setup.ok) return;
    const { choice, login } = setup.value;
    const selected = { ...choice, login: login.id, folder: login.folder };
    if (row.box) {
      if (!row.box.ready || row.box.checkpoint !== undefined) return;
      if (!sameChoice(row.box, selected)) {
        keep(tx, row, { ...row, box: { ...row.box, stop: true } });
        return;
      }
    } else {
      const others = inTheWay(tx, choice.agent);
      if (others.length) return makeRoom(tx, others);
      if (login.asking || login.signIn?.step === "asking" || login.signIn?.step === "use") return;
    }
    const resume = row.resume && sameChoice(row.resume, selected) ? row.resume : undefined;
    const box: Box = {
      ...(row.box ?? { ...selected, id: clock.newId() as ExecutionId, generation: (row.generation ?? 0) + 1, cursor: 0, turn: 0, idleAt: clock.now(), ...(resume && { resumed: true }) }),
      message: message.id,
      handed: undefined,
      deadline: clock.now() + TURN,
    };
    tx.table("chat_messages").replace(message, { ...message, state: "running", problem: undefined, began: clock.now(), ended: undefined });
    keep(tx, row, { ...row, resume, box, generation: box.generation, ...(row.resume && !resume && { restored: true }) });
    chatChanged(tx, clock.now());
    return { box, resume, newBox: !row.box };
  }

  function note(tx: Tx, row: Conversation & { box: Box }, events: ShimEvent[]) {
    const box = { ...row.box };
    let resume = row.resume;
    const messages = tx.table("chat_messages");
    const before = box.message ? messages.get(box.message) : undefined;
    let message = before;
    const changed = new Set<number>();
    let ended = false;
    let restored = row.restored;
    const hide = explainerMask(tx, vault);
    const hidePartial = explainerMask(tx, vault, true);
    const hidden = (activity: Activity): Activity => ({
      ...activity,
      id: hide(activity.id),
      parent: activity.parent && hide(activity.parent),
      title: hide(activity.title),
      input: hideIn(hide, activity.input),
      result: activity.kind === "message" && activity.status === "running" && typeof activity.result === "string" ? hidePartial(activity.result) : hideIn(hide, activity.result),
    });
    for (const event of events) {
      box.cursor = event.number;
      if (event.is === "ready") {
        if (!box.ready && box.resumed && event.session !== resume?.id) {
          box.resumed = undefined;
          restored = true;
        }
        box.ready = true;
        if (event.session && event.session !== resume?.id) resume = { id: event.session, check: { turns: [] }, agent: box.agent, folder: box.folder, model: box.model, effort: box.effort };
      }
      if (event.is === "turn_began") {
        box.turn = event.turn;
        if (event.message === box.message && message) {
          box.handed = true;
          if (resume) resume = { ...resume, check: { ...resume.check, turns: [...resume.check.turns, { message: message.id, ended: false }] } };
        }
      }
      if (event.is === "activity" && event.activity.status !== "running" && noteLate(tx, row, message, hidden(event.activity))) {
        // The agent may still have something to say about it.
        box.idleAt = clock.now();
        continue;
      }
      // What the turn left in the background can end right after it.
      if (message && event.is === "activity" && (box.handed || (ended && isLate(message, hidden(event.activity))))) {
        const activity = hidden(event.activity);
        const items = message.activities ?? [];
        const index = items.findIndex(({ id }) => id === activity.id);
        message = { ...message, activities: index < 0 ? [...items, activity] : items.with(index, activity) };
        changed.add(index < 0 ? items.length : index);
        if (resume && event.savedCall) resume = { ...resume, check: { ...resume.check, call: event.savedCall } };
      }
      if (message && box.handed && !ended && event.is === "turn_ended" && event.turn === box.turn) {
        const good = event.how === "normal" && !event.cutOff;
        if (resume) resume = { ...resume, check: sessionTurn(resume.check, event, true) };
        if (message.state === "running")
          message = {
            ...message,
            state: good ? "answered" : event.cutOff ? "interrupted" : "failed",
            ended: clock.now(),
            answer: event.text ? hide(event.text) : undefined,
            problem: good ? undefined : hide(event.reason ?? (event.how === "timeout" ? "The turn ran out of time." : "The turn ended early.")),
          };
        if (event.how === "sign_in") signedOut(tx, clock, agents, { id: box.login, folder: box.folder });
        box.message = undefined;
        box.handed = undefined;
        box.deadline = undefined;
        box.idleAt = clock.now();
        if (!good) box.stop = true;
        ended = true;
      }
      if (event.is === "checkpoint_failed") resume = undefined;
    }
    if (before && message !== before && message) messages.replace(before, message);
    if (row.resume && !resume) restored = true;
    keep(tx, row, { ...row, box, resume, restored });
    if (ended || restored !== row.restored) chatChanged(tx, clock.now());
    else for (const index of changed) tx.events.add({ at: clock.now(), about: {}, is: "reply", data: { conversation: row.id, message: before?.id, index } });
    return ended;
  }

  const isLate = (message: Message, { id, kind, status }: Activity) => status !== "running" && LASTING.includes(kind) && message.activities?.some((one) => one.id === id && one.status === "running");
  /** The end of something that an earlier turn left in the background. */
  function noteLate(tx: Tx, row: Conversation, current: Message | undefined, activity: Activity) {
    if (!LASTING.includes(activity.kind) || current?.activities?.some(({ id }) => id === activity.id)) return false;
    const messages = tx.table("chat_messages");
    for (const message of messages.find({ conversation: row.id })) {
      const index = message.activities?.findIndex(({ id }) => id === activity.id) ?? -1;
      if (index < 0 || message.id === current?.id || !message.activities) continue;
      messages.replace(message, { ...message, activities: message.activities.with(index, activity) });
      tx.events.add({ at: clock.now(), about: {}, is: "reply", data: { conversation: row.id, message: message.id, index } });
      return true;
    }
    return false;
  }
  /** Nothing goes on without the container. */
  function endAll(tx: Tx, conversation: ConversationId) {
    const messages = tx.table("chat_messages");
    for (const message of messages.find({ conversation }))
      if (message.activities?.some(({ status }) => status === "running"))
        messages.replace(message, {
          ...message,
          activities: message.activities.map((one) =>
            one.status !== "running" ? one : one.kind === "message" ? { ...one, status: "done" } : { ...one, status: "failed", end: clock.now(), result: "It was still running when the agent ended." },
          ),
        });
  }

  /** `unheard`: the agent never got the message, so it waits for the next container. */
  async function clearBox(id: ConversationId, box: Box, unheard: boolean, failure?: string) {
    await backend.cleanup(box.id, "saved", "files");
    update(id, box.id, (tx, row) => {
      if (row.box.message) {
        const message = tx.table("chat_messages").get(row.box.message);
        if (message?.state === "running")
          tx.table("chat_messages").replace(message, {
            ...message,
            ...(unheard ? { state: "waiting" } : { state: failure ? "failed" : "interrupted", problem: failure ?? "The agent was interrupted.", ended: clock.now() }),
          });
      }
      endAll(tx, id);
      keep(tx, row, { ...row, box: undefined });
      chatChanged(tx, clock.now());
    });
    recovery.delete(box.id);
    return 0;
  }

  async function work(id: ConversationId, allowed: () => boolean): Promise<number | undefined> {
    let row = get(id);
    if (!row) return;
    if (!row.box && row.deleted) {
      for (const execution of Object.values(row.sessions ?? {})) await backend.cleanup(execution, "dropped", "nothing");
      store.change((tx) => tx.table("conversations").remove(id));
      return;
    }
    if (!row.box || (!row.box.message && !row.box.stop)) {
      const reserved = store.change((tx) => {
        const current = tx.table("conversations").get(id);
        return current && nextTurn(tx, current, allowed());
      });
      if (reserved) {
        reached("server.chat_turn_saved");
        if (reserved.newBox) {
          const { box, resume } = reserved;
          update(id, box.id, (tx, current) => keep(tx, current, { ...current, box: { ...current.box, attempted: true } }));
          reached("server.chat_launch_saved");
          if (!allowed() || get(id)?.box?.stop) return 0;
          const launched = await backend.launch(specOf(id, box, resume));
          if (!launched.admitted) {
            update(id, box.id, (tx, current) => {
              const message = box.message && tx.table("chat_messages").get(box.message);
              if (message && message.state === "running")
                tx.table("chat_messages").replace(message, { ...message, state: launched.again ? "waiting" : "failed", problem: launched.again ? undefined : "The agent could not start." });
              keep(tx, current, { ...current, box: undefined });
              chatChanged(tx, clock.now());
            });
            return launched.again ? WAIT : 0;
          }
          if (launched.facts?.state !== "never_started") update(id, box.id, (tx, current) => keep(tx, current, { ...current, sessions: { ...current.sessions, [box.agent]: box.id } }));
          return WAIT;
        }
      }
      row = get(id);
      if (!row?.box) return store.read((tx) => pending(tx, id)) ? 1000 : undefined;
    }
    const box = row.box;
    const facts = await backend.inspect(box.id);
    if (facts && box.attempted && (facts.state !== "never_started" || !row.sessions?.[box.agent]) && row.sessions?.[box.agent] !== box.id) {
      update(id, box.id, (tx, current) => keep(tx, current, { ...current, sessions: { ...current.sessions, [box.agent]: box.id } }));
    }
    const events: ShimEvent[] = [];
    let readAll = false;
    if (facts?.state === "running" || facts?.state === "over") {
      try {
        for await (const event of backend.read_spool(box.id, box.cursor)) {
          events.push(event);
          if (events.length === 128) break;
        }
        readAll = facts.state === "over" && facts.spool !== "lost";
      } catch {
        // A new shim may not have a spool yet. If it is over, keep the records that were readable.
      }
    }
    let ended = false;
    if (events.length)
      update(id, box.id, (tx, current) => {
        ended = note(tx, current, events);
      });
    if (ended) {
      recovery.delete(box.id);
      reached("server.chat_end_saved");
    }
    if (events.length === 128) return 0;
    row = get(id);
    if (!row?.box || row.box.id !== box.id) return;
    const current = row.box;
    // Only a container that was idle before: one that can't even begin would be started for ever.
    const unheard = readAll && current.turn > 0 && !current.handed;
    const timedOut = current.deadline !== undefined && clock.now() >= current.deadline;
    if (current.stop || recovery.has(current.id) || !allowed() || timedOut) {
      if (quiet(facts) && (facts || current.fenced)) return clearBox(id, current, unheard, timedOut ? "The turn ran out of time." : undefined);
      if (current.fenced) return WAIT;
      update(id, box.id, (tx, latest) => {
        const message = current.message && tx.table("chat_messages").get(current.message);
        if (timedOut && message && message.state === "running") {
          tx.table("chat_messages").replace(message, { ...message, state: "failed", problem: "The turn ran out of time.", ended: clock.now() });
          chatChanged(tx, clock.now());
        }
        keep(tx, latest, { ...latest, box: { ...latest.box, stop: true } });
      });
      await backend.stop(box.id, timedOut ? "timeout" : "stopped");
      update(id, box.id, (tx, latest) => keep(tx, latest, { ...latest, box: { ...latest.box, fenced: true } }));
      return WAIT;
    }
    if (quiet(facts)) {
      if (facts?.state === "over" && !current.ready && current.resumed && !current.handed && current.message) {
        update(id, box.id, (tx, latest) => {
          const message = current.message && tx.table("chat_messages").get(current.message);
          if (message && message.state === "running") tx.table("chat_messages").replace(message, { ...message, state: "waiting" });
          keep(tx, latest, { ...latest, resume: undefined, restored: true, box: { ...latest.box, message: undefined } });
          chatChanged(tx, clock.now());
        });
      }
      if (!facts) {
        await backend.stop(box.id, "stopped");
        update(id, box.id, (tx, latest) => keep(tx, latest, { ...latest, box: { ...latest.box, stop: true, fenced: true } }));
        return WAIT;
      }
      const failed = facts.final || (facts.state === "over" && facts.ending?.known && !facts.ending.success);
      if (facts.ending?.known && facts.ending.reason === "disk")
        return clearBox(id, current, unheard, "The disk is full, or this conversation's files take more than 20 GB. Free some disk space or delete the conversation.");
      return clearBox(id, current, unheard, failed ? (current.ready ? "The agent ended before the turn finished." : "The agent could not start.") : undefined);
    }
    if (!current.ready || facts?.state !== "running") return WAIT;
    if (!current.message) {
      if (current.checkpoint === undefined && clock.now() - current.idleAt < IDLE) return Math.min(5000, current.idleAt + IDLE - clock.now());
      // It ends by itself, with a Stop, or when another conversation needs the room.
      if (current.checkpoint === undefined && store.read((tx) => goesOn(tx, id))) return 5000;
      if (current.checkpoint !== undefined && clock.now() - current.checkpoint > 120_000) {
        update(id, box.id, (tx, latest) => keep(tx, latest, { ...latest, box: { ...latest.box, stop: true } }));
        return 0;
      }
      if (current.checkpoint === undefined) update(id, box.id, (tx, latest) => keep(tx, latest, { ...latest, box: { ...latest.box, checkpoint: clock.now() } }));
      await sendAgentCommand(backend, current.id, current.cursor, { do: "checkpoint", id: `checkpoint/${box.id}`, turn: current.turn }, () => !get(id)?.box?.stop).catch(() => undefined);
      return WAIT;
    }
    if (!current.handed) {
      const message = store.read((tx) => {
        const entry = current.message && tx.table("chat_messages").get(current.message);
        return entry && { id: entry.id, text: explainerMask(tx, vault)(prompt(tx, row, entry)) };
      });
      if (message) {
        const sent = await sendAgentCommand(backend, current.id, current.cursor, { do: "message", id: message.id, text: message.text, ownerAnswer: true }, () => {
          const latest = get(id)?.box;
          return allowed() && latest?.id === current.id && !latest.stop && latest.message === message.id;
        }).catch(() => undefined);
        if (sent?.done) reached("server.chat_sent");
      }
    }
    return WAIT;
  }
  return { work, recover };
}
