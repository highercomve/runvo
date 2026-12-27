// The program "server". `./setup` has made the database before.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { connectRunner } from "@runvo/backend";
import { openFiles, openLogs, openStore } from "@runvo/db";
import { openInstallation } from "@runvo/installation";
import { RUNNER_SOCKET } from "@runvo/protocol";
import { makeServices } from "@runvo/services";
import { realClock } from "./clock";
import { serveLocked } from "./locked";
import { type At, serve } from "./web";

const uid = process.getuid?.();
if (uid === 0 || uid === 1000) {
  console.error(`Refusing to start the server as user ${uid}. Run it as user 2000.`);
  process.exit(1);
}

const env = (name: string, fallback: string): string => process.env[name] ?? fallback;
const data = env("RUNVO_DATA", "/data");
const hostname = env("RUNVO_BIND", "127.0.0.1");
const port = Number(env("RUNVO_PORT", "8080"));
const listeners: At[] = [{ listener: "local", address: env("RUNVO_ADDRESS", `http://localhost:${port}`), port, hostname }];
const privateAddress = process.env.RUNVO_PRIVATE_ADDRESS;
if (privateAddress) listeners.push({ listener: "private", address: privateAddress, port: Number(env("RUNVO_PRIVATE_PORT", "8081")), hostname });

const pages = join(import.meta.dir, "../../web/dist");
const socket = env("RUNVO_RUNNER_SOCKET", RUNNER_SOCKET);

/** What is wrong with the volumes, if anything. Into one of another installation nothing is written. */
async function wrongVolumes(): Promise<string | undefined> {
  const installation = openInstallation(env("RUNVO_INSTALLATION", ""));
  const run = await installation.check("run", dirname(socket));
  if (!run.ok) return run.problems[0]?.text;
  const held = await installation.hold("app", data);
  if (!held.ok) return held.problems[0]?.text;
  return existsSync(join(data, "app.db")) ? undefined : "The app's database is missing.";
}
const wrong = await wrongVolumes();
if (wrong !== undefined) {
  console.error(`Locked: ${wrong}`);
  for (const at of listeners) serveLocked(wrong, at);
  // Nothing else may run. It stays up to say what is wrong.
  await new Promise(() => {});
}

const store = openStore(join(data, "app.db"));
const files = openFiles(join(data, "files"));
const backend = connectRunner(socket);
const services = makeServices({ store, files, logs: openLogs(join(data, "logs")), backend, clock: realClock });

const code = services.people.setUpCode();
// The one code that is meant to be read in the log.
if (code) console.log(`Setup code, valid for 15 minutes: ${code}`);

const web = { services, store, files, pages, clock: realClock };
const servers = await Promise.all(listeners.map((at) => serve(web, at)));
for (const at of listeners) console.log(`Listening for ${at.address}`);

await services.runs.reconcile();
const work = services.runs.work();

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    for (const server of servers) server.stop();
    await work.stop();
    store.close();
    process.exit(0);
  });
