// The program that an agent's container runs. It starts as root; the CLI runs as the agent's user, without rights.
import { extname, join } from "node:path";
import { drivers } from "@runvo/agents/drivers";
import { AGENT_USER, SHIM_ATTACHMENTS, SHIM_FOLDER } from "@runvo/protocol";
import { callerOf } from "./caller";
import { processesOf } from "./processes";
import { startShim } from "./shim";
import { spawnWith } from "./spawn";

// Everything of user 1000 is ended after each turn. Outside of a container that would be a person.
if (process.getuid?.() !== 0) throw new Error("The shim runs only as root, in an agent's container.");
process.umask(0o022);
const asAgent = ["setpriv", `--reuid=${AGENT_USER}`, `--regid=${AGENT_USER}`, "--clear-groups", "--inh-caps=-all", "--no-new-privs"];

const shim = startShim({
  folder: SHIM_FOLDER,
  workspace: process.cwd(),
  attachments: SHIM_ATTACHMENTS,
  drivers,
  spawn: spawnWith(asAgent),
  processes: () => processesOf(AGENT_USER),
  askCommand: [process.execPath, join(import.meta.dir, `ask${extname(import.meta.path)}`), "runvo-ask"],
  askSocket: "runvo-ask",
  mayCall: (caller) => {
    const user = callerOf(caller);
    return user !== undefined && user !== AGENT_USER;
  },
});
process.on("SIGTERM", shim.stop);
process.on("SIGINT", shim.stop);
process.exit(await shim.code);
