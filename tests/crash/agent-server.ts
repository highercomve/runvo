// The test server, with two things that an agent's crash tests need from outside of the program.
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { Socket } from "node:net";
import { realClock } from "../../apps/server/src/clock";

const { CRASH_BEFORE_DECISION: cut, CRASH_CLOCK: clock } = process.env;
if (!cut || !clock) throw new Error("Missing agent test settings.");

// Dies just before the decision about a permission leaves for the shim.
const write = Socket.prototype.write;
Socket.prototype.write = new Proxy(write, {
  apply(target, socket, args) {
    if (String(args[0]).includes('"do":"decide"') && existsSync(cut)) {
      unlinkSync(cut);
      process.kill(process.pid, "SIGKILL");
    }
    return Reflect.apply(target, socket, args);
  },
});

// Its clock runs ahead by as many milliseconds as the file says, so that nobody waits for minutes.
realClock.now = () => Date.now() + (existsSync(clock) ? Number(readFileSync(clock, "utf8")) : 0);

await import("./server");
