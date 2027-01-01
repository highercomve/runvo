// What the server asks of the runner.
import type * as c from "@runvo/core";
import {
  builtInTool,
  CHAT_FILES,
  gitLabHost,
  id,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  MAX_SKILL_PATH_BYTES,
  MAX_SKILLS,
  MEMORY_FILE_PATH,
  MEMORY_LIMIT,
  reuseFiles,
  SKILL_NAME,
  safeFileName,
  savedTool,
  skillFile,
  toolDefinition,
  toolName,
} from "@runvo/core";
import { z } from "zod";
import { explainerHosts } from "./agents";
import type { ShimEvent, ShimLine } from "./shim";
import { shimStart } from "./shim";

const execution = id<"execution">();
const file = id<"file">();
const login = id<"login">();
const secret = id<"secret">();
const hash = z.string().regex(/^[0-9a-f]{64}$/);

export const sharedSkill = z.strictObject({
  name: z.string().regex(SKILL_NAME),
  files: z
    .array(
      skillFile.extend({
        path: z.string().max(MAX_SKILL_PATH_BYTES),
        text: z.string().max(MAX_SKILL_FILE_BYTES),
      }),
    )
    .min(1)
    .max(MAX_SKILL_FILES),
});

const sharedSkills = z.strictObject({ hash, items: z.array(sharedSkill).min(1).max(MAX_SKILLS) });
export type SharedSkills = z.infer<typeof sharedSkills>;

const sharedMemories = z.strictObject({
  hash,
  files: z
    .array(
      z.strictObject({
        path: z.string().max(100).regex(MEMORY_FILE_PATH),
        text: z.string().max(4500),
      }),
    )
    .min(1)
    .max(2 * MEMORY_LIMIT),
});

export type SharedMemories = z.infer<typeof sharedMemories>;
export const SKILL_LAUNCH_TYPE = "application/x-ndjson";
/** `owner` is what the epoch counts for, for a step `<run id>/<step>`. */
export const epoch = z.strictObject({ owner: z.string().min(1), epoch: z.int().min(0) });
export type Epoch = z.infer<typeof epoch>;
const toolHost = z.string().refine((host) => gitLabHost(host) === host);

const toolMount = z
  .strictObject({
    tool: toolName,
    id: login.optional(),
    folder: z.string().optional(),
    host: toolHost.optional(),
    definition: savedTool.optional(),
  })
  .refine(({ tool, id, folder, host, definition }) =>
    definition
      ? definition.id === tool &&
        definition.enabled &&
        host === undefined &&
        (definition.login ? !!id && !!folder : !id && !folder)
      : builtInTool.safeParse(tool).success && !!id && !!folder,
  );

export const isolatedHelper = (kind: string) => kind === "explainer" || kind === "learner";

/** The attachments of one message to the main agent, for its private folder. */
export const attachments = z.strictObject({
  conversation: id<"conversation">(),
  message: z.string().regex(/^[\w-]{1,100}$/),
  files: z
    .array(
      z.strictObject({
        name: z
          .string()
          .max(255)
          .refine((name) => safeFileName(name) === name),
        size: z.int().min(0).max(CHAT_FILES.file),
        hash,
      }),
    )
    .min(1)
    .max(CHAT_FILES.count)
    .refine((files) => new Set(files.map(({ name }) => name.toLowerCase())).size === files.length),
});

export type Attachments = z.infer<typeof attachments>;
/** Base64, since every request is JSON. */
export const ATTACHMENT_PIECE = 2_000_000;

const attachmentPiece = z.strictObject({
  file: z.int().min(0),
  from: z.int().min(0),
  data: z.base64().max(3_000_000),
});

export type AttachmentPiece = z.infer<typeof attachmentPiece>;

const toolImageCheck = toolDefinition.shape.commands;

export const launchSpec = z
  .strictObject({
    ...epoch.shape,
    execution,
    conversation: id<"conversation">().optional(),
    /** The event that started the run (CONTRACTS 1, Start keys). */
    startKey: z.string().min(1),
    run: id<"run">().optional(),
    attempt: id<"attempt">().optional(),
    generation: z.int().min(1),
    kind: z.enum([
      "agent",
      "script",
      "main_agent",
      "checkout",
      "source_check",
      "ask_cli",
      "account_check",
      "explainer",
      "learner",
    ]),
    /**
     * An approved digest, never a name. Or one of the runner's own images: `"helper"` for
     * `checkout` and `source_check`, `"agent"` for the CLI named in `agent` or `ask`.
     */
    image: z.union([
      z.string().regex(/@sha256:[0-9a-f]{64}$/),
      z.literal("helper"),
      z.literal("agent"),
    ]),
    /** For a script the text of `run`. */
    script: z.string().max(100_000).optional(),
    /** For an agent: how the shim starts its CLI. */
    agent: shimStart.omit({ execution: true, seconds: true, env: true }).optional(),
    /**
     * For `ask_cli` and `account_check`: one short command of the CLI, without the shim. Its answer
     * is the log.
     */
    ask: z
      .strictObject({ agent: z.string().min(1), command: z.array(z.string()).min(1) })
      .optional(),
    skills: sharedSkills.optional(),
    memories: sharedMemories.optional(),
    env: z.record(z.string(), z.string()),
    reuse: z
      .strictObject({
        files: reuseFiles,
        project: id<"project">(),
        trusted: z.boolean(),
        definition: z.string(),
        candidates: z.record(hash, file),
      })
      .optional(),
    secrets: z.array(
      z.strictObject({ id: secret, version: z.int(), as: z.string(), value: z.string() }),
    ),
    login: z.strictObject({ id: login, folder: z.string() }).optional(),
    tools: z
      .array(toolMount)
      .max(2)
      .refine((tools) => new Set(tools.map(({ tool }) => tool)).size === tools.length),
    footer: z
      .strictObject({
        line: z
          .string()
          .min(1)
          .max(25_000)
          .refine((line) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(line)),
        comments: z.boolean(),
        descriptions: z.boolean(),
      })
      .optional(),
    toolCheck: z.enum(["current", "candidate"]).optional(),
    toolCheckAfter: id<"execution">().optional(),
    files: z.strictObject({
      from: z.union([file, z.literal("empty"), z.literal("none")]),
      readOnly: z.boolean().optional(),
      trackChanges: z.boolean().optional(),
      /** Resume: go on with the files of that execution. */ goOnWith: execution.optional(),
      siblings: z.record(z.string(), file),
    }),
    hosts: z.union([z.array(z.string()), z.literal("any_public")]),
    limits: z.strictObject({
      seconds: z.number().positive(),
      cpu: z.number().positive(),
      memoryMb: z.int().positive(),
      diskMb: z.int().positive(),
      logMb: z.int().positive(),
    }),
  })
  .refine((spec) =>
    spec.toolCheck
      ? spec.kind === "account_check" &&
        spec.image === "helper" &&
        spec.tools.length === 1 &&
        !spec.login
      : !spec.tools.length || spec.kind === "agent" || spec.kind === "script",
  )
  .refine((spec) => !spec.toolCheckAfter || spec.toolCheck === "current")
  .refine(
    (spec) =>
      !spec.footer ||
      (!spec.toolCheck &&
        spec.tools.length > 0 &&
        (spec.kind === "agent" || spec.kind === "script")),
    { message: "A project footer needs a step with tools." },
  )
  .refine(
    (spec) =>
      !spec.reuse ||
      (spec.kind === "script" &&
        !spec.secrets.length &&
        !spec.tools.length &&
        !spec.files.readOnly &&
        !spec.files.goOnWith &&
        spec.files.from !== "none"),
    {
      message: "Reuse needs a writable script step without secrets or tool logins.",
    },
  )
  .refine((spec) => !spec.skills || spec.kind === "agent", {
    message: "Only agent steps can have shared skills.",
  })
  .refine(
    (spec) =>
      spec.image !== "helper" ||
      spec.kind === "checkout" ||
      spec.kind === "source_check" ||
      (spec.kind === "account_check" && spec.toolCheck !== undefined),
    {
      message: 'Image "helper" is only allowed for checkout and source_check.',
    },
  )
  .refine(
    (spec) =>
      (spec.kind === "agent" || spec.kind === "main_agent" || isolatedHelper(spec.kind)) ===
        (spec.agent !== undefined) &&
      (spec.kind === "ask_cli" || (spec.kind === "account_check" && !spec.toolCheck)) ===
        (spec.ask !== undefined),
    {
      message: "`agent` belongs to an agent step, `ask` to a question to a CLI.",
    },
  )
  .refine(
    (spec) =>
      isolatedHelper(spec.kind)
        ? !!spec.agent &&
          spec.agent.explainer === true &&
          (spec.kind === "learner"
            ? spec.agent.learner === true && spec.files.from === "none"
            : !spec.agent.learner) &&
          !spec.agent.toolPath &&
          !!explainerHosts(spec.agent.agent) &&
          Array.isArray(spec.hosts) &&
          spec.hosts.every((host) => explainerHosts(spec.agent?.agent)?.includes(host)) &&
          spec.image === "agent" &&
          spec.agent.permissions === "allow" &&
          !spec.agent.session &&
          !spec.agent.sessionCheck &&
          !spec.agent.remember &&
          !spec.agent.knowledge &&
          !spec.agent.knowledgeNotes &&
          !spec.agent.memoryIndex &&
          !spec.memories &&
          !spec.secrets.length &&
          !Object.keys(spec.env).length &&
          !spec.files.goOnWith &&
          !Object.keys(spec.files.siblings).length &&
          spec.limits.seconds <= 600 &&
          spec.limits.memoryMb <= 2048 &&
          spec.limits.diskMb <= 2000 &&
          spec.agent.callLimit <= 50
        : !spec.agent?.explainer && !spec.agent?.learner,
    { message: "The explainer may only use its input and a supported provider." },
  )
  .refine(
    (spec) => {
      if (spec.kind !== "main_agent")
        return (
          !spec.conversation &&
          !spec.agent?.main &&
          (!spec.login?.folder.startsWith("main/") ||
            spec.kind === "ask_cli" ||
            spec.kind === "account_check")
        );
      return (
        !!spec.conversation &&
        spec.owner === `main/${spec.conversation}` &&
        !!spec.agent?.main &&
        (spec.agent.agent === "claude" ||
          spec.agent.agent === "codex" ||
          (spec.agent.agent === "agy" &&
            spec.hosts === "any_public" &&
            !spec.agent.noProviderWebSearch)) &&
        spec.agent.permissions === "allow" &&
        !spec.agent.knowledge &&
        !spec.agent.knowledgeNotes &&
        !spec.agent.remember &&
        !spec.agent.memoryIndex &&
        !spec.agent.toolPath &&
        spec.login?.folder.startsWith("main/login/") &&
        spec.image === "agent" &&
        spec.files.from === "none" &&
        !spec.files.readOnly &&
        !spec.files.goOnWith &&
        !Object.keys(spec.files.siblings).length &&
        !spec.run &&
        !spec.attempt &&
        !spec.skills &&
        !spec.memories &&
        !spec.secrets.length &&
        !Object.keys(spec.env).length &&
        !spec.script &&
        spec.limits.seconds <= 1800
      );
    },
    { message: "The main agent needs its own private workspace and login." },
  )
  .refine(
    (spec) =>
      (spec.agent === undefined && spec.ask === undefined) ||
      (spec.login !== undefined && spec.image !== "helper"),
    { message: "A CLI needs its login and its image." },
  );

export type LaunchSpec = z.infer<typeof launchSpec>;

/** The only facts the engine uses. Container ids, folders and exit codes stay with the backend. */
export type ExecutionFacts = {
  execution: c.ExecutionId;
  state: "never_started" | "possibly_started" | "running" | "over";
  why?: string;
  ending?: c.Ending;
  log: "complete" | "lost" | number;
  result: "complete" | "lost" | "none";
  spool: "complete" | "lost" | number;
  /** Over and cleaned up: nothing of it is left but this answer. */
  cleaned?: true;
  /**
   * Set when `never_started` came from a final refusal (Docker refused it, unusable image), or when
   * Docker refused the start itself, so that the program never ran.
   */
  final?: true;
  /** The runner proved the program never started and recorded an availability problem. */
  couldntCheck?: true;
  checkoutMissing?: true;
  /** True when the step's files couldn't be synced safely to disk. */
  filesUnsafe?: true;
  /**
   * Why lines of the log may be missing, in words for a person. The lines that are left can still
   * be read.
   */
  logGap?: string;
};

/**
 * A CLI with a terminal and its sign-in hosts, in a new empty login folder. It ends by itself after
 * 15 minutes.
 */
export const signInSpec = z.union([
  z.strictObject({
    login,
    agent: z.string().min(1),
    command: z.array(z.string()).min(1),
    hosts: z.array(z.string()),
    main: z.literal(true).optional(),
  }),
  z
    .strictObject({
      login,
      tool: toolName,
      host: toolHost.optional(),
      method: z.enum(["device", "token"]),
      definition: savedTool.optional(),
    })
    .refine(({ tool, host, definition }) =>
      definition
        ? definition.id === tool && definition.enabled && !!definition.login && !host
        : builtInTool.safeParse(tool).success,
    ),
]);

export type SignInSpec = z.infer<typeof signInSpec>;

export type PublishedWorkspace = {
  hash: string;
  changedPaths?: string;
  lower?: c.FileId;
  reuse?: { key: string; bytes: number } | { from: c.FileId; installed?: true };
};

/** What runs beside the server. Images are asked for the label that their build checked. */
export type RunnerVersions = {
  runner: c.RunningBuild;
  proxy: c.RunningBuild | { unknown: string };
  agents: Record<string, c.Told>;
  tools: Record<"gh" | "glab", { image?: string; version: c.Told }>;
  docker: c.Told;
  tailscale: c.Told;
};

/**
 * Requests to the runner. Each can be repeated safely; at most one start is ever made for a launch.
 */
export interface RunnerRequests {
  launch(spec: LaunchSpec): Promise<
    | { admitted: true /** Set when this launch was asked for before. */; facts?: ExecutionFacts }
    | {
        admitted: false;
        why:
          | "checkout_missing"
          | "old_epoch"
          | "blocked"
          | "update"
          | "login_changed"
          | "disk_full"
          | "locked"
          | "tool_unavailable"
          | "tool_busy"
          | "tool_disabled"
          | "tool_image_pending"
          | "footer_unavailable"
          | "other_run" /** False: this is final. */;
        again: boolean;
        holder?: c.ExecutionId;
      }
  >;
  /** A fence: confirmed means that it can never start any more. */
  stop(execution: c.ExecutionId, reason: string): Promise<{ confirmed: true }>;
  raise_epoch(to: Epoch): Promise<{ confirmed: true }>;
  block(what: {
    login?: c.LoginId;
    secret?: c.SecretId;
    folder?: string;
    version: number;
  }): Promise<{ confirmed: true }>;
  lock(reason: string): Promise<{ confirmed: true }>;
  update_mode(on: boolean): Promise<{ quiet: boolean }>;
  inspect(execution: c.ExecutionId): Promise<ExecutionFacts | null>;
  list(): Promise<ExecutionFacts[]>;
  list_installations(): Promise<{ id: string; roles: string[] }[]>;
  claim_live(firstOriginal: string, originals: string[]): Promise<c.Result<{ container: string }>>;
  release_live(firstOriginal: string): Promise<null>;
  usage(): Promise<{
    diskFreeMb: number;
    disk?: "low" | "emergency";
    memoryFreeMb: number;
    protocolVersion: number;
    gitlabTools?: true;
    toolFooters?: true;
    locked?: string;
  }>;
  /**
   * Asks everything anew, for at most two seconds. A runner from before this request answers 404.
   */
  versions(): Promise<RunnerVersions>;
  collect(
    execution: c.ExecutionId,
  ): Promise<
    c.Result<{ output: string; artifacts: { id: c.FileId; name: string; size: number }[] }>
  >;
  /** Files are safely on disk before this answers. */
  publish(
    from: c.ExecutionId,
    as: c.FileId,
    epoch: Epoch,
    reuse?: Record<string, c.FileId>,
  ): Promise<c.Result<PublishedWorkspace>>;
  /** Undoes `publish` when the result could not be saved. */
  take_back(from: c.FileId, to: c.ExecutionId): Promise<c.Result<null>>;
  copy(from: c.FileId, to: c.ExecutionId): Promise<c.Result<null>>;
  delete_files(files: c.FileId[]): Promise<null>;
  /**
   * Puts them into the conversation's private folder, piece by piece. The answer says which piece
   * it wants next; without `wants` all are whole, checked and safely there. The agent sees none
   * before that.
   */
  attach(
    what: Attachments,
    piece?: AttachmentPiece,
  ): Promise<c.Result<{ wants?: { file: number; from: number } }>>;
  /** Deletes the attachments of these messages from the conversation's folder. */
  tidy_attachments(conversation: c.ConversationId, messages: string[]): Promise<null>;
  /**
   * Container and network go at once. `keep`: the step's own files stay for Resume; asked again
   * with "nothing" they go too.
   */
  cleanup(
    execution: c.ExecutionId,
    disposition: "saved" | "dropped",
    keep: "files" | "nothing",
  ): Promise<null>;
  prepare_image(
    name: string,
    kind?: "tool" | string[],
    execution?: c.ExecutionId,
  ): Promise<c.Result<{ digest: string; user: string; volumes: string[] }>>;
  set_allowed_images(
    digests: string[],
    version: number,
    tools?: { name: string; digest: string; enabled: boolean }[],
  ): Promise<null>;
  /** Keep these sets for unfinished steps, as well as those that containers still use. */
  tidy_skills(keep: string[]): Promise<null>;
  /**
   * The execution ends like any other: `inspect` tells, `stop` and `cleanup` work. The terminal
   * goes on when nobody looks.
   */
  auth_session(spec: SignInSpec): Promise<c.Result<{ execution: c.ExecutionId; folder: string }>>;
  clean_login(login: c.LoginId, folder: string): Promise<null>;
  /**
   * From now on only this folder may be launched with this login. The folder before goes when its
   * last execution is quiet.
   */
  use_login(login: c.LoginId, folder: string): Promise<null>;
  read_log(execution: c.ExecutionId, from: number): AsyncIterable<c.LogLine>;
  /** Base64 pieces, one JSON string per line. */
  read_workspace(execution: c.ExecutionId): AsyncIterable<string>;
  read_artifact(file: c.FileId): AsyncIterable<string>;
  read_spool(execution: c.ExecutionId, from: number): AsyncIterable<ShimEvent>;
  connect_shim(execution: c.ExecutionId): Promise<ShimLine>;
  open_terminal(execution: c.ExecutionId): Promise<Terminal>;
}

export interface Terminal {
  write(keys: Uint8Array): void;
  resize(columns: number, rows: number): void;
  output: AsyncIterable<Uint8Array>;
  close(): void;
}

/**
 * The parameters of every request, in order. The runner checks each one; Docker words don't appear.
 */
export const runnerInputs = {
  launch: z.tuple([launchSpec]),
  stop: z.tuple([execution, z.string()]),
  raise_epoch: z.tuple([epoch]),
  block: z.tuple([
    z.strictObject({
      login: login.optional(),
      secret: secret.optional(),
      folder: z.string().optional(),
      version: z.int(),
    }),
  ]),
  lock: z.tuple([z.string()]),
  update_mode: z.tuple([z.boolean()]),
  inspect: z.tuple([execution]),
  list: z.tuple([]),
  list_installations: z.tuple([]),
  claim_live: z.tuple([z.string().min(1), z.array(z.string().min(1))]),
  release_live: z.tuple([z.string().min(1)]),
  usage: z.tuple([]),
  versions: z.tuple([]),
  collect: z.tuple([execution]),
  publish: z.tuple([execution, file, epoch, z.record(hash, file).optional()]),
  take_back: z.tuple([file, execution]),
  copy: z.tuple([file, execution]),
  delete_files: z.tuple([z.array(file)]),
  attach: z.tuple([attachments, attachmentPiece.optional()]),
  tidy_attachments: z.tuple([id<"conversation">(), z.array(z.string())]),
  cleanup: z.tuple([execution, z.enum(["saved", "dropped"]), z.enum(["files", "nothing"])]),
  prepare_image: z.tuple([
    z.string(),
    z.union([z.literal("tool"), toolImageCheck]).optional(),
    execution.optional(),
  ]),
  set_allowed_images: z.tuple([
    z.array(z.string()),
    z.int().min(0),
    z
      .array(z.strictObject({ name: toolName, digest: z.string(), enabled: z.boolean() }))
      .optional(),
  ]),
  tidy_skills: z.tuple([z.array(hash)]),
  auth_session: z.tuple([signInSpec]),
  clean_login: z.tuple([login, z.string()]),
  use_login: z.tuple([login, z.string()]),
  read_log: z.tuple([execution, z.int().min(0)]),
  read_workspace: z.tuple([execution]),
  read_artifact: z.tuple([file]),
  read_spool: z.tuple([execution, z.int().min(0)]),
  connect_shim: z.tuple([execution]),
  open_terminal: z.tuple([execution]),
} satisfies { [R in keyof RunnerRequests]: z.ZodType<Parameters<RunnerRequests[R]>> };

/** HTTP over the runner's unix socket: `POST /<request>` with the parameters as a JSON array.
 *  An answer is JSON. `STREAMS` answer with one JSON value per line until they end. A refused parameter is status 400, anything unexpected 500 with `{ error }`. */
export const RUNNER_SOCKET = "/run/runvo/runner.sock";
export const RUNNER_PROTOCOL_VERSION = 5;
export const RUNNER_PROTOCOL_HEADER = "x-runvo-protocol";

export const STREAMS: readonly (keyof RunnerRequests)[] = [
  "read_log",
  "read_artifact",
  "read_workspace",
  "read_spool",
];
