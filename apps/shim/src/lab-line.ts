// For tests: one execution's folders with the shim in it (lab.ts), and the server's end of the
// line.
import { afterEach, setDefaultTimeout } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShimAnswer, ShimCommand, ShimEvent, ShimSays, ShimStart } from "@runvo/protocol";

export const token = "a".repeat(64);
const clean: (() => void)[] = [];

/** Called once in each file of tests. */
export function cleanUp(): void {
  // Each event waits for the disk, and somebody else may keep that busy.
  setDefaultTimeout(60_000);
  afterEach(() => {
    for (const one of clean.splice(0).reverse()) one();
  });
}

export const until = async (what: string, isSo: () => boolean) => {
  for (let i = 0; i < 800; i++) {
    if (isSo()) return;
    await Bun.sleep(25);
  }
  throw new Error(`This never happened: ${what}`);
};

type Command = ShimCommand extends infer One
  ? One extends ShimCommand
    ? Omit<One, "id">
    : never
  : never;

/** One execution's folders, and the shim in it. */
export function lab(more: Partial<ShimStart> = {}) {
  const temporary = tmpdir();
  const base = more.main && statfsSync(temporary).type !== 0x01021994 ? "/dev/shm" : temporary;
  const folder = mkdtempSync(join(base, "runvo-shim-"));
  for (const name of ["shim", "workspace", "home"]) mkdirSync(join(folder, name));
  writeFileSync(join(folder, "shim", "token"), `${token}\n`);
  writeFileSync(
    join(folder, "shim", "start.json"),
    JSON.stringify({
      execution: Bun.randomUUIDv7(),
      agent: "claude",
      permissions: "allow",
      callLimit: 100,
      seconds: 60,
      env: {},
      ...more,
    }),
  );
  clean.push(() => rmSync(folder, { recursive: true, force: true }));
  const spool = join(folder, "shim", "spool.ndjson");
  const events = (): ShimEvent[] =>
    existsSync(spool)
      ? readFileSync(spool, "utf8")
          .split("\n")
          .slice(0, -1)
          .map((line) => JSON.parse(line))
      : [];

  const start = (env: Record<string, string> = {}) => {
    const shim = Bun.spawn([process.execPath, join(import.meta.dir, "lab.ts")], {
      env: { ...process.env, LAB: folder, ...env },
      stdout: "inherit",
      stderr: "pipe",
    });
    clean.push(() => {
      shim.kill("SIGKILL");
      for (const pid of agents()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It ended by itself between the look and the signal.
        }
      }
    });
    return shim;
  };

  const agents = () =>
    readdirSync("/proc").flatMap((pid) => {
      try {
        return /^\d+$/.test(pid) &&
          readFileSync(`/proc/${pid}/environ`, "utf8").includes(`LAB_AGENT=${folder}`)
          ? [Number(pid)]
          : [];
      } catch {
        return [];
      }
    });

  const kinds = () =>
    events().flatMap((one) => (one.is === "activity" || one.is === "ready" ? [] : [one.is]));
  return {
    folder,
    spool,
    events,
    kinds,
    agents,
    start,
    count: (is: ShimEvent["is"]) => events().filter((one) => one.is === is).length,
    last: <K extends ShimEvent["is"]>(is: K) =>
      events().findLast((one): one is Extract<ShimEvent, { is: K }> => one.is === is),
    file: (name: string) => join(folder, "workspace", name),
    /** How often the agent was given a message with this text. */
    given: (text: string) => {
      const projects = join(folder, "home", "projects", "-w");
      const files = existsSync(projects) ? readdirSync(projects) : [];
      return files
        .flatMap((name) => readFileSync(join(projects, name), "utf8").split("\n"))
        .filter((line) => line.includes('"type":"user"') && line.includes(text)).length;
    },
  };
}

/** The server's end of the line. */
export async function line(folder: string, after = 0, hello: object = { token, after }) {
  const path = join(folder, "shim", "control.sock");
  await until(
    "the socket is there",
    () => existsSync(path) && (statSync(path).mode & 0o777) === 0o660,
  );
  const heard: ShimEvent[] = [];
  const main: import("@runvo/protocol").MainCall[] = [];
  const answers = new Map<string, ShimAnswer[]>();
  const socket = connect(path);
  let closed = false;
  let rest = "";
  socket.on("error", () => {});
  socket.on("close", () => {
    closed = true;
  });
  socket.on("data", (data) => {
    const lines = (rest + data).split("\n");
    rest = lines.pop() ?? "";
    for (const text of lines) {
      const said: ShimSays = JSON.parse(text);
      if ("main" in said) main.push(said.main);
      if ("event" in said) heard.push(said.event);
      else if ("answer" in said) {
        const { id, ...answer } = said.answer;
        answers.set(id, [...(answers.get(id) ?? []), answer]);
      }
    }
  });
  clean.push(() => socket.destroy());
  socket.write(`${JSON.stringify(hello)}\n`);
  let number = 0;
  const send = (command: Command, id = `command-${after}-${++number}`) => {
    socket.write(`${JSON.stringify({ id, ...command })}\n`);
    return id;
  };
  return {
    heard,
    main,
    replyMain(reply: import("@runvo/protocol").MainReply) {
      socket.write(JSON.stringify({ mainReply: reply }) + "\n");
    },
    send,
    isClosed: () => closed,
    close: () => socket.destroy(),
    async ask(command: Command, id?: string) {
      const known = id ? (answers.get(id)?.length ?? 0) : 0;
      const sent = send(command, id);
      await until(`an answer to ${command.do}`, () => (answers.get(sent)?.length ?? 0) > known);
      return answers.get(sent)?.at(-1);
    },
  };
}

export const done = { done: true } as const;

export const no = (why: "too_late" | "turn_active" | "newer_turn" | "no_picture") =>
  ({ done: false, why }) as const;
