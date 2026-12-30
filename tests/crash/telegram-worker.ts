import { join } from "node:path";
import { realClock } from "../../apps/server/src/clock";
import { telegramConnect } from "../../packages/connectors/src";
import { id } from "../../packages/core/src";
import { openStore, openVault } from "../../packages/db/src";
import { makeServices, pollTelegram } from "../../packages/services/src";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs } from "../fakes/src";

if (import.meta.main) {
  const env = process.env;
  const root = env.RUNVO_TEST_TELEGRAM_ROOT;
  const remote = env.RUNVO_TEST_TELEGRAM_REMOTE;
  const cookie = env.RUNVO_TEST_TELEGRAM_COOKIE;
  if (!root || !remote || !cookie) throw new Error("Missing Telegram crash fixture settings.");
  const store = openStore(join(root, "app.db"), undefined, 1024 * 1024);
  const key = openVault(store, root);
  if (!key.ok) throw new Error("Cannot read fixture vault.");
  const timer = fakeClock(Number(env.RUNVO_TEST_TELEGRAM_TIME));
  const clock = { ...timer, newId: realClock.newId };
  const backend = fakeBackend();
  const ports = {
    store,
    clock,
    backend,
    files: fakeFiles(),
    logs: fakeLogs(),
    vault: key.value,
    telegram: {
      connect: telegramConnect((url, init) =>
        fetch(new URL(new URL(url).pathname.split("/").at(-1) ?? "", remote), init),
      ),
    },
  };
  const services = makeServices(ports);
  const session = services.people.callerOf({ cookie, write: false }, "local");
  if (!session.ok) throw new Error("Cannot open fixture session.");
  const who = {
    caller: session.value,
    session: cookie,
    listener: "local" as const,
    address: "local",
  };
  const ask = env.RUNVO_TEST_TELEGRAM_ASK
    ? id<"ask">().parse(env.RUNVO_TEST_TELEGRAM_ASK)
    : undefined;
  const basis = env.RUNVO_TEST_TELEGRAM_BASIS ?? "";

  async function start() {
    await services.runs.reconcile();
    services.runs.work();
    pollTelegram(ports, () => services.system.locked() !== undefined);
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.method === "POST" && ask) {
        if (env.RUNVO_TEST_TELEGRAM_HOLD_APP) {
          // Keep the app request in flight while Telegram reaches the armed write boundary.
          process.send?.("app waiting");
          await new Promise(() => {});
        }
        const reply = await services.door.handle(
          who,
          "inbox.approve",
          { id: ask, basis, approve: true },
          id<"request">().parse(clock.newId()),
        );
        if (env.RUNVO_TEST_TELEGRAM_APP_FIRST) await start();
        return Response.json(reply);
      }
      const launches = [...backend.executions.values()].filter(
        ({ spec }) => spec.script === "echo shipped",
      ).length;
      const answer = ask && store.read((tx) => tx.table("asks").get(ask)?.answer);
      return Response.json({ launches, answer });
    },
  });
  setInterval(() => timer.pass(250), 5);
  if (!env.RUNVO_TEST_TELEGRAM_APP_FIRST) await start();
  process.send?.(server.url.href);
}
