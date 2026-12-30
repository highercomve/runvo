// Seed a disposable owner before running the real server. The setup code stays in this process.
import { join } from "node:path";
import { realClock } from "../../apps/server/src/clock";
import { connectRunner } from "../../packages/backend/src";
import { openFiles, openLogs } from "../../packages/db/src";
import { openStore } from "../../packages/db/src/store";
import { makeServices } from "../../packages/services/src";

const data = process.env.RUNVO_DATA;
const socket = process.env.RUNVO_RUNNER_SOCKET;
if (!data || !socket) throw new Error("Missing server test settings.");
const store = openStore(join(data, "app.db"), 0);
try {
  const files = openFiles(join(data, "files"));
  const services = makeServices({
    store,
    files,
    logs: openLogs(join(data, "logs")),
    backend: connectRunner(socket),
    clock: realClock,
  });
  const code = services.people.setUpCode();
  if (code) {
    const owner = await services.people.open(
      { code, name: "C1 fixture owner", password: "C1 disposable owner password" },
      "local",
      "127.0.0.1",
    );
    if (!owner.ok) throw new Error("The test owner could not be created.");
  }
} finally {
  store.close();
}
// The program refuses the user of the steps. Here everything runs as the one who tests.
process.getuid = () => 2000;
await import("../../apps/server/src/main");
