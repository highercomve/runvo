// The program "runner".
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Problem } from "@runvo/core";
import { openInstallation } from "@runvo/installation";
import type { RunnerRequests } from "@runvo/protocol";
import { LABEL, PROXY_SOCKET, RUNNER_SOCKET } from "@runvo/protocol";
import { connectProxy, makeContainers, makeDisk, makeGate, makeImages, makeJournal, makeLockedRunner, makeNetworks, makeRunner, makeStepFiles, type RunnerSettings } from "@runvo/runner";
import { serve } from "./socket";

const { env } = process;
function needed(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} isn't set.`);
  return value;
}
const installationId = needed("RUNVO_INSTALLATION");
const runnerFolder = needed("RUNVO_RUNNER_FOLDER");
const socket = env.RUNVO_RUNNER_SOCKET ?? RUNNER_SOCKET;
const settings: RunnerSettings = {
  installation: installationId,
  dockerSocket: env.RUNVO_DOCKER_SOCKET ?? "/var/run/docker.sock",
  database: join(runnerFolder, "runner.db"),
  filesFolder: needed("RUNVO_FILES_FOLDER"),
  filesVolume: needed("RUNVO_FILES_VOLUME"),
  proxySocket: env.RUNVO_PROXY_SOCKET ?? PROXY_SOCKET,
  proxyContainer: needed("RUNVO_PROXY_CONTAINER"),
  // `RUNVO_LABELS`: more labels as JSON, for tests.
  labels: { ...JSON.parse(env.RUNVO_LABELS ?? "{}"), [LABEL.installation]: installationId, [LABEL.role]: "execution" },
  graceSeconds: 10,
  helperImage: needed("RUNVO_HELPER_IMAGE"),
  // Not set means that nobody knows it yet; empty means that there is none.
  ...(env.RUNVO_OUTSIDE_ADDRESSES !== undefined && { outsideAddresses: env.RUNVO_OUTSIDE_ADDRESSES.split(",").filter(Boolean) }),
};

const containers = makeContainers(settings, settings.helperImage);
const installation = openInstallation(installationId);
const locked = (why: string): RunnerRequests => {
  console.error(`Locked: ${why}`);
  return makeLockedRunner(containers, why, settings.graceSeconds);
};
async function start(): Promise<RunnerRequests> {
  for (const [volume, folder] of [
    ["runner", runnerFolder],
    ["files", settings.filesFolder],
  ] as const) {
    const fits = await installation.check(volume, folder);
    if (!fits.ok) return locked(wordsOf(fits));
  }
  // Another runner that is still alive is no reason to stop its work: this one just ends.
  const held = await installation.hold("runner", runnerFolder);
  if (!held.ok) throw new Error(wordsOf(held));
  if (!existsSync(settings.database)) return locked("The runner's database is missing.");
  const parts = {
    journal: makeJournal(settings),
    containers,
    images: makeImages(settings),
    networks: makeNetworks(settings, connectProxy(settings.proxySocket)),
    files: makeStepFiles(settings, containers.helper),
    disk: makeDisk(settings),
  };
  const gate = makeGate(parts);
  await gate.atBoot();
  return makeRunner({ ...parts, gate }, settings.graceSeconds);
}
const wordsOf = ({ problems }: { problems: Problem[] }) => problems.map((problem) => problem.text).join(" ");

// Into a volume of another installation nothing is written, also no socket.
const run = await installation.check("run", dirname(socket));
if (run.ok) await serve(socket, await start(), [Number(env.RUNVO_SERVER_USER ?? 2000)]);
else locked(wordsOf(run));
