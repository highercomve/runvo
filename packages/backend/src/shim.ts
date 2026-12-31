import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { type ExecutionId, id } from "@runvo/core";
import {
  knowledgeRequest,
  mainCall,
  SHIM_FILES,
  type ShimAnswer,
  type ShimEvent,
  type ShimHello,
  type ShimLine,
} from "@runvo/protocol";

const executionId = id<"execution">();
const unavailable = () => new Error("The agent connection is unavailable.");

function answerOf(message: unknown) {
  if (typeof message !== "object" || message === null || !("answer" in message)) return;
  const answer = message.answer;
  if (
    typeof answer !== "object" ||
    answer === null ||
    !("id" in answer) ||
    typeof answer.id !== "string" ||
    !("done" in answer)
  )
    throw unavailable();
  if (answer.done === true) return { id: answer.id, value: { done: true } satisfies ShimAnswer };
  if (
    answer.done === false &&
    "why" in answer &&
    (answer.why === "too_late" ||
      answer.why === "turn_active" ||
      answer.why === "newer_turn" ||
      answer.why === "no_picture" ||
      answer.why === "no_secret")
  ) {
    const value: ShimAnswer = { done: false, why: answer.why };
    return { id: answer.id, value };
  }
  throw unavailable();
}

function isEvent(value: unknown): value is ShimEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    "number" in value &&
    typeof value.number === "number" &&
    Number.isSafeInteger(value.number) &&
    "at" in value &&
    typeof value.at === "number" &&
    "is" in value &&
    typeof value.is === "string"
  );
}

export async function connectShim(runFolder: string, execution: ExecutionId): Promise<ShimLine> {
  let socket: Socket;
  let token: string;
  try {
    const steps = join(runFolder, "steps");
    const folder = join(steps, executionId.parse(execution));
    if (!(await lstat(steps)).isDirectory() || !(await lstat(folder)).isDirectory())
      throw unavailable();
    const path = join(folder, SHIM_FILES.socket);
    if (!(await lstat(path)).isSocket()) throw unavailable();
    const file = await open(
      join(folder, SHIM_FILES.token),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== 64 || info.nlink !== 1) throw unavailable();
      token = await file.readFile("utf8");
      if (!/^[\da-f]{64}$/.test(token)) throw unavailable();
    } finally {
      await file.close();
    }
    socket = await new Promise<Socket>((resolve, reject) => {
      const line = connect(path);
      line.once("error", reject);
      line.once("connect", () => resolve(line));
    });
  } catch {
    throw unavailable();
  }

  const answers = new Map<string, ReturnType<typeof Promise.withResolvers<ShimAnswer>>>();
  const events: { event: ShimEvent; bytes: number }[] = [];
  let main: Parameters<NonNullable<ShimLine["main"]>>[0] | undefined;
  let knowledge: Parameters<NonNullable<ShimLine["knowledge"]>>[0] | undefined;
  let queuedBytes = 0;
  let ready = Promise.withResolvers<void>();
  let started = false;
  let reading = false;
  let ended = false;
  let broken = false;
  let last = 0;
  let rest = "";
  const hello = (after: number) => {
    if (started) return;
    started = true;
    last = after;
    const greeting: ShimHello = { token, after };
    socket.write(`${JSON.stringify(greeting)}\n`);
  };

  const finish = (failed: boolean) => {
    ended = true;
    broken ||= failed;
    for (const answer of answers.values()) answer.reject(unavailable());
    answers.clear();
    ready.resolve();
  };
  socket.once("error", () => finish(true));
  socket.once("close", () => finish(rest.length !== 0));
  socket.setEncoding("utf8").on("data", (piece: string) => {
    const lines = (rest + piece).split("\n");
    rest = lines.pop() ?? "";
    try {
      if (rest.length > 4 * 1024 * 1024) throw unavailable();
      for (const line of lines) {
        const message: unknown = JSON.parse(line);
        if (typeof message === "object" && message !== null && "knowledge" in message) {
          const request = knowledgeRequest.safeParse(message.knowledge);
          if (!request.success) throw unavailable();
          if (knowledge) {
            const reply = knowledge(request.data);
            socket.write(
              `${JSON.stringify({ knowledgeReply: { id: request.data.id, ...reply } })}\n`,
            );
          }
          continue;
        }
        if (typeof message === "object" && message !== null && "main" in message) {
          const request = mainCall.safeParse(message.main);
          if (!request.success) throw unavailable();
          const data = request.data;
          if (main)
            void main(data)
              .catch(() => ({ sent: false, text: "Runvo is unavailable." }))
              .then((reply) => {
                if (!ended)
                  socket.write(JSON.stringify({ mainReply: { id: data.id, ...reply } }) + "\n");
              });
          continue;
        }
        const answer = answerOf(message);
        if (answer) {
          answers.get(answer.id)?.resolve(answer.value);
          answers.delete(answer.id);
          continue;
        }
        if (
          typeof message !== "object" ||
          message === null ||
          !("event" in message) ||
          !isEvent(message.event) ||
          message.event.number !== last + 1
        )
          throw unavailable();
        last = message.event.number;
        const bytes = Buffer.byteLength(line) + 1;
        if (queuedBytes + bytes > 64 * 1024 * 1024) throw unavailable();
        queuedBytes += bytes;
        events.push({ event: message.event, bytes });
      }
      ready.resolve();
    } catch {
      finish(true);
      socket.destroy();
    }
  });
  async function* replay(after: number) {
    while (true) {
      for (const { event, bytes } of events.splice(0)) {
        queuedBytes -= bytes;
        if (event.number > after) yield event;
      }
      if (ended) {
        if (broken) throw unavailable();
        return;
      }
      ready = Promise.withResolvers<void>();
      await ready.promise;
    }
  }
  return {
    main(handle) {
      main = handle;
    },
    knowledge(handle) {
      knowledge = handle;
    },
    async send(command, beforeWrite) {
      if (ended) throw unavailable();
      if (!reading) throw new Error("Read agent events before sending a command.");
      const pending = answers.get(command.id);
      if (pending) return pending.promise;
      beforeWrite?.();
      const answer = Promise.withResolvers<ShimAnswer>();
      answers.set(command.id, answer);
      socket.write(`${JSON.stringify(command)}\n`);
      return answer.promise;
    },
    events(after) {
      if (reading) throw new Error("The agent events are already being read.");
      reading = true;
      hello(after);
      return replay(after);
    },
    close() {
      finish(false);
      socket.destroy();
    },
  };
}
