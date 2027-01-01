// The tests of the client. They run in Bun and in a browser, so they use nothing but the client and
// its platform.
import type { LiveEvent } from "@runvo/api";
import { makeClient } from "./client";
import type { Client, Platform, Watched } from "./interfaces";

function equal(got: unknown, wanted: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(wanted))
    throw new Error(`got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`);
}

async function until(done: () => boolean) {
  for (let i = 0; !done(); i++) {
    if (i > 300) throw new Error(`waited too long for ${done}`);
    await new Promise((next) => setTimeout(next, 10));
  }
}

const settle = () => new Promise((next) => setTimeout(next, 100));
const value = <T>(view: Watched<{ is: string; value?: T }>) => view.now().value;

type Seen = {
  writes: { action: string; request: string; csrf: boolean; key: boolean }[];
  done: number;
  reads: string[];
  uploads: string[];
  streams: { after: string | null; topics: string }[];
  keys: [string, string | null][];
};

async function setUp(server: string, real: Platform) {
  const control = async (what: string, body: unknown = {}): Promise<Seen> =>
    JSON.parse(
      (await real.request(`${server}/test/${what}`, { method: "POST", body: JSON.stringify(body) }))
        .body,
    );
  await control("reset");
  await real.keep.set("key", undefined);
  /** Replies of writes to throw away after the server has done the work. */
  const lose = { replies: 0 };
  const streams: { closed: boolean }[] = [];
  const kept: (string | undefined)[] = [];
  // Waits are 100 times shorter.
  const platform: Platform = {
    ...real,
    after: (ms, work) => real.after(ms / 100, work),
    keep: {
      get: real.keep.get,
      set(name, value) {
        kept.push(value);
        return real.keep.set(name, value);
      },
    },
    stream(path, after) {
      const events = real.stream(path, after)[Symbol.asyncIterator]();
      const opened = { closed: false };
      streams.push(opened);
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => events.next(),
          return: async () => {
            opened.closed = true;
            return (await events.return?.()) ?? { done: true, value: undefined };
          },
        }),
      };
    },
    async request(path, options) {
      const reply = await real.request(path, options);
      if (options.method === "POST" && lose.replies > 0) {
        lose.replies--;
        throw new Error("connection lost");
      }
      return reply;
    },
  };
  return {
    client: makeClient(server, platform),
    server,
    platform,
    control,
    lose,
    streams,
    kept,
    seen: () => control("seen"),
  };
}

function follow(client: Client) {
  const got: LiveEvent[] = [];
  const stop = client.live.follow(["overview"], (event) => got.push(event));
  return { got, stop, numbers: () => got.map((e) => `${e.is} ${e.number}`) };
}

const changed = { is: "changed", what: "projects" };
const uuid = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const runTopic = (n: number) => ({ run: uuid(n) as never });
const save = { name: "Site" };

type Case = (world: Awaited<ReturnType<typeof setUp>>) => Promise<void>;

export const cases: Record<string, Case> = {
  async "a lost reply counts once"({ client, lose, seen }) {
    lose.replies = 2;
    equal((await client.call("project.save", save)).ok, true);
    const { writes, done } = await seen();
    equal([writes.length, done, new Set(writes.map((w) => w.request)).size], [3, 1, 1]);
  },
  async "a repeated tap counts once"({ client, seen }) {
    const [a, b] = await Promise.all([
      client.call("project.save", save),
      client.call("project.save", save),
    ]);
    equal(a, b);
    equal((await seen()).writes.length, 1);
    await client.call("project.save", save);
    equal((await seen()).done, 2);
  },
  async "a tap after giving up is still the same one"({ client, lose, seen }) {
    lose.replies = 5;
    const first = await client.call("project.save", save);
    equal(first.ok ? "" : first.problems[0]?.code, "unavailable");
    equal((await client.call("project.save", save)).ok, true);
    equal((await seen()).done, 1);
  },
  async "a write carries the CSRF value, or the key and no CSRF value"({ client, seen }) {
    await client.call("project.save", save);
    equal((await client.session.signIn({ key: "good" })).ok, true);
    await client.call("project.save", { name: "Other" });
    equal(
      (await seen()).writes.map((w) => [w.csrf, w.key]),
      [
        [true, false],
        [false, true],
      ],
    );
  },
  async "after a break the live line gets exactly what it missed"({ client, control, seen }) {
    const line = follow(client);
    await until(() => client.live.state.now() === "connected");
    await control("tell", changed);
    await control("tell", changed);
    await until(() => line.got.length === 2);
    await control("cut");
    await control("tell", changed);
    await control("tell", changed);
    await until(() => line.got.length === 4);
    await settle();
    equal(line.numbers(), ["changed 1", "changed 2", "changed 3", "changed 4"]);
    equal(
      (await seen()).streams.map((s) => s.after),
      [null, "2"],
    );
    line.stop();
  },
  async "a changed pipeline may have a new name, so the waiting starts are asked again"({
    client,
    control,
    seen,
  }) {
    const view = client.watch("start.waiting", {});
    const asked = async () =>
      (await seen()).reads.filter((action) => action === "start.waiting").length;
    await until(() => view.now().is !== "loading" && client.live.state.now() === "connected");
    const before = await asked();
    await control("tell", { is: "changed", what: "pipelines" });
    await settle();
    equal(await asked(), before + 1);
    view.close();
  },
  async "a changed run may have a new name, so the Inbox is asked again"({
    client,
    control,
    seen,
  }) {
    const view = client.watch("inbox.list", {});
    const asked = async () =>
      (await seen()).reads.filter((action) => action === "inbox.list").length;
    await until(() => view.now().is !== "loading" && client.live.state.now() === "connected");
    const before = await asked();
    await control("tell", { is: "run", run: { id: uuid(1), pipeline: uuid(2) } });
    await settle();
    equal(await asked(), before + 1);
    view.close();
  },
  async "a break before the first event asks everything again"({ client, control, seen }) {
    const view = client.watch("project.list", {});
    const line = follow(client);
    await until(() => view.now().is === "ready" && client.live.state.now() === "connected");
    const reads = (await seen()).reads.filter((r) => r === "project.list").length;
    await control("cut");
    await until(() => line.got.length === 1);
    equal(line.got[0]?.is, "start_over");
    await settle();
    equal((await seen()).reads.filter((r) => r === "project.list").length, reads + 1);
    line.stop();
    view.close();
  },
  async "two views share one request and are renewed by news"({ client, control, seen }) {
    const one = client.watch("project.list", {});
    const two = client.watch("project.list", {});
    await until(
      () =>
        one.now().is === "ready" &&
        two.now().is === "ready" &&
        client.live.state.now() === "connected",
    );
    equal((await seen()).reads.filter((r) => r === "project.list").length, 1);
    const late = client.watch("project.list", {});
    equal(late.now().is, "ready");
    late.close();
    await client.call("project.save", save);
    await control("tell", changed);
    await until(() => value(two)?.length === 1);
    equal(value(one)?.length, 1);
    one.close();
    two.close();
  },
  async "news during a request are not lost"({ client, control }) {
    const line = follow(client);
    await until(() => client.live.state.now() === "connected");
    await control("slow");
    const view = client.watch("project.list", {});
    await settle();
    await control("add");
    await control("tell", changed);
    await until(() => value(view)?.length === 1);
    line.stop();
    view.close();
  },
  async "a view keeps its value, marked old, while the line is down"({ client, control }) {
    const view = client.watch("project.list", {});
    await until(() => view.now().is === "ready" && client.live.state.now() === "connected");
    await control("down", { down: true });
    await until(() => {
      const now = view.now();
      return now.is === "ready" && now.old;
    });
    await control("down", { down: false });
    await until(() => {
      const now = view.now();
      return now.is === "ready" && !now.old;
    });
    view.close();
  },
  async "signing in and out"({ client }) {
    await until(() => client.session.state.now() === "signed_in");
    await client.session.signOut();
    equal(client.session.state.now(), "signed_out");
    const view = client.watch("project.list", {});
    await until(() => view.now().is === "failed");
    equal((await client.session.signIn({ key: "bad" })).ok, false);
    equal(client.session.state.now(), "signed_out");
    equal((await client.session.signIn({ password: "right" })).ok, true);
    equal(client.session.state.now(), "signed_in");
    await until(() => view.now().is === "ready");
    view.close();
  },
  async "a server with another API number is refused"({ control, client, seen }) {
    await until(() => client.session.state.now() === "signed_in");
    await control("api", { api: 2 });
    const line = follow(client);
    await until(() => client.live.state.now() === "connected");
    await control("cut");
    await until(() => client.session.state.now() === "update_needed");
    const result = await client.call("project.save", save);
    equal(result.ok, false);
    equal((await seen()).writes.length, 0);
    line.stop();
  },
  async "a file arrives byte for byte, a missing one is an error"({ client }) {
    const parts: number[] = [];
    for await (const part of await client.transfers.download("0" as never)) parts.push(...part);
    equal(parts, [0, 255, 10, 128]);
    const failed = await client.transfers.download("404" as never).then(
      () => false,
      () => true,
    );
    equal(failed, true);
  },
  async "an attachment goes up with the CSRF value and tells how much has gone; what breaks is a sentence"({
    client,
    platform,
    control,
    seen,
  }) {
    const sent: number[] = [];
    const up = (id: string) =>
      client.transfers.upload(id as never, "hello", (bytes) => sent.push(bytes)).answer;
    if (!platform.upload) return equal((await up("1")).ok, false);
    equal(await up("1"), { ok: true, value: { id: "1", name: "hello", size: 5 } });
    equal(sent.at(-1), 5);
    await control("csrf");
    equal((await up("1")).ok, true);
    equal((await seen()).uploads.length, 3);
    equal(await up("junk"), {
      ok: false,
      problems: [{ code: "unavailable", text: "The upload broke off. Try again." }],
    });
    const stopped = client.transfers.upload("1" as never, "hello", () => {});
    stopped.stop();
    equal((await stopped.answer).ok, false);
  },
  async "a terminal shows what comes back"({ client }) {
    const terminal = await client.transfers.terminal("t1");
    terminal.type(new TextEncoder().encode("ls"));
    for await (const shown of terminal.shown) {
      equal(new TextDecoder().decode(shown), "t1: ls");
      break;
    }
    terminal.close();
  },
};

Object.assign(cases, {
  async "what was loaded before the first line is asked again once there is one"({
    server,
    platform,
    control,
  }) {
    let online = false;
    let tell = (_online: boolean) => {};
    const client = makeClient(server, {
      ...platform,
      online: {
        now: () => online,
        changed(changed) {
          tell = changed;
          return () => {};
        },
      },
    });
    const view = client.watch("project.list", {});
    await until(() => view.now().is === "ready");
    await control("add");
    online = true;
    tell(true);
    await until(() => value(view)?.length === 1);
    view.close();
  },
  async "a late status answer does not undo a sign-out or a sign-in"({ client, control }) {
    const line = follow(client);
    await until(() => client.live.state.now() === "connected");
    await control("slow_status");
    await control("cut");
    await settle();
    await client.session.signOut();
    await new Promise((next) => setTimeout(next, 500));
    equal(client.session.state.now(), "signed_out");
    line.stop();
  },
  async "a key is tried on its own before it is kept or used"({ client, seen, kept }) {
    await until(() => client.session.state.now() === "signed_in");
    const [trial] = await Promise.all([
      client.session.signIn({ key: "bad" }),
      client.call("project.list", {}),
    ]);
    equal(trial.ok, false);
    equal(client.session.state.now(), "signed_in");
    equal(kept, []);
    equal(
      (await seen()).keys.filter(([, key]) => key !== null).map(([action]) => action),
      ["person.me"],
    );
    equal((await client.session.signIn({ key: "good" })).ok, true);
    equal(kept, ["good"]);
  },
  async "a handler that throws does not end the live line"({ client, control, seen }) {
    const fail = () => {
      throw new Error("a bug in a screen");
    };
    client.live.state.changed(fail);
    const stopFailing = client.live.follow(["overview"], fail);
    const line = follow(client);
    await until(() => client.live.state.now() === "connected");
    await control("tell", changed);
    await control("tell", changed);
    await until(() => line.got.length === 2);
    await settle();
    equal((await seen()).streams.length, 1);
    stopFailing();
    line.stop();
  },
  async "every stream that is given up is closed"({ client, control, streams }) {
    const line = follow(client);
    await until(() => client.live.state.now() === "connected");
    await control("junk");
    await until(() => streams.length === 2 && client.live.state.now() === "connected");
    await control("cut");
    await until(() => streams.length === 3 && client.live.state.now() === "connected");
    line.stop();
    equal(
      streams.map((s) => s.closed),
      [true, true, true],
    );
  },
  async "beyond 20 topics the newest follow is heard and a dropped one comes back"({
    client,
    control,
    seen,
  }) {
    const log = client.watch("run.log", { execution: uuid(999) as never, from: 0 });
    const old = () => {
      const now = log.now();
      return now.is === "ready" && now.old;
    };
    await until(() => log.now().is === "ready" && client.live.state.now() === "connected");
    await control("tell", changed);
    await settle();
    const heard = async () => (await seen()).streams.at(-1)?.topics ?? "";
    const reads = async () => (await seen()).reads.filter((r) => r === "run.log").length;
    const stops = Array.from({ length: 20 }, (_, n) => client.live.follow([runTopic(n)], () => {}));
    await until(old);
    stops.push(
      client.live.follow([runTopic(0)], () => {}),
      client.live.follow([runTopic(20)], () => {}),
    );
    await settle();
    const full = await heard();
    equal(
      [full.includes(uuid(0)), full.includes(uuid(20)), full.includes(uuid(999))],
      [true, true, false],
    );
    const before = await reads();
    for (const stop of stops) stop();
    await until(() => !old() && client.live.state.now() === "connected");
    await settle();
    equal((await heard()).includes(uuid(999)), true);
    equal(await reads(), before + 1);
    log.close();
  },
  async "after a sign-out an open write gets a new id"({ client, lose, seen }) {
    lose.replies = 5;
    await client.call("project.save", save);
    await client.session.signOut();
    await client.session.signIn({ password: "right" });
    equal((await client.call("project.save", save)).ok, true);
    const writes = (await seen()).writes.filter((w) => w.action === "project.save");
    equal(new Set(writes.map((w) => w.request)).size, 2);
  },
  async "after the server says signed out an open write gets a new id"({
    client,
    control,
    lose,
    seen,
  }) {
    lose.replies = 5;
    await client.call("project.save", save);
    await control("sign_out");
    await client.call("project.list", {});
    await client.session.signIn({ password: "right" });
    await client.call("project.save", save);
    const writes = (await seen()).writes.filter((w) => w.action === "project.save");
    equal(new Set(writes.map((w) => w.request)).size, 2);
  },
  async "the live line is not connected when no line is open"({ client }) {
    const line = follow(client);
    await until(() => client.live.state.now() === "connected");
    line.stop();
    equal(client.live.state.now(), "connecting");
    const again = follow(client);
    await until(() => client.live.state.now() === "connected");
    await client.session.signOut();
    equal(client.live.state.now(), "connecting");
    again.stop();
  },
  async "a stale CSRF value is fetched again and the write sent once more"({
    client,
    control,
    seen,
  }) {
    await client.call("project.save", save);
    await control("csrf");
    equal((await client.call("project.save", { name: "Other" })).ok, true);
    const writes = (await seen()).writes;
    equal(
      writes.map((w) => w.csrf),
      [true, false, true],
    );
    equal(writes[1]?.request, writes[2]?.request);
  },
  async "a redirect is refused"({ platform, server }) {
    const refused = await platform.request(`${server}/api/moved`, { method: "GET" }).then(
      () => false,
      () => true,
    );
    equal(refused, true);
  },
  async "a loaded view shows nothing after a sign-out"({ client }) {
    await client.call("project.save", save);
    const view = client.watch("project.list", {});
    await until(() => view.now().is === "ready");
    await client.session.signOut();
    equal(view.now().is === "ready", false);
    await until(() => view.now().is === "failed");
    view.close();
  },
} satisfies Record<string, Case>);

export async function run(name: string, server: string, platform: Platform) {
  const test = cases[name];
  if (!test) throw new Error(`no case ${name}`);
  await test(await setUp(server, platform));
}
