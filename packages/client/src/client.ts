import { API, filePath, type Operations, pathOf, terminalPath } from "@runvo/api";
import { type Action, ok, type Problem, refuse } from "@runvo/core";
import { headersOf, makeCalls, type Proof } from "./calls";
import type { Calls, MakeClient, Session, Transfers } from "./interfaces";
import { makeLiveLine } from "./live";
import { makeViews } from "./views";
import { box } from "./watched";

export class DownloadRefused extends Error {
  constructor(readonly problems: Problem[]) {
    super("The server refused the download.");
  }
}

/** The name under which a key is kept. A platform without cookies reads it for its streams and sockets. */
export const KEY = "key";
const updateNeeded = () => refuse("unavailable", "This app doesn't fit the server. Update needed.");

export const makeClient: MakeClient = (address, platform) => {
  const server = address.replace(/\/$/, "");
  const proof: Proof = {};
  const state = box<ReturnType<Session["state"]["now"]>>("unknown");
  /** Goes up with each sign-in and sign-out: a status asked before no longer counts. */
  let changes = 0;
  const signedOut = () => {
    changes++;
    if (state.now() !== "update_needed") state.set("signed_out");
  };
  const calls = makeCalls(server, platform, proof, signedOut);
  const ready = platform.keep.get(KEY).then((key) => {
    proof.key = key;
  });

  let checked: Promise<void> | undefined;
  const check = () => {
    checked ??= ready.then(async () => {
      const asked = changes;
      const key = proof.key;
      let status = await calls.once("system.status", {}, "");
      let signedIn: boolean | undefined;
      if (key && status && !status.ok && status.problems[0]?.code === "not_found") {
        status = await calls.once("system.status", {}, "", {});
        signedIn = (await calls.tryKey(key)).ok;
      }
      if (!status?.ok) checked = undefined;
      else if (status.value.api !== API) state.set("update_needed");
      else if (asked === changes)
        state.set((signedIn ?? status.value.signedIn) ? "signed_in" : "signed_out");
    });
    return checked;
  };

  const recheck = () => {
    checked = undefined;
    void check();
  };

  const call: Calls["call"] = async <A extends Action>(
    action: A,
    input: Operations[A]["in"],
    request?: string,
    operation?: { confirm?: string; prepare?: object },
  ) => {
    await check();
    if (state.now() === "update_needed") return updateNeeded();
    const result = await calls.call(action, input, request, operation);
    if (result.ok && (action === "inbox.ignore" || action === "inbox.move_back"))
      views.inboxChanged();
    return result;
  };

  const live = makeLiveLine(server, platform, {
    wanted: () => state.now() === "signed_in",
    renew: (event) => views.renew(event),
    broke: recheck,
    restored: () => views.retryFailed(),
  });
  const views = makeViews(call, live);

  let before = state.now();
  state.changed(() => {
    const now = state.now();
    if (now === "signed_out") calls.forget();
    if (now === "signed_out" || now === "update_needed" || before === "signed_out") {
      live.sync();
      views.forget();
    } else if (now === "signed_in" && before !== "signed_in") {
      live.sync();
    }
    before = now;
  });
  platform.online.changed((online) => {
    live.sync();
    if (online) recheck();
  });
  void check();

  const session: Session = {
    state,
    async signIn(given) {
      await check();
      if (state.now() === "update_needed") return updateNeeded();
      if ("key" in given) {
        const me = await calls.tryKey(given.key);
        if (!me.ok) return me;
        proof.key = given.key;
        await platform.keep.set(KEY, given.key);
      } else {
        const result = await calls.call("person.sign_in", given);
        if (!result.ok) return result;
      }
      changes++;
      proof.csrf = undefined;
      state.set("signed_in");
      return ok(null);
    },
    async signOut(options = {}) {
      await ready;
      // A key is only forgotten here. A cookie counts as gone once the server says so.
      if (!proof.key) {
        const result = await calls.call("person.sign_out", options);
        if (!result.ok && result.problems[0]?.code !== "signed_out") return result;
      }
      proof.key = undefined;
      proof.csrf = undefined;
      await platform.keep.set(KEY, undefined);
      signedOut();
      return ok(null);
    },
  };

  const transfers: Transfers = {
    upload(file, bytes, sent) {
      let stopped = false;
      let stop = () => {};
      const answer = calls.upload(file, async (path, headers) => {
        if (stopped || !platform.upload) throw new Error("nothing is sent");
        const going = platform.upload(path, bytes, headers, sent);
        stop = going.stop;
        return going.reply;
      });
      return {
        answer,
        stop() {
          stopped = true;
          stop();
        },
      };
    },
    async download(file) {
      await ready;
      return platform.download(server + filePath(file), headersOf(proof));
    },
    async downloadKnowledge(input) {
      await ready;
      return platform.download(
        `${server}${pathOf("knowledge.export")}?input=${encodeURIComponent(JSON.stringify(input))}`,
        headersOf(proof),
      );
    },
    async terminal(id) {
      const socket = await platform.socket(`${server}${terminalPath(id)}`);
      return {
        type: (keys) => socket.send(keys),
        resize: (columns, rows) => socket.send(JSON.stringify({ columns, rows })),
        shown: socket.received,
        close: () => socket.close(),
      };
    },
  };

  return { call, watch: views.watch, live: live.line, transfers, session };
};
