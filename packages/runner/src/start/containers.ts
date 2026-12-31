import { readFile } from "node:fs/promises";
import {
  CHAT_SECRET_FOLDER,
  type ExecutionId,
  type LogLine,
  ok,
  type Result,
  refuse,
  type Time,
  type ToolName,
} from "@runvo/core";
import { AGENT_HOMES, AGENT_USER, isolatedHelper, LABEL, type LaunchSpec } from "@runvo/protocol";
import { checkoutTemplate } from "../checkout";
import { stepEnvironment, stepWorkingDirectory } from "../files";
import type {
  ArchiveWorkspace,
  ContainerFacts,
  Containers,
  Mount,
  RunnerSettings,
  StartHelper,
} from "../interfaces";
import {
  isGone,
  isLeftover,
  labelsOf,
  openDocker,
  Refused,
  removeOurs,
  withContainer,
} from "./docker";
import { attachTerminal } from "./terminal";
import { toolCheck, toolEnvironment, toolPath } from "./tool-files";

export const EXECUTION = "runvo.execution";
const SKILLS = "runvo.skills";
const MEMORIES = "runvo.memories";
/** Known before Docker answers, so that a container whose `create` had no reply is found. */
export const nameOf = (execution: ExecutionId): string => `runvo-${execution}`;

/**
 * Two witnesses prove Docker ran on if the boot id matches and at least one service container kept
 * its id and start time.
 */
export function sameWitness(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const [bootA, servicesA = ""] = a.split(" ", 2);
  const [bootB, servicesB = ""] = b.split(" ", 2);
  if (!bootA || bootA !== bootB || !servicesA || !servicesB) return false;
  const setA = new Set(servicesA.split(","));
  return servicesB.split(",").some((entry) => setA.has(entry));
}

/** Docker itself reports a problem with the log. */
export class LogProblem extends Error {}

export interface RunnerContainers extends Omit<Containers, "signal" | "create"> {
  create(
    spec: LaunchSpec,
    network: string,
    mounts: Mount[],
    proxy?: string,
    signIn?: SignIn,
    tools?: ToolImage[],
  ): Promise<string>;
  attach?(id: string, inputPrompt?: string): Promise<import("./terminal").SignInTerminal>;
  /** False: it wasn't running any more, so the signal reached nothing. */
  signal(id: string, how: "term" | "kill"): Promise<boolean>;
  /**
   * Only what has our labels, and that of this execution. Anything else under that id or name
   * counts as absent.
   */
  remove(id: string, execution?: ExecutionId): Promise<void>;
  /** Reads along until the script ends or has written more than this. */
  wroteMoreThan(id: string, bytes: number): Promise<boolean>;
  /**
   * The first record Docker still has: the time of our marker, or nothing if it isn't the marker.
   * Undefined while there is none at all.
   */
  beginning(id: string): Promise<{ at?: Time } | undefined>;
  /**
   * Follows the log until the script ends. `begins` gets the time of our marker, or nothing if
   * Docker has thrown it away, and says whether the log is still whole.
   */
  log(id: string, from: number, begins?: (at: Time | undefined) => boolean): AsyncIterable<LogLine>;
  /**
   * The containers of executions, and helpers that a crash left behind. Not what other parts of the
   * runner made for themselves.
   */
  list(): Promise<{ id: string; execution?: ExecutionId; skills?: string; memories?: string }[]>;
  installations(): Promise<{ id: string; roles: string[] }[]>;
  claimLive(firstOriginal: string, originals: string[]): Promise<Result<{ container: string }>>;
  releaseLive(firstOriginal: string): Promise<null>;
  /**
   * Changes when the machine or Docker was restarted: then an exit code proves nothing. Undefined:
   * nothing can prove that Docker ran on.
   */
  witness(): Promise<string | undefined>;
  /**
   * Identifies the running proxy container/process, only for restoring network rules after a proxy
   * restart.
   */
  proxy(): Promise<string | undefined>;
}

export type SignIn = { command: string[]; method?: "device" | "token" };
export type ToolImage = { tool: ToolName; image: string; path?: string };
export type { Mount } from "../interfaces";

export const mountsFor = (mounts: Mount[]) =>
  mounts.map((mount) => ({
    Type: "volume",
    Source: mount.volume,
    Target: mount.at,
    ReadOnly: mount.readOnly,
    VolumeOptions: { ...(mount.subpath && { Subpath: mount.subpath }), NoCopy: true },
  }));

/**
 * What every container gets that runs something: no rights, no writable system, nothing of the
 * image's own start.
 */
export const locked = (command: string[]) => ({
  User: "1000:1000",
  Entrypoint: command,
  Cmd: [],
  Healthcheck: { Test: ["NONE"] },
});

export const closed = {
  CapDrop: ["ALL"],
  SecurityOpt: ["no-new-privileges"],
  ReadonlyRootfs: true,
  Init: true,
  RestartPolicy: { Name: "no" },
  PidsLimit: 1024,
  // A crash must not write the program's memory to the host's disk. Linux starts no dump at all for
  // 1; for 0 it still hands it to a collector such as systemd's.
  Ulimits: [{ Name: "core", Soft: 1, Hard: 1 }],
};

export const markerOf = (execution: string) => `runvo log of ${execution}`;

/**
 * The usual names, in both spellings, since programs differ in which they read. Without these a
 * step can't find its only way out.
 */
export function proxyEnvironment(proxy?: string): Record<string, string> {
  if (!proxy) return {};
  const names = { https_proxy: proxy, http_proxy: proxy, no_proxy: "localhost,127.0.0.1" };
  return Object.fromEntries(
    Object.entries(names).flatMap(([name, value]) => [
      [name, value],
      [name.toUpperCase(), value],
    ]),
  );
}

/** The one template for scripts. Nothing in it can be asked for except what `LaunchSpec` names. */
export function template(
  spec: LaunchSpec,
  network: string,
  mounts: Mount[],
  labels: Record<string, string>,
  proxy?: string,
  signIn?: SignIn,
  tools?: ToolImage[],
) {
  if (spec.kind === "checkout" || spec.kind === "source_check")
    return checkoutTemplate(spec, network, mounts, labels, proxy);
  const cli = spec.agent?.agent ?? spec.ask?.agent;
  const home = cli && Object.hasOwn(AGENT_HOMES, cli) ? AGENT_HOMES[cli] : undefined;
  const agent =
    (spec.kind === "agent" || spec.kind === "main_agent" || isolatedHelper(spec.kind)) &&
    home !== undefined;
  if (!home && !tools?.length && (spec.kind !== "script" || spec.script === undefined))
    throw new Refused(501, "This kind of step isn't supported.");
  if (spec.tools.length !== (tools?.length ?? 0) || (!home && spec.login))
    throw new Refused(501, "This step can't use these tools or logins.");
  const marker = `echo '${markerOf(spec.execution)}'`;
  const first = spec.tools[0];
  const gitlab = spec.tools.some(({ tool }) => tool === "glab");
  const command =
    signIn?.command ??
    spec.ask?.command ??
    (spec.toolCheck && first ? toolCheck(first, spec.toolCheck === "candidate") : undefined);
  const capped = command && [
    first?.definition ? "/usr/bin/timeout" : "timeout",
    "--foreground",
    "--kill-after=1s",
    `${Math.max(0.001, spec.limits.seconds - 1)}s`,
    ...command,
  ];
  const entry = capped
    ? locked(
        signIn
          ? capped
          : ["/bin/sh", "-c", `${marker}; ${marker} >&2; exec "$@"`, "runvo", ...capped],
      )
    : locked(["/bin/sh", "-e", "-c", `${marker}; ${marker} >&2\n${spec.script ?? ""}`]);
  const memory = spec.limits.memoryMb * 1024 * 1024;
  return {
    ...entry,
    // The agent image defines the shim entrypoint. The shim drops privileges for the CLI.
    ...(agent && { User: "0:0", Entrypoint: null }),
    ...(signIn && {
      User: `${AGENT_USER}:${AGENT_USER}`,
      Tty: true,
      OpenStdin: true,
      StdinOnce: false,
    }),
    Image: spec.image,
    // The home of the image is read-only. This folder is private to the step.
    // A bare Docker env entry removes the image's deprecated NO_PROMPT override.
    Env: [
      ...Object.entries({
        HOME: "/home/agent",
        ...(!home && spec.env),
        ...proxyEnvironment(proxy),
        // Node reads the names above only when told to, and then every script would have to
        // remember it.
        ...(proxy && spec.kind === "script" && { NODE_USE_ENV_PROXY: "1" }),
        ...(!home && stepEnvironment),
        ...home?.env,
        ...(!home && Object.fromEntries(spec.secrets.map((secret) => [secret.as, secret.value]))),
        ...(tools?.length &&
          toolEnvironment(
            agent ? spec.tools.filter(({ definition }) => !definition) : spec.tools,
            tools[0]?.path,
            agent,
            spec.footer,
          )),
      })
        .filter(([name]) => !gitlab || name !== "NO_PROMPT")
        .map(([name, value]) => `${name}=${value}`),
      ...(gitlab ? ["NO_PROMPT"] : []),
    ],
    ...(mounts.some((mount) => mount.at === stepWorkingDirectory) && {
      WorkingDir: stepWorkingDirectory,
    }),
    Labels: {
      ...labels,
      [EXECUTION]: spec.execution,
      ...(spec.skills && { [SKILLS]: spec.skills.hash }),
      ...(spec.memories && { [MEMORIES]: spec.memories.hash }),
    },
    HostConfig: {
      ...closed,
      ...(agent && { CapAdd: ["SETUID", "SETGID", "KILL"] }),
      NetworkMode: network,
      Mounts: [
        ...mountsFor(mounts),
        ...(tools ?? []).map(({ tool, image }) => ({
          Type: "image",
          Source: image,
          Target: toolPath(tool),
          ReadOnly: true,
          ImageOptions: { Subpath: "tools" },
        })),
      ],
      Memory: memory,
      MemorySwap: memory,
      // Files here never reach the disk, and count as the step's memory. Docker's own /dev/shm
      // would refuse to run programs, which /tmp allows.
      Tmpfs: {
        "/dev/shm": `rw,exec,nosuid,nodev,mode=1777,size=${Math.floor(memory / 2)}`,
        ...(spec.kind === "main_agent" && {
          [CHAT_SECRET_FOLDER]: `rw,noexec,nosuid,nodev,gid=${AGENT_USER},mode=2710,size=4194304`,
        }),
      },
      NanoCpus: Math.round(spec.limits.cpu * 1e9),
      LogConfig: signIn
        ? { Type: "none" }
        : { Type: "json-file", Config: { "max-size": `${spec.limits.logMb}m`, "max-file": "2" } },
    },
  };
}

type Inspected = {
  Id: string;
  State: {
    OOMKilled?: boolean;
    Running: boolean;
    ExitCode: number;
    StartedAt: string;
    FinishedAt: string;
  };
  Config: { Labels: Record<string, string> };
};

type Listed = { Id: string; Names: string[]; Labels: Record<string, string> }[];
const filter = (labels: string[]) => encodeURIComponent(JSON.stringify({ label: labels }));

/** `helperImage`: what helper containers run, the runner's own image. */
export function makeContainers(
  settings: RunnerSettings,
  helperImage?: string,
): RunnerContainers & { helper: StartHelper; archiveWorkspace: ArchiveWorkspace } {
  const docker = openDocker(settings.dockerSocket);
  const labels = labelsOf(settings);
  const inspect = (id: string) => docker.ask<Inspected>("GET", `/containers/${id}/json`);
  async function look(id: string): Promise<ContainerFacts & { startedAt?: string }> {
    try {
      const { State } = await inspect(id);
      const started = !State.StartedAt.startsWith("0001");
      if (State.Running)
        return { id, state: "running", started, ...(started && { startedAt: State.StartedAt }) };
      if (!started) return { id, state: "created", started };
      return {
        id,
        state: "exited",
        started,
        exit: State.ExitCode,
        ...(State.OOMKilled && { oom: true }),
        endedAt: Date.parse(State.FinishedAt),
      };
    } catch (error) {
      if (isGone(error)) return { id, state: "missing", started: false };
      throw error;
    }
  }
  return {
    look,
    attach: (id, inputPrompt) => attachTerminal(settings.dockerSocket, docker, id, inputPrompt),
    async create(spec, network, mounts, proxy, signIn, tools) {
      return (
        await docker.ask<{ Id: string }>(
          "POST",
          `/containers/create?name=${nameOf(spec.execution)}`,
          template(spec, network, mounts, labels, proxy, signIn, tools),
        )
      ).Id;
    },
    start: async (id) => void (await docker.ask("POST", `/containers/${id}/start`)),
    async signal(id, how) {
      try {
        await docker.ask(
          "POST",
          `/containers/${id}/kill?signal=${how === "term" ? "SIGTERM" : "SIGKILL"}`,
        );
        return true;
      } catch (error) {
        // 409: it isn't running any more.
        if (isGone(error) || (error instanceof Refused && error.status === 409)) return false;
        throw error;
      }
    },
    remove: (id, execution) =>
      removeOurs(docker, id, { ...labels, ...(execution && { [EXECUTION]: execution }) }),
    async wroteMoreThan(id, bytes) {
      const reading = new AbortController();
      let written = 0;
      try {
        for await (const { text } of records(
          await docker.open(
            "GET",
            `/containers/${id}/logs?stdout=1&stderr=1&timestamps=1&follow=1`,
            undefined,
            reading.signal,
          ),
        )) {
          written += Buffer.byteLength(text) + 1;
          if (written > bytes) return true;
        }
        return false;
      } finally {
        reading.abort();
      }
    },
    async beginning(id) {
      const marker = markerOf((await inspect(id)).Config.Labels[EXECUTION] ?? "");
      const reading = new AbortController();
      try {
        for await (const { text, at } of records(
          await docker.open(
            "GET",
            `/containers/${id}/logs?stdout=1&stderr=1&timestamps=1`,
            undefined,
            reading.signal,
          ),
        ))
          return text === marker ? { at } : {};
        return undefined;
      } finally {
        reading.abort();
      }
    },
    log: (id, from, begins = (at) => at !== undefined) =>
      stoppable(async function* (signal) {
        const { State, Config } = await inspect(id);
        if (State.StartedAt.startsWith("0001")) return;
        const marker = markerOf(Config.Labels[EXECUTION] ?? "");
        const marked = new Set<string>();
        let position = 0;
        for await (const { stream, at, text, lineEnd } of records(
          await docker.open(
            "GET",
            `/containers/${id}/logs?stdout=1&stderr=1&timestamps=1&follow=1`,
            undefined,
            signal,
          ),
        )) {
          if (marked.size === 0 && !begins(text === marker ? at : undefined))
            throw new Error("Docker no longer has the beginning of the log.");
          if (!marked.has(stream)) {
            marked.add(stream);
            if (text === marker) continue;
          }
          if (position++ >= from) yield { at, stream, text, position: position - 1, lineEnd };
        }
      }),
    async list() {
      const found = await docker.ask<Listed>(
        "GET",
        `/containers/json?all=1&filters=${filter(Object.entries(labels).map(([name, value]) => `${name}=${value}`))}`,
      );
      return found
        .map((one) => ({
          id: one.Id,
          execution: executionIn(one.Labels),
          ...(one.Labels[SKILLS] && { skills: one.Labels[SKILLS] }),
          ...(one.Labels[MEMORIES] && { memories: one.Labels[MEMORIES] }),
          name: one.Names[0]?.slice(1) ?? "",
        }))
        .filter(({ execution, name }) => execution || isLeftover(name));
    },
    async installations() {
      const roles = new Map<string, Set<string>>();
      for (const { Labels } of await docker.ask<Listed>(
        "GET",
        `/containers/json?all=1&filters=${filter([LABEL.installation])}`,
      )) {
        const id = Labels[LABEL.installation] ?? "";
        roles.set(id, (roles.get(id) ?? new Set()).add(Labels[LABEL.role] ?? ""));
      }
      return [...roles].map(([id, found]) => ({ id, roles: [...found].sort() }));
    },
    async claimLive(firstOriginal, originals) {
      if (!helperImage)
        return refuse("unavailable", "No image for the live claim container is configured.");
      const claimName = `runvo-live-${firstOriginal}`;
      // The claim held by this installation stays valid if an old installation
      // is started by mistake; never turn that mistake into a permanent lock.
      try {
        const owned = await inspect(claimName);
        if (owned.Config.Labels[LABEL.installation] === settings.installation)
          return ok({ container: owned.Id });
        const holder = owned.Config.Labels[LABEL.installation] ?? "unknown";
        return refuse(
          "not_allowed",
          `Another copy (${holder}) is already live. Run ./setup stop ${holder} on its installation.`,
        );
      } catch (error) {
        if (!isGone(error)) throw error;
      }
      // Refuse if any container belonging to an original installation runs or is created here.
      for (const orig of originals) {
        if (orig === settings.installation) continue;
        const found = await docker.ask<Listed>(
          "GET",
          `/containers/json?all=1&filters=${filter([`${LABEL.installation}=${orig}`])}`,
        );
        for (const c of found) {
          const info = await look(c.Id);
          if (info.state === "running" || info.state === "created") {
            return refuse(
              "not_allowed",
              `The original installation still has a container on this machine. Run ./setup stop ${orig} in its folder.`,
            );
          }
        }
      }
      try {
        const created = await docker.ask<{ Id: string }>(
          "POST",
          `/containers/create?name=${encodeURIComponent(claimName)}`,
          {
            ...locked(["/bin/true"]),
            Image: helperImage,
            Labels: {
              ...settings.labels,
              [LABEL.installation]: settings.installation,
              [LABEL.role]: "live_claim",
              "runvo.live": firstOriginal,
            },
            HostConfig: { ...closed, NetworkMode: "none" },
          },
        );
        return ok({ container: created.Id });
      } catch (error) {
        if (error instanceof Refused && error.status === 409) {
          const after = await inspect(claimName);
          const holder = after.Config.Labels[LABEL.installation] ?? "unknown";
          if (holder === settings.installation) return ok({ container: after.Id });
          return refuse(
            "not_allowed",
            `Another copy (${holder}) is already live. Run ./setup stop ${holder} on its installation.`,
          );
        }
        throw error;
      }
    },
    async releaseLive(firstOriginal) {
      const claimName = `runvo-live-${firstOriginal}`;
      await removeOurs(docker, claimName, {
        ...settings.labels,
        [LABEL.installation]: settings.installation,
        [LABEL.role]: "live_claim",
      });
      return null;
    },
    async proxy() {
      if (!settings.proxyContainer) return undefined;
      const found = await look(settings.proxyContainer);
      return found.state === "running" && found.startedAt
        ? `${found.id} ${found.startedAt}`
        : undefined;
    },
    async witness() {
      const [boot, info, services] = await Promise.all([
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        docker.ask<{ LiveRestoreEnabled: boolean }>("GET", "/info"),
        docker.ask<Listed>(
          "GET",
          `/containers/json?all=0&filters=${filter([`${LABEL.installation}=${settings.installation}`, `${LABEL.role}=service`])}`,
        ),
      ]);
      // With live-restore our services run on while Docker is away.
      if (info.LiveRestoreEnabled || !services.length) return undefined;
      const facts = await Promise.all(services.map((one) => look(one.Id)));
      const alive = facts
        .flatMap((one) =>
          one.state === "running" && one.startedAt ? [`${one.id}@${one.startedAt}`] : [],
        )
        .sort();
      return alive.length ? `${boot.trim()} ${alive.join(",")}` : undefined;
    },
    async archiveWorkspace(mount, output) {
      if (!helperImage) throw new Error("No image for helper containers is set.");
      const body = {
        ...locked(["sleep", "1800"]),
        Image: helperImage,
        Labels: labels,
        HostConfig: {
          ...closed,
          NetworkMode: "none",
          Mounts: mountsFor([mount]),
          LogConfig: { Type: "none" },
        },
      };
      await withContainer(docker, body, async (id) => {
        await docker.ask("POST", `/containers/${id}/start`);
        const response = await docker.open(
          "GET",
          `/containers/${id}/archive?path=${encodeURIComponent(mount.at)}`,
          undefined,
          AbortSignal.timeout(1_800_000),
        );
        if (!response.body) throw new Error("The workspace archive is empty.");
        await response.body.pipeTo(output);
      });
    },
    helper: async ({ command, mounts, seconds, overlayMaintenance }) => {
      if (!helperImage) throw new Error("No image for helper containers is set.");
      const caps = {
        compact: ["SYS_ADMIN", "DAC_OVERRIDE", "FOWNER", "CHOWN"],
        clean: ["DAC_OVERRIDE", "FOWNER"],
        read: ["DAC_OVERRIDE"],
      };
      const body = {
        ...locked(command),
        Image: helperImage,
        ...(overlayMaintenance && { User: "0:0" }),
        Labels: labels,
        HostConfig: {
          ...closed,
          ...(overlayMaintenance && { CapAdd: caps[overlayMaintenance] }),
          NetworkMode: "none",
          Mounts: mountsFor(mounts),
          LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "1" } },
        },
      };
      return withContainer(docker, body, async (id) => {
        await docker.ask("POST", `/containers/${id}/start`);
        const { StatusCode } = await docker.ask<{ StatusCode: number }>(
          "POST",
          `/containers/${id}/wait`,
          undefined,
          seconds,
        );
        const lines: string[] = [];
        for await (const record of records(
          await docker.open(
            "GET",
            `/containers/${id}/logs?stdout=1&stderr=${StatusCode ? 1 : 0}&timestamps=1`,
          ),
        ))
          lines.push(record.text);
        return { code: StatusCode, output: lines.join("\n") };
      });
    },
  };
}

function executionIn(labels: Record<string, string>): ExecutionId | undefined {
  // Only the runner sets this label, from an id that was checked.
  const isId = (text: string | undefined): text is ExecutionId => text !== undefined;
  const found = labels[EXECUTION];
  return isId(found) ? found : undefined;
}

/**
 * A generator that waits can't be ended from outside, so whoever stops reading first ends what it
 * waits for.
 */
function stoppable<T>(work: (signal: AbortSignal) => AsyncGenerator<T, void>): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      const reading = new AbortController();
      const lines = work(reading.signal);
      return {
        next: () => lines.next(),
        async return() {
          reading.abort();
          await lines.return().catch(() => {});
          return { done: true, value: undefined };
        },
      };
    },
  };
}

/** Docker's log stream: 8 bytes with stream and length, then the time and the text. */
async function* records(
  answer: Response,
): AsyncIterable<{ stream: "out" | "err"; at: Time; text: string; lineEnd: boolean }> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const piece of answer.body ?? []) {
    rest = Buffer.concat([rest, piece]);
    let at = 0;
    while (rest.length - at >= 8) {
      const end = at + 8 + rest.readUInt32BE(at + 4);
      if (rest.length < end) break;
      const lineEnd = rest[end - 1] === 10;
      const text = rest.toString("utf8", at + 8, lineEnd ? end - 1 : end);
      if (rest[at] === 3) throw new LogProblem(`Docker can't read the log: ${text}`);
      const space = text.indexOf(" ");
      yield {
        stream: rest[at] === 2 ? "err" : "out",
        at: Date.parse(text.slice(0, space)),
        text: text.slice(space + 1),
        lineEnd,
      };
      at = end;
    }
    rest = rest.subarray(at);
  }
  if (rest.length) throw new Error("Docker's log broke off.");
}
