// The program "runner".
import { dirname, join } from "node:path";
import type { Problem } from "@runvo/core";
import { openInstallation } from "@runvo/installation";
import type { RunnerRequests } from "@runvo/protocol";
import { AGENT_HOMES, LABEL, PROXY_SOCKET, RUNNER_SOCKET, runningVersion } from "@runvo/protocol";
import {
  agentFiles,
  askVersions,
  connectProxy,
  journalProblem,
  makeContainers,
  makeDisk,
  makeGate,
  makeImages,
  makeJournal,
  makeLockedRunner,
  makeNetworks,
  makeRunner,
  makeStepFiles,
  type RunnerSettings,
  toolFiles,
} from "@runvo/runner";
import { runnerExtraLabels } from "./labels";
import { outsideAddresses } from "./outside";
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
  sharedFolder: env.RUNVO_AGENT_SHARED_FOLDER,
  filesFolder: needed("RUNVO_FILES_FOLDER"),
  filesVolume: needed("RUNVO_FILES_VOLUME"),
  proxySocket: env.RUNVO_PROXY_SOCKET ?? PROXY_SOCKET,
  proxyContainer: needed("RUNVO_PROXY_CONTAINER"),
  // `RUNVO_LABELS`: more labels as JSON, for tests.
  labels: {
    ...runnerExtraLabels(env.RUNVO_LABELS),
    [LABEL.installation]: installationId,
    [LABEL.role]: "execution",
  },
  graceSeconds: 10,
  helperImage: needed("RUNVO_HELPER_IMAGE"),
  toolLoginsFolder: env.RUNVO_TOOL_LOGINS_FOLDER,
  ...(env.RUNVO_TOOL_GH_IMAGE &&
    env.RUNVO_TOOL_LOGINS_FOLDER && {
      gh: { image: env.RUNVO_TOOL_GH_IMAGE, folder: env.RUNVO_TOOL_LOGINS_FOLDER },
    }),
  ...(env.RUNVO_TOOL_GLAB_IMAGE &&
    env.RUNVO_TOOL_LOGINS_FOLDER && {
      glab: { image: env.RUNVO_TOOL_GLAB_IMAGE, folder: env.RUNVO_TOOL_LOGINS_FOLDER },
    }),
  agent: {
    homes: Object.fromEntries(
      Object.keys(AGENT_HOMES).flatMap((cli) => {
        const prefix = `RUNVO_AGENT_${cli.toUpperCase()}`;
        const image = env[`${prefix}_IMAGE`];
        const homeFolder = env[`${prefix}_FOLDER`];
        return image && homeFolder ? [[cli, { image, homeFolder }]] : [];
      }),
    ),
    runFolder: dirname(socket),
    serverGroup: Number(env.RUNVO_SERVER_USER ?? 2000),
  },
  ...outsideAddresses(env.RUNVO_OUTSIDE_ADDRESSES),
};

const containers = makeContainers(settings, settings.helperImage);
const installation = openInstallation(installationId);
const build = runningVersion();

const locked = (why: string): Omit<RunnerRequests, "versions"> => {
  console.error(`Locked: ${why}`);
  return makeLockedRunner(containers, why, settings.graceSeconds);
};

async function start(): Promise<Omit<RunnerRequests, "versions">> {
  for (const [volume, folder] of [
    ["runner", runnerFolder],
    ["files", settings.filesFolder],
  ] as const) {
    const fits = await installation.check(volume, folder);
    if (!fits.ok) return locked(wordsOf(fits));
  }
  if (settings.sharedFolder) {
    const fits = await installation.check("agent-shared", settings.sharedFolder);
    if (!fits.ok) return locked(wordsOf(fits));
  }
  // Before the lock file, so that nothing at all is written.
  const wrong = journalProblem(settings);
  if (wrong) return locked(wrong);
  // Another runner that is still alive is no reason to stop its work: this one just ends.
  const held = await installation.hold("runner", runnerFolder);
  if (!held.ok) throw new Error(wordsOf(held));
  for (const name of [
    ...Object.keys(settings.agent?.homes ?? {}).map((cli) => `agent-home-${cli}`),
    ...(settings.toolLoginsFolder || settings.gh || settings.glab ? ["tool-logins"] : []),
  ]) {
    const response = await fetch(`http://docker/v1.48/volumes/${installationId}-${name}`, {
      unix: settings.dockerSocket,
    });
    const volume: unknown = response.ok ? await response.json() : undefined;
    if (
      typeof volume !== "object" ||
      volume === null ||
      !("Labels" in volume) ||
      typeof volume.Labels !== "object" ||
      volume.Labels === null ||
      Reflect.get(volume.Labels, LABEL.installation) !== installationId ||
      Reflect.get(volume.Labels, "runvo.volume") !== name
    )
      return locked(`The ${name} volume does not belong to this installation.`);
  }
  const parts = {
    journal: makeJournal(settings),
    containers,
    images: makeImages(settings),
    networks: makeNetworks(
      settings,
      connectProxy(settings.proxySocket),
      Date.now,
      env.RUNVO_OUTSIDE_FILE,
    ),
    files: makeStepFiles(settings, containers.helper, containers.archiveWorkspace),
    disk: makeDisk(settings),
  };
  const gate = makeGate(parts);
  await gate.atBoot();
  return makeRunner(
    {
      ...parts,
      gate,
      helperImage: settings.helperImage,
      agents: agentFiles(settings),
      tools: toolFiles(settings),
    },
    settings.graceSeconds,
  );
}

const wordsOf = ({ problems }: { problems: Problem[] }) =>
  problems.map((problem) => problem.text).join(" ");

// Stop accepting new requests on SIGTERM/SIGINT while leaving running step containers alone.
let serving: { close(): void } | undefined;

const shutdown = (): void => {
  serving?.close();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

// Into a volume of another installation nothing is written, also no socket.
const run = await installation.check("run", dirname(socket));

if (run.ok)
  serving = await serve(
    socket,
    {
      ...(await start()),
      versions: async () => ({ runner: build, ...(await askVersions(settings)) }),
    },
    [Number(env.RUNVO_SERVER_USER ?? 2000)],
  );
else locked(wordsOf(run));
