// The tests of the client. They run in Bun and in a browser, so they use nothing but the client and its platform.
import type { LiveEvent } from "@runvo/api";
import { makeClient } from "./client";
import type { Client, Platform, Watched } from "./interfaces";

function equal(got: unknown, wanted: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(wanted)) throw new Error(`got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`);
}
async function until(done: () => boolean) {
  for (let i = 0; !done(); i++) {
    if (i > 300) throw new Error(`waited too long for ${done}`);
    await new Promise((next) => setTimeout(next, 10));
  }
}
const settle = () => new Promise((next) => setTimeout(next, 100));
const value = <T>(view: Watched<{ is: string; value?: T }>) => view.now().value;

type Seen = { writes: { action: string; request: string; csrf: boolean; key: boolean }[]; done: number; reads: string[]; streams: { after: string | null; topics: string }[] };

async function setUp(server: string, real: Platform) {
  const control = async (what: string, body: unknown = {}): Promise<Seen> => JSON.parse((await real.request(`${server}/test/${what}`, { method: "POST", body: JSON.stringify(body) })).body);
  await control("reset");
  await real.keep.set("key", undefined);
  /** Replies of writes to throw away after the server has done the work. */
  const lose = { replies: 0 };
  // Waits are 100 times shorter.
  const platform: Platform = {
    ...real,
    after: (ms, work) => real.after(ms / 100, work),
    async request(path, options) {
      const reply = await real.request(path, options);
      if (options.method === "POST" && lose.replies > 0) {
        lose.replies--;
        throw new Error("connection lost");
      }
      return reply;
    },
  };
  return { client: makeClient(server, platform), control, lose, seen: () => control("seen") };
}

function follow(client: Client) {
  const got: LiveEvent[] = [];
  const stop = client.live.follow(["overview"], (event) => got.push(event));
  return { got, stop, numbers: () => got.map((e) => `${e.is} ${e.number}`) };
}
const changed = { is: "changed", what: "projects" };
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
    const [a, b] = await Promise.all([client.call("project.save", save), client.call("project.save", save)]);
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
    await until(() => one.now().is === "ready" && two.now().is === "ready" && client.live.state.now() === "connected");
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

export async function run(name: string, server: string, platform: Platform) {
  const test = cases[name];
  if (!test) throw new Error(`no case ${name}`);
  await test(await setUp(server, platform));
}
