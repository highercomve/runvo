import { LIVE_PATH, type LiveEvent, type Topic } from "@runvo/api";
import type { LiveLine, Platform, StreamItem } from "./interfaces";
import { box, safely } from "./watched";

/**
 * `back` is called when a topic of this follower is heard again after the line had no place for it.
 */
type Follower = { topics: Topic[]; got: (event: LiveEvent) => void; back: () => void };

const wants = (follower: Follower, event: LiveEvent) => {
  if (event.is === "log")
    return follower.topics.some(
      (t) => typeof t === "object" && "log" in t && t.log === event.execution,
    );
  if (event.is === "activity")
    return follower.topics.some(
      (t) => typeof t === "object" && "activity" in t && t.activity === event.attempt,
    );
  return true;
};

/**
 * One stream for everybody who follows. `renew` hears every event, `broke` every lost connection,
 * `restored` the line after it.
 */
export function makeLiveLine(
  server: string,
  platform: Platform,
  hooks: { wanted(): boolean; renew(event: LiveEvent): void; broke(): void; restored(): void },
) {
  const followers = new Set<Follower>();
  const state = box<ReturnType<LiveLine["state"]["now"]>>("connecting");
  let stream: AsyncIterator<StreamItem> | undefined;
  let stopWaiting: (() => void) | undefined;
  let listening = new Set<string>();
  /** Followed, but the server takes only 20 topics. */
  const dropped = new Set<string>();
  /** Goes up when `dropped` changes. */
  const places = box(0);
  let generation = 0;
  let last: number | undefined;
  /** Something may have happened that this line didn't see. */
  let missed = false;
  /** The connection was lost, not just changed. */
  let broken = false;
  let failures = 0;

  /** Those of the newest follows first. */
  const topics = () => [
    ...new Set([...followers].reverse().flatMap((f) => f.topics.map((t) => JSON.stringify(t)))),
  ];

  const outdated = () =>
    topics()
      .slice(0, 20)
      .some((t) => !listening.has(t));

  function leaveOut() {
    const all = topics();
    const before = [...dropped].join();
    for (const topic of dropped) if (!all.includes(topic)) dropped.delete(topic);
    for (const topic of all) if (!listening.has(topic)) dropped.add(topic);
    if ([...dropped].join() !== before) places.set(places.now() + 1);
  }

  function takeBack() {
    const back = new Set([...dropped].filter((t) => listening.has(t)));
    if (!back.size) return;
    for (const topic of back) dropped.delete(topic);
    for (const follower of [...followers])
      if (follower.topics.some((t) => back.has(JSON.stringify(t)))) safely(follower.back);
    places.set(places.now() + 1);
  }

  function deliver(event: LiveEvent) {
    hooks.renew(event);
    for (const follower of [...followers])
      if (wants(follower, event)) safely(() => follower.got(event));
  }

  function close() {
    generation++;
    void stream?.return?.();
    stream = undefined;
    stopWaiting?.();
    stopWaiting = undefined;
    state.set("connecting");
  }

  async function connect() {
    if (stream) missed = true;
    close();
    if (!followers.size || !hooks.wanted()) return;
    if (!platform.online.now()) {
      // Views load without a line too, and may be old once it comes.
      missed = true;
      broken = true;
      return state.set("offline");
    }
    const mine = generation;
    const asked = topics().slice(0, 20);
    listening = new Set(asked);
    leaveOut();
    const path = `${server}${LIVE_PATH}?topics=${encodeURIComponent(`[${asked.join(",")}]`)}`;
    let events: typeof stream;
    try {
      events = platform.stream(path, last)[Symbol.asyncIterator]();
      stream = events;
      for (
        let next = await events.next();
        mine === generation && !next.done;
        next = await events.next()
      ) {
        failures = 0;
        // Without the number of an event, the server can't send what was missed: everything is
        // asked again.
        if (missed && last === undefined) deliver({ number: 0, is: "start_over" });
        const lost = broken;
        missed = false;
        broken = false;
        takeBack();
        state.set("connected");
        if (lost) hooks.restored();
        // Empty data only says that the line is open.
        if (next.value.data === "") {
          last ??= next.value.checkpoint;
          continue;
        }
        const event: LiveEvent = JSON.parse(next.value.data);
        last = event.number;
        deliver(event);
      }
    } catch {
      // A broken line: tried again below.
    } finally {
      void events?.return?.();
    }
    if (mine !== generation) return;
    stream = undefined;
    missed = true;
    broken = true;
    state.set(platform.online.now() ? "connecting" : "offline");
    stopWaiting = platform.after(Math.min(500 * 2 ** failures++, 15_000), () => void connect());
    hooks.broke();
  }

  // Several changes in a row make one connection.
  const later = (work: () => void) => void Promise.resolve().then(work);

  function follow(
    wanted: Topic[],
    got: Follower["got"],
    back = () => got({ number: 0, is: "start_over" }),
  ) {
    const follower = { topics: wanted, got, back };
    followers.add(follower);
    later(() => {
      if (followers.has(follower) && ((!stream && !stopWaiting) || outdated())) void connect();
    });
    return () => {
      followers.delete(follower);
      if (followers.size) {
        later(() => {
          if (outdated()) void connect();
        });
        return;
      }
      close();
      dropped.clear();
      last = undefined;
      missed = false;
      broken = false;
    };
  }

  return {
    line: { follow: (wanted, got) => follow(wanted, got), state } satisfies LiveLine,
    follow,
    places,
    /** Connect or stop now, after a change of the network or of the sign-in. */
    sync: () => void connect(),
    /** Whether news about this topic may be missing. */
    behind: (topic: Topic) => broken || dropped.has(JSON.stringify(topic)),
  };
}
