import { LIVE_PATH, type LiveEvent, type Topic } from "@runvo/api";
import type { LiveLine, Platform } from "./interfaces";
import { box } from "./watched";

type Follower = { topics: Topic[]; got: (event: LiveEvent) => void };
const wants = (follower: Follower, event: LiveEvent) => {
  if (event.is === "log") return follower.topics.some((t) => typeof t === "object" && "log" in t && t.log === event.execution);
  if (event.is === "activity") return follower.topics.some((t) => typeof t === "object" && "activity" in t && t.activity === event.attempt);
  return true;
};

/** One stream for everybody who follows. `renew` hears every event, `broke` every lost connection. */
export function makeLiveLine(server: string, platform: Platform, hooks: { wanted(): boolean; renew(event: LiveEvent): void; broke(): void }) {
  const followers = new Set<Follower>();
  const state = box<ReturnType<LiveLine["state"]["now"]>>("connecting");
  let stream: AsyncIterator<{ number: number; data: string }> | undefined;
  let stopWaiting: (() => void) | undefined;
  let listening = new Set<string>();
  let generation = 0;
  let last: number | undefined;
  /** Something may have happened that this line didn't see. */
  let missed = false;
  let failures = 0;

  const topics = () => [...new Set([...followers].flatMap((f) => f.topics.map((t) => JSON.stringify(t))))].slice(-20);

  function deliver(event: LiveEvent) {
    hooks.renew(event);
    for (const follower of [...followers]) if (wants(follower, event)) follower.got(event);
  }

  function close() {
    generation++;
    void stream?.return?.();
    stream = undefined;
    stopWaiting?.();
    stopWaiting = undefined;
  }

  async function connect() {
    if (stream) missed = true;
    close();
    if (!followers.size || !hooks.wanted()) return;
    if (!platform.online.now()) return state.set("offline");
    if (state.now() !== "connected") state.set("connecting");
    const mine = generation;
    const asked = topics();
    listening = new Set(asked);
    const path = `${server}${LIVE_PATH}?topics=${encodeURIComponent(`[${asked.join(",")}]`)}`;
    try {
      const events = platform.stream(path, last)[Symbol.asyncIterator]();
      stream = events;
      for (let next = await events.next(); mine === generation && !next.done; next = await events.next()) {
        failures = 0;
        // Without the number of an event, the server can't send what was missed: everything is asked again.
        if (missed && last === undefined) deliver({ number: 0, is: "start_over" });
        missed = false;
        state.set("connected");
        // Empty data only says that the line is open.
        if (next.value.data === "") continue;
        const event: LiveEvent = JSON.parse(next.value.data);
        last = event.number;
        deliver(event);
      }
    } catch {
      // A broken line: tried again below.
    }
    if (mine !== generation) return;
    stream = undefined;
    missed = true;
    state.set(platform.online.now() ? "connecting" : "offline");
    stopWaiting = platform.after(Math.min(500 * 2 ** failures++, 15_000), () => void connect());
    hooks.broke();
  }

  const follow: LiveLine["follow"] = (wanted, got) => {
    const follower = { topics: wanted, got };
    followers.add(follower);
    // Several follows in a row make one connection.
    void Promise.resolve().then(() => {
      if (followers.has(follower) && ((!stream && !stopWaiting) || topics().some((t) => !listening.has(t)))) void connect();
    });
    return () => {
      followers.delete(follower);
      if (!followers.size) {
        close();
        last = undefined;
        missed = false;
      }
    };
  };

  return {
    line: { follow, state } satisfies LiveLine,
    /** Connect or stop now, after a change of the network or of the sign-in. */
    sync: () => void connect(),
    behind: () => missed && state.now() !== "connected",
  };
}
