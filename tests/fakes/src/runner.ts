import type { ExecutionId } from "@runvo/core";
import { ok } from "@runvo/core";
import type { ProxyRule, ProxyRules } from "@runvo/protocol";
import type { Disk, Networks, StepFiles } from "@runvo/runner";

/** For the start part of the runner: networks without Docker. */
export function fakeNetworks(): Networks & { made: Set<ExecutionId>; restored: ExecutionId[][] } {
  const made = new Set<ExecutionId>();
  const restored: ExecutionId[][] = [];
  return {
    made,
    /** Each time the rules were given back, and to whom. */
    restored,
    async make(execution) {
      made.add(execution);
      return { name: "none" };
    },
    remove: async (execution) => void made.delete(execution),
    restore: async (alive) => void restored.push(alive),
  };
}

/** Step files without a disk: no mounts, an empty output. */
export function fakeStepFiles(output = ""): StepFiles {
  return {
    hasWorkspace: async () => true,
    prepare: async () => ok({ mounts: [] }),
    sync: async () => {},
    collect: async () => ok({ output, artifacts: [] }),
    publish: async (_, as) => ok({ hash: `hash of ${as}` }),
    takeBack: async () => ok(null),
    copy: async () => ok(null),
    async *workspace() {},
    async *artifact() {},
    remove: async () => {},
  };
}

export function fakeProxy(): ProxyRules & { rules: Map<string, ProxyRule> } {
  const rules = new Map<string, ProxyRule>();
  return {
    rules,
    set: async (rule) => void rules.set(rule.network, rule),
    remove: async (network) => void rules.delete(network),
    list: async () => [...rules.values()],
  };
}

export function fakeDisk(freeMb: () => number = () => 1000): Disk {
  let ballast = false;
  return {
    free: async () => ({ mb: freeMb(), inodesPercent: 50 }),
    level: async () => undefined,
    ensureBallast: async () => {
      ballast = true;
      return true;
    },
    dropBallast: async () => {
      const had = ballast;
      ballast = false;
      return had;
    },
    hasBallast: async () => ballast,
    measureAttempts: async () => new Map(),
    pickVictim: async (executions) => ({ victim: executions[0], usage: new Map(), overLimit: [] }),
    watch: () => () => {},
  };
}

type ShimNotice = import("@runvo/protocol").ShimEvent;
type WithoutNumber<T> = T extends ShimNotice ? Omit<T, "number" | "at"> & { at?: number } : never;

/** An executions

type ShimNotice = import("@runvo/protocol").ShimEvent;
type WithoutNumber<T> = T extends ShimNotice ? Omit<T, "number" | "at"> & { at?: number } : never;

/** The spool outlives the connection. Command ids keep their first answer. */
export function fakeShim(published?: (event: ShimNotice) => void) {
  type Command = import("@runvo/protocol").ShimCommand;
  type Answer = import("@runvo/protocol").ShimAnswer;
  type Line = import("@runvo/protocol").ShimLine;
  const events: ShimNotice[] = [];
  const commands: Command[] = [];
  const answers = new Map<string, Answer>();
  const lines = new Set<() => void>();
  const readers = new Set<() => void>();
  let ended = false;
  const handlers = new Map<() => void, Parameters<NonNullable<Line["main"]>>[0]>();
  let nextAnswer: Answer = { done: true };
  let failedSend = false;
  const wake = () => {
    for (const reader of readers) reader();
    readers.clear();
  };
  return {
    commands,
    events,
    main(request: import("@runvo/protocol").MainRequest) {
      const handle = [...handlers.values()].at(-1);
      if (!handle) throw new Error("The main agent has no connected tools.");
      const message = commands.findLast((command) => command.do === "message")?.id;
      if (!message) throw new Error("The main agent has no message.");
      return handle({ ...request, message });
    },
    emit(notice: WithoutNumber<ShimNotice>) {
      const event: ShimNotice = { ...notice, number: events.length + 1, at: notice.at ?? 0 };
      events.push(event);
      published?.(event);
      if (
        notice.is === "finished" ||
        notice.is === "checkpointed" ||
        notice.is === "checkpoint_failed"
      )
        ended = true;
      wake();
    },
    answerWith(answer: Answer) {
      nextAnswer = answer;
    },
    failNextSend() {
      failedSend = true;
    },
    loseLine() {
      for (const close of lines) close();
    },
    connect(): Line {
      let closed = false;
      let reading = false;
      const close = () => {
        closed = true;
        lines.delete(close);
        handlers.delete(close);
        wake();
      };
      lines.add(close);
      return {
        main(handle) {
          handlers.set(close, handle);
        },
        async send(command, beforeWrite) {
          if (closed || ended) throw new Error("The agent connection is unavailable.");
          if (!reading) throw new Error("Read agent events before sending a command.");
          const old = answers.get(command.id);
          if (old) return old;
          if (failedSend) {
            failedSend = false;
            close();
            throw new Error("The agent connection closed before sending the command.");
          }
          beforeWrite?.();
          commands.push(structuredClone(command));
          answers.set(command.id, nextAnswer);
          return nextAnswer;
        },
        events(after) {
          reading = true;
          return (async function* () {
            while (!closed) {
              const event = events[after];
              if (event) {
                after++;
                yield event;
              } else if (ended) return;
              else await new Promise<void>((resolve) => readers.add(resolve));
            }
          })();
        },
        close,
      };
    },
  };
}
