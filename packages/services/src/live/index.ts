import type { LiveEvent, Topic } from "@runvo/api";
import type { Caller, ExecutionId, RequestId, RunId } from "@runvo/core";
import type { SavedEvent } from "@runvo/ports";
import { lighten } from "../held";
import { openInInbox } from "../inbox/ignored";
import type { Live, Make } from "../interfaces";
import { allowsPipeline, allowsProject } from "../people";
import { canReadOutside } from "../triggers/text-review";

/** A client that is further behind asks for everything again. */
const TOO_FAR = 1000;
const BATCH = 100;

const wantsRun = (topics: Topic[], run: RunId) =>
  topics.some((topic) => topic === "overview" || ("run" in topic && topic.run === run));

const ownChat = (who: Caller) =>
  !who.key && "user" in who.actor && (who.entry === "app" || who.entry === "public_app");

const wantsLog = (topics: Topic[], execution: ExecutionId) =>
  topics.some((topic) => typeof topic === "object" && "log" in topic && topic.log === execution);

/**
 * What the writers of events must keep to:
 * `changed` with `data.what`; `log` with `about.execution` and `data` `{ from, to }`, the positions of the new lines;
 * `activity` with `about.run` and `data` `{ attempt, row }`, the row in `activities`;
 * `reply` with `data` `{ conversation, message, index }`, the part of the reply that changed;
 * every other event with `about.run` sends that run as it is now.
 */
export const makeLive: Make<Live> = ({ store, logs, clock }, all) => {
  const waiting = new Set<() => void>();
  store.saved(() => {
    for (const wake of waiting) wake();
    waiting.clear();
  });

  async function eventOf(
    saved: SavedEvent,
    who: Caller,
    topics: Topic[],
  ): Promise<LiveEvent | undefined> {
    const { number, about } = saved;
    const data = saved.data as {
      what?: Extract<LiveEvent, { is: "changed" }>["what"];
      from?: number;
      to?: number;
      attempt?: string;
      row?: string;
    } | null;
    if (saved.is === "changed") {
      if (data?.what === "chat" && !ownChat(who)) return undefined;
      return data?.what && { number, is: "changed", what: data.what };
    }
    if (saved.is === "reply") {
      const {
        conversation: about,
        message,
        index,
      } = saved.data as { conversation: string; message: string; index: number };
      const conversation = topics.flatMap((topic) =>
        typeof topic === "object" && "conversation" in topic && topic.conversation === about
          ? [topic.conversation]
          : [],
      )[0];
      const part =
        conversation && ownChat(who) ? all().chat.reply(conversation, message, index) : undefined;
      return conversation && part && { number, is: "reply", conversation, message, index, part };
    }
    if (saved.is === "asks" && topics.includes("overview")) {
      if (who.key?.pipelines) return undefined;
      const open = store.read(
        (tx) =>
          tx
            .table("asks")
            .find({ state: "open" })
            .filter(
              (ask) =>
                "user" in who.actor &&
                ask.mayAnswer.includes(who.actor.user) &&
                openInInbox(tx, ask),
            ).length,
      );
      return { number, is: "asks", open };
    }
    if (saved.is === "log") {
      const { execution } = about;
      if (
        !execution ||
        !wantsLog(topics, execution) ||
        data?.from === undefined ||
        data.to === undefined
      )
        return undefined;
      const meta = store.read((tx) => {
        const exec = tx.table("executions").get(execution);
        if (exec?.logMissing) return undefined;
        const run = exec && tx.table("runs").get(exec.run);
        if (
          run &&
          (run.trust === "untrusted" ||
            (run.trust === "run_as_trusted" && who.key?.may === "use_everything")) &&
          !canReadOutside(who)
        )
          return undefined;
        return { project: about.project ?? run?.project, pipeline: run?.pipeline };
      });
      if (who.key?.pipelines && (!meta?.pipeline || !allowsPipeline(who, meta.pipeline)))
        return undefined;
      if (
        !meta ||
        (who.key &&
          who.key.projects !== "all" &&
          (!meta.project || !allowsProject(who, meta.project)))
      )
        return undefined;
      return {
        number,
        is: "log",
        execution,
        lines: await logs.read(execution, data.from, data.to - data.from),
      };
    }
    if (saved.is === "activity") {
      const attempt = topics.flatMap((topic) =>
        typeof topic === "object" && "activity" in topic && topic.activity === data?.attempt
          ? [topic.activity]
          : [],
      )[0];
      if (!attempt || !data?.row) return undefined;
      const { row } = data;
      const { run, found } = store.read((tx) => ({
        run: about.run && tx.table("runs").get(about.run),
        found: tx.table("activities").get(row),
      }));
      if (
        run &&
        (run.trust === "untrusted" ||
          (run.trust === "run_as_trusted" && who.key?.may === "use_everything")) &&
        !canReadOutside(who)
      )
        return undefined;
      if (who.key?.pipelines && (!run || !allowsPipeline(who, run.pipeline))) return undefined;
      const project = run?.project;
      if (
        !found ||
        (who.key && who.key.projects !== "all" && (!project || !allowsProject(who, project)))
      )
        return undefined;
      return { number, is: "activity", attempt, ...lighten(found.activity) };
    }
    if (!about.run || !wantsRun(topics, about.run)) return undefined;
    const runId = about.run;
    const target = store.read((tx) => tx.table("runs").get(runId));
    if (who.key?.pipelines && (!target || !allowsPipeline(who, target.pipeline))) return undefined;
    const project = about.project ?? target?.project;
    if (who.key && who.key.projects !== "all" && (!project || !allowsProject(who, project)))
      return undefined;
    const run = await all().runs["run.get"](who, { id: runId }, clock.newId() as RequestId);
    if (!run.ok) return undefined;
    const { inputs: _inputs, steps, ...view } = run.value;
    return {
      number,
      is: "run",
      run: { ...view, steps: steps.map(({ when: _when, ...step }) => step) },
    };
  }

  return {
    follow(who, topics, after) {
      // Taken now, so that nothing saved before the first `next` is missed.
      const last = store.read((tx) => tx.events.last());
      let cursor = after ?? last;
      const behind =
        cursor > last ||
        last - cursor > TOO_FAR ||
        (store.read((tx) => tx.events.after(cursor, 1))[0]?.number ?? cursor + 1) > cursor + 1;
      return {
        [Symbol.asyncIterator]() {
          let closed = false;
          let wake = () => {};
          async function* events(): AsyncGenerator<LiveEvent, undefined> {
            if (behind) {
              cursor = last;
              yield { number: last, is: "start_over" };
            }
            while (!closed) {
              // Listening before reading, so that a save during the read isn't missed.
              const more = new Promise<void>((done) => {
                wake = done;
                waiting.add(done);
              });
              const batch = store.read((tx) => tx.events.after(cursor, BATCH));
              for (const saved of batch) {
                cursor = saved.number;
                const event = await eventOf(saved, who, topics);
                if (event) yield event;
              }
              if (!batch.length) await more;
              waiting.delete(wake);
            }
          }
          const found = events();
          return {
            next: () => found.next(),
            return() {
              closed = true;
              waiting.delete(wake);
              wake();
              return found.return(undefined);
            },
          };
        },
      };
    },
  };
};
