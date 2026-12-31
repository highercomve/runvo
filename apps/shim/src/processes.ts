import { readdirSync, readFileSync } from "node:fs";

export type Running = {
  pid: number;
  parent: number /** With the time it began, since the system uses a number again. */;
  key: string;
  command: string;
};

/** Every process of this user that still runs. */
export function processesOf(user: number): Running[] {
  return readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/.test(pid)) return [];
    try {
      const owner = /^Uid:\t(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
      if (Number(owner) !== user) return [];
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The name in brackets can hold anything; the fields after it are state, parent, … and the
      // 20th is the time it began.
      const [state, parent, ...fields] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state === "Z") return [];
      return [
        {
          pid: Number(pid),
          parent: Number(parent),
          key: `${pid} ${fields[17]}`,
          command: readFileSync(`/proc/${pid}/cmdline`, "utf8"),
        },
      ];
    } catch {
      return []; // It has just ended.
    }
  });
}

/** Ends what `list` shows until nothing is left, also what these processes start meanwhile. */
export async function endAll(list: () => Running[]): Promise<void> {
  for (let round = 0; round < 100; round++) {
    const left = list();
    if (!left.length) return;
    for (const { pid } of left) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has just ended.
      }
    }
    await Bun.sleep(20);
  }
  console.error("Some processes of the agent can't be ended.");
}
