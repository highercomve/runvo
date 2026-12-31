// The runner's own modules. It is the only program with the Docker socket.
import type * as c from "@runvo/core";
import type { LaunchSpec, PublishedWorkspace } from "@runvo/protocol";

export type JournalRow = {
  execution: c.ExecutionId;
  key: string;
  epoch: number;
  state: "unknown" | "created" | "start_sent" | "fenced_never" | "fenced_started";
  containerId?: string;
  outcome?: string;
};

/** `runner.db`. Written before Docker is asked. */
export interface Journal {
  row(execution: c.ExecutionId): JournalRow | undefined;
  write(row: JournalRow): void;
  epoch(owner: string): number;
  open(): JournalRow[];
}

/** One queue for everything that can start or forbid a start. */
export interface Gate {
  through<T>(work: () => Promise<T>): Promise<T>;
  atBoot(): Promise<void>;
}

export type Mount = { volume: string; subpath: string; at: string; readOnly: boolean };

export type ContainerFacts = {
  id: string;
  state: "created" | "running" | "exited" | "missing";
  started: boolean;
  exit?: number;
  endedAt?: c.Time;
  oom?: boolean;
};

/**
 * Docker's Engine API, only what we use. The template is built here, never taken from a request.
 */
export interface Containers {
  create(spec: LaunchSpec, network: string, mounts: Mount[], proxy?: string): Promise<string>;
  start(id: string): Promise<void>;
  signal(id: string, how: "term" | "kill"): Promise<void>;
  look(id: string): Promise<ContainerFacts>;
  remove(id: string): Promise<void>;
  log(id: string, from: number): AsyncIterable<c.LogLine>;
}

export interface Images {
  supportsImageMounts?(): Promise<boolean>;
  look(
    digest: string,
  ): Promise<{ user: string; volumes: string[]; path?: string; toolFooter?: boolean }>;
  fetchTool?(name: string): Promise<{ digest: string }>;
  createToolCheck?(execution: c.ExecutionId, digest: string, commands: string[]): Promise<string>;
  fetch(name: string): Promise<{ digest: string }>;
  allow(digests: string[]): void;
  allowed(digest: string): boolean;
}

export interface Networks {
  /** Journaled first. Ready only when the proxy has confirmed the rules. */
  make(
    execution: c.ExecutionId,
    hosts: import("@runvo/protocol").ProxyHosts,
  ): Promise<{
    name: string /** Its address in this network, for a step that may reach anything. */;
    proxy?: string;
  }>;
  remove(execution: c.ExecutionId): Promise<void>;
  /** At boot and after the proxy was away: rules again, leftovers gone. */
  restore(alive: c.ExecutionId[]): Promise<void>;
}

/** Files that steps wrote. Read only when quiet, no links followed. */
export interface StepFiles {
  hasWorkspace(file: c.FileId): Promise<boolean>;
  /**
   * The mounts of an execution: its own copy, output, artifacts, siblings, and private folders for
   * `/tmp`, home and the image's volumes.
   */
  prepare(
    spec: LaunchSpec,
    volumes: string[],
  ): Promise<
    c.Result<{
      mounts: Mount[];
      reused?: true;
      scratch?: { volumes: string[]; fallback(): Promise<Mount[]> };
    }>
  >;
  sweepPrivate?(isOrphan: (execution: c.ExecutionId) => boolean): Promise<void>;
  /** The files kept from the step are safely on disk. Noted together with "ended". */
  sync(execution: c.ExecutionId): Promise<void>;
  collect(
    execution: c.ExecutionId,
  ): Promise<
    c.Result<{ output: string; artifacts: { id: c.FileId; name: string; size: number }[] }>
  >;
  publish(
    execution: c.ExecutionId,
    as: c.FileId,
    reuse?: Record<string, c.FileId>,
  ): Promise<c.Result<PublishedWorkspace>>;
  takeBack(from: c.FileId, to: c.ExecutionId): Promise<c.Result<null>>;
  copy(from: c.FileId, to: c.ExecutionId): Promise<c.Result<null>>;
  workspace(execution: c.ExecutionId): AsyncIterable<string>;
  artifact(file: c.FileId): AsyncIterable<string>;
  /** The private folders at once, the rest with `cleanup`. */
  remove(
    what: { files: c.FileId[] } | { execution: c.ExecutionId; privateOnly: boolean },
  ): Promise<void>;
}

export type DiskLevel = "low" | "emergency" | undefined;
export type AttemptUsage = { bytes: number; files: number; overLimit: boolean; unreadable?: true };

export type AttemptDiskLimits = ReadonlyMap<
  c.ExecutionId,
  { bytes: number; explainerCli?: string; chat?: { cli: string; conversation: c.ConversationId } }
>;

/** Measures and guards the space (CONTRACTS 6). */
export interface Disk {
  free(): Promise<{ mb: number; inodesPercent: number }>;
  level(): Promise<DiskLevel>;
  ensureBallast(): Promise<boolean>;
  dropBallast(): Promise<boolean>;
  hasBallast(): Promise<boolean>;
  measureAttempts(
    executions: c.ExecutionId[],
    deadlineAt?: number,
    limits?: AttemptDiskLimits,
  ): Promise<Map<c.ExecutionId, AttemptUsage>>;
  pickVictim(
    executions: c.ExecutionId[],
    previous?: Map<c.ExecutionId, AttemptUsage>,
    deadlineAt?: number,
    limits?: AttemptDiskLimits,
  ): Promise<{
    victim?: c.ExecutionId;
    usage: Map<c.ExecutionId, AttemptUsage>;
    overLimit: c.ExecutionId[];
    timedOut?: true;
  }>;
  watch(tooFull: (level: "low" | "emergency") => void): () => void;
}

/** What `makeRunner` puts together. Each part has its own folder and its own tests. */
export type RunnerParts = {
  journal: Journal;
  gate: Gate;
  containers: Containers;
  images: Images;
  networks: Networks;
  files: StepFiles;
  disk: Disk;
};

export type RunnerSettings = {
  installation: string;
  dockerSocket: string;
  database: string /** Folders of the volumes as the runner sees them, and their names for Docker. */;
  filesFolder: string;
  filesVolume: string;
  proxySocket: string;
  proxyContainer: string /** Every label the runner adds, for tests too. */;
  labels: Record<string, string>;
  graceSeconds: number;
  helperImage?: string;
  sharedFolder?: string;
  toolLoginsFolder?: string;
  gh?: { image: string; folder: string };
  glab?: { image: string; folder: string };
  agent?: {
    homes: Record<string, { image: string; homeFolder: string }>;
    runFolder: string;
    serverGroup: number;
  };
  outsideAddresses?: string[];
};

/**
 * Folders are made in the runner itself with calls that follow no link, copies and collecting in
 * helper containers (CONTRACTS 1).
 */
export type ArchiveWorkspace = (mount: Mount, output: WritableStream<Uint8Array>) => Promise<void>;

export type StartHelper = (helper: {
  overlayMaintenance?: "compact" | "clean" | "read";
  command: string[];
  mounts: Mount[];
  seconds: number;
}) => Promise<{ code: number; output: string }>;
