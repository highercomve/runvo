import { freemem } from "node:os";
import type { ConversationId, ExecutionId } from "@runvo/core";
import {
  GITLAB_TOKEN_ONLY,
  id,
  isBuiltInTool,
  maskToolTokens,
  ok,
  reached,
  refuse,
  TOOLS,
  toolHosts,
  toolImageUnavailable,
  toolLabel,
  toolLoginConflict,
  toolName,
} from "@runvo/core";
import {
  type ExecutionFacts,
  isolatedHelper,
  type LaunchSpec,
  RUNNER_PROTOCOL_VERSION,
  type RunnerRequests,
  type SignInSpec,
} from "@runvo/protocol";
import { chooseVictim } from "../disk";
import type { AttemptUsage, DiskLevel, Images, RunnerParts } from "../interfaces";
import { type agentFiles, loginExecution, loginPath } from "./agent-files";
import { type Mount, nameOf, type RunnerContainers, type SignIn } from "./containers";
import { isGone, Refused } from "./docker";
import { makeFollow, pause } from "./follow";
import { type Entry, fenced, isWhole, outcomeOf, type RunnerJournal, written } from "./journal";
import type { SignInTerminal } from "./terminal";
import {
  CUSTOM_TOOL_PROMPT,
  TOKEN_PROMPT,
  toolEnvironment,
  type toolFiles,
  toolLoginExecution,
  toolSignIn,
} from "./tool-files";
import { toolImageResult } from "./tool-image";

export type StartParts = Omit<RunnerParts, "journal" | "containers"> & {
  journal: RunnerJournal;
  containers: RunnerContainers;
  helperImage?: string;
  agents?: ReturnType<typeof agentFiles>;
  tools?: ReturnType<typeof toolFiles>;
};

type Refusal = Extract<Awaited<ReturnType<RunnerRequests["launch"]>>, { admitted: false }>;

const isSent = (row: Entry): boolean =>
  row.state === "start_sent" || row.state === "fenced_started";
const cliOf = (spec: LaunchSpec) => spec.agent?.agent ?? spec.ask?.agent;
const signInExecution = (folder: string) => loginExecution(folder) ?? toolLoginExecution(folder);
const usesFolder = (row: Entry | undefined, folder: string | undefined) =>
  folder !== undefined &&
  (row?.loginFolder === folder ||
    row?.toolFolder === folder ||
    row?.toolFolders?.some((entry) => entry.folder === folder));
const rowCli = (row: Entry) => row.cli ?? "claude";
const keyOf = (spec: LaunchSpec): string =>
  `${spec.owner}/${spec.epoch}/${spec.attempt ?? ""}/${spec.generation}`;

/** Docker may repeat what it was given, so secrets are taken out. */
const wordsOf = (error: unknown, spec: LaunchSpec): string =>
  spec.secrets
    .filter((secret) => secret.value)
    .reduce(
      (text, secret) => text.replaceAll(secret.value, "***"),
      maskToolTokens(error instanceof Error ? error.message : String(error)),
    );
/** For these the shim counts the time, since only turns count. */
const COUNTED_BY_SHIM: readonly LaunchSpec["kind"][] = ["agent", "main_agent"];
const LOGIN_CANDIDATE_MS = 86_400_000;
const SWEEP = 5000;
const PROXY = 1000;
const MEASURE_EVERY = 30_000;
const EMERGENCY_STOP_ALL_MS = 60_000;
const EMERGENCY_WALK_MS = 2_000;
async function* nothing() {}

export function factsOf(row: Entry): ExecutionFacts {
  const { execution, logGap, checkoutMissing } = row;
  const outcome = outcomeOf(row);
  if (!outcome)
    return {
      execution,
      state: row.ran ? "running" : "possibly_started",
      log: row.logLost ? "lost" : 0,
      result: "none",
      spool: 0,
      logGap,
      checkoutMissing,
    };
  if (row.state === "fenced_never")
    return {
      execution,
      state: "never_started",
      why: outcome.why,
      ...(row.refused && { final: true as const }),
      ...(row.couldntCheck && { couldntCheck: true as const }),
      log: "complete",
      result: "none",
      spool: "complete",
    };
  if (row.cleaned)
    return {
      execution,
      state: "over",
      ending: outcome.ending,
      why: "cleaned up",
      log: "lost",
      result: "lost",
      spool: "lost",
      cleaned: true,
      logGap,
    };
  return {
    execution,
    state: "over",
    ...outcome,
    ...(row.refused && { final: true as const }),
    log: row.logLost ? "lost" : outcome.log,
    spool: outcome.spool ?? "complete",
    logGap,
    checkoutMissing,
  };
}

/** Answers every request of the server with the parts. Call `gate.atBoot` first. `graceSeconds`: between asking a script to end and killing it; `createdSeconds`: how long Docker may leave a start open. */
export function makeRunner(
  {
    journal,
    gate,
    containers,
    images,
    networks,
    files,
    disk,
    helperImage,
    agents,
    tools,
  }: StartParts,
  graceSeconds = 10,
  createdSeconds = 30,
): Omit<RunnerRequests, "versions"> {
  // --- State kept in memory ---

  const follow = makeFollow({
    journal,
    containers,
    files,
    disk,
    graceSeconds,
    createdSeconds,
    agents,
    removeScratch,
    async syncToolLogins(row) {
      const { cli, loginFolder } = row;
      if (row.signIn && cli && loginFolder && row.toolLogin && !isBuiltInTool(cli))
        await tools?.(cli)?.sync(loginFolder);
      else
        for (const { tool, folder } of row.renewingTools ?? []) await tools?.(tool)?.sync(folder);
    },
  });

  const diskLimits = (rows: Entry[]) => {
    const limits = new Map<
      ExecutionId,
      { bytes: number; explainerCli?: string; chat?: { cli: string; conversation: ConversationId } }
    >();
    for (const row of rows) {
      if (row.explainerDiskMb !== undefined) {
        limits.set(row.execution, {
          bytes: row.explainerDiskMb * 1_000_000 - 2 * (row.logMb ?? 0) * 1_048_576,
          explainerCli: rowCli(row),
        });
      } else if (row.diskMb !== undefined)
        limits.set(row.execution, {
          bytes: row.diskMb * 1_000_000,
          ...(row.conversation && { chat: { cli: rowCli(row), conversation: row.conversation } }),
        });
    }

    return limits;
  };

  const cleanups = new Map<ExecutionId, Promise<null>>();
  const deletingSessions = new Set<ExecutionId>();
  const deletingChats = new Set<ConversationId>();
  const terminals = new Map<ExecutionId, SignInTerminal>();
  const beginnings = new Map<ExecutionId, Promise<void>>();
  let journalBroken = false;
  type ToolApproval = NonNullable<Parameters<RunnerRequests["set_allowed_images"]>[2]>[number];
  let customImages = new Map<string, ToolApproval>();

  const setToolImages = (definitions: ToolApproval[]) => {
    customImages = new Map(definitions.map((entry) => [entry.name, entry]));
  };

  setToolImages(JSON.parse(journal.noted("named_tool_images") ?? "[]"));

  const acceptsTool = (name: string, digest: string) => {
    const approval = customImages.get(name);
    return approval?.enabled === true && approval.digest === digest;
  };

  let diskLevelNow: DiskLevel;
  let emergencySince: number | undefined;
  let emergencyVictim: ExecutionId | undefined;
  let emergencyVictimAt: number | undefined;
  let previousUsage: Map<ExecutionId, AttemptUsage> | undefined;
  let lastUsage: Map<ExecutionId, AttemptUsage> | undefined;
  let measuring: Promise<void> | undefined;

  // --- Stopping and refusing ---

  /** Saves a decision that forbids something, together with the fence of every execution it is about. Goes through the gate. */
  async function forbid(
    rows: () => Entry[],
    reason: string,
    decision: () => void = () => {},
  ): Promise<{ confirmed: true }> {
    const failure = await gate.through(async () => {
      let about: Entry[] = [];
      try {
        about = rows();
        journal.together(() => {
          decision();
          for (const row of about) journal.write(fenced(row, reason));
        });
      } catch (error) {
        journalBroken = true;
        return { error, running: about.filter((row) => row.state === "start_sent") };
      }
      return undefined;
    });
    if (!failure) return { confirmed: true };
    // It isn't confirmed, but it stops what it can.
    await Promise.allSettled(
      failure.running.map(
        ({ containerId }) => containerId && containers.signal(containerId, "kill"),
      ),
    );
    throw failure.error;
  }

  const unsent = () =>
    journal.open().filter((row) => row.state === "unknown" || row.state === "created");

  function refusal(spec: LaunchSpec): Refusal | undefined {
    const no = (why: Refusal["why"], again = false): Refusal => ({ admitted: false, why, again });
    if (spec.kind === "main_agent") {
      if (spec.conversation && deletingChats.has(spec.conversation)) return no("blocked", true);
      const open = journal
        .open()
        .filter(({ conversation, outcome }) => conversation && outcome === undefined);
      if (
        open.length >= 2 ||
        open.some(
          (row) =>
            row.conversation === spec.conversation ||
            ((row.cli === "codex" || row.cli === "agy") && row.cli === spec.agent?.agent),
        )
      )
        return no("blocked", true);
    }

    const startedRun = journal.noted(`start/${spec.startKey}`);
    if (journal.noted("lock")) return no("locked");
    // One event starts one run. A second run with its key means that the databases don't belong together.
    if (startedRun && spec.run && startedRun !== spec.run) return no("other_run");
    if (journal.noted("update") && (spec.kind !== "account_check" || spec.toolCheck))
      return no("update", true);
    if (journalBroken || !journal.hasRoom() || diskLevelNow !== undefined)
      return no("disk_full", true);
    if (spec.epoch < journal.epoch(spec.owner)) return no("old_epoch");
    if (
      spec.files.goOnWith &&
      spec.files.from !== "none" &&
      journal.open().some(({ execution }) => execution === spec.files.goOnWith)
    )
      return no("blocked", true);
    for (const { tool, id, folder, host, definition } of spec.tools) {
      const after = spec.toolCheckAfter && journal.row(spec.toolCheckAfter);
      const closesLease =
        definition &&
        after &&
        after.outcome !== undefined &&
        !after.cleaned &&
        after.renewingTools?.some(
          (entry) =>
            entry.tool === tool && entry.folder === folder && entry.digest === definition.digest,
        );
      if (spec.toolCheckAfter && !closesLease) return no("blocked");
      if (definition && !acceptsTool(tool, definition.digest) && !closesLease)
        return customImages.get(tool)?.enabled === false
          ? no("tool_disabled")
          : no("tool_image_pending", true);
      if (!id || !folder) continue;
      const holder =
        definition &&
        journal
          .agentRows?.()
          .find(
            (row) =>
              !row.cleaned &&
              (row.outcome === undefined ||
                (!row.cliQuestion && !row.signIn && row.state !== "fenced_never")) &&
              row.renewingTools?.some((entry) => entry.folder === folder) &&
              !(row.execution === spec.toolCheckAfter && closesLease),
          );
      if (holder) return { ...no("tool_busy", true), holder: holder.execution };
      if (folderBlocked(id, folder)) return no("blocked");
      const current = journal.noted(`login/${id}`) === folder;
      if (!tools?.(tool, definition)) continue;
      if (!loginBelongs(id, folder, tool, host) || current === (spec.toolCheck === "candidate"))
        return no("login_changed", true);
    }

    const cli = cliOf(spec);
    if (spec.login && folderBlocked(spec.login.id, spec.login.folder)) return no("blocked");
    if (spec.secrets.some(({ id, version }) => journal.noted(`blocked/secret/${id}/${version}`)))
      return no("blocked");
    // Record a final launch refusal with the image error, even when a login cannot exist for that CLI.
    if (cli && !agents?.image(cli)) return undefined;
    if (spec.login && spec.kind !== "account_check") {
      const selected = journal.noted(`login/${spec.login.id}`);
      if (selected !== spec.login.folder && (selected !== undefined || spec.agent || spec.ask))
        return no("login_changed", true);
    }

    if (cli) {
      const folder = spec.login?.folder;
      if (
        (cli === "codex" || cli === "agy") &&
        folder?.startsWith("main/login/") &&
        journal.open().some((row) => row.outcome === undefined && usesFolder(row, folder))
      )
        return no("blocked", true);
      const using =
        isolatedHelper(spec.kind) &&
        journal.open().some((row) => row.cli === cli && usesFolder(row, folder));
      const renewing = journal
        .agentRows?.()
        .some(
          (row) =>
            row.explainerDiskMb !== undefined &&
            !row.cleaned &&
            row.cli === cli &&
            usesFolder(row, folder),
        );
      if (using || renewing) return no("blocked", true);
      if (
        spec.login &&
        (spec.kind === "main_agent"
          ? !spec.login.folder.startsWith("main/login/")
          : spec.kind === "agent" || isolatedHelper(spec.kind)
            ? spec.login.folder.startsWith("main/")
            : false)
      )
        return no("blocked");
      if (!spec.login || !loginBelongs(spec.login.id, spec.login.folder, cli))
        return no("login_changed", true);
      const prior = spec.files.goOnWith && journal.row(spec.files.goOnWith);
      if (spec.agent && prior?.agent && (!prior.session || rowCli(prior) !== cli))
        return no("blocked");
      const session = prior?.session ?? spec.execution;
      if (
        spec.agent &&
        (deletingSessions.has(session) ||
          journal
            .open()
            .some((row) => row.execution === spec.files.goOnWith || row.session === session))
      )
        return no("blocked", true);
    }

    return undefined;
  }

  // --- Logins ---

  const expiredLogin = (row: Entry) => {
    const slot = row.uses?.find((use) => use.startsWith("login/"));
    const signedInAt = row.signedInAt ?? row.sentAt;
    return (
      row.signIn &&
      row.outcome !== undefined &&
      slot &&
      row.loginFolder !== journal.noted(slot) &&
      signedInAt !== undefined &&
      Date.now() - signedInAt >= LOGIN_CANDIDATE_MS
    );
  };

  const loginBelongs = (login: string, folder: string, cli?: string, toolHost?: string) => {
    const execution = signInExecution(folder);
    const row = execution && journal.row(execution);
    const ending = row && outcomeOf(row)?.ending;
    return (
      !!row?.signIn &&
      (cli === undefined || (rowCli(row) === cli && row.toolHost === toolHost)) &&
      row.loginFolder === folder &&
      !row.discardLogin &&
      !expiredLogin(row) &&
      row.uses?.includes(`login/${login}`) === true &&
      ending?.known === true &&
      ending.success
    );
  };

  const blockedFolder = (login: string, folder: string) => `blocked/login/${login}/${folder}`;

  const folderBlocked = (login: string, folder: string) =>
    journal.noted(blockedFolder(login, folder)) ||
    (journal.noted(`login/${login}`) === folder && journal.noted(`blocked/login/${login}`));

  const usesOf = (spec: LaunchSpec) => [
    ...spec.secrets.map((secret) => `secret/${secret.id}/${secret.version}`),
    ...(spec.login ? [`login/${spec.login.id}`] : []),
  ];

  // --- Starting a step: admit, prepare, start, begin ---

  function admit(spec: LaunchSpec, signIn?: SignIn): void {
    const tool = signIn ? spec.tools[0] : undefined;
    const cli = cliOf(spec) ?? tool?.tool;
    const previous = spec.agent && spec.files.goOnWith && journal.row(spec.files.goOnWith);
    const session = previous && rowCli(previous) === cli ? previous.session : undefined;
    journal.together(() => {
      if (spec.run) journal.note(`start/${spec.startKey}`, spec.run);
      journal.write({
        execution: spec.execution,
        key: signIn ? `sign-in/${spec.execution}` : keyOf(spec),
        owner: spec.owner,
        epoch: spec.epoch,
        state: "unknown",
        uses: [...usesOf(spec), ...spec.tools.flatMap(({ id }) => (id ? [`login/${id}`] : []))],
        ...(spec.tools.length && {
          toolFolders: spec.tools.flatMap(({ id, folder }) =>
            id && folder ? [{ id, folder }] : [],
          ),
        }),
        ...(spec.tools.some(({ definition }) => definition?.login?.renews) && {
          renewingTools: spec.tools.flatMap(({ tool, definition, folder }) =>
            definition?.login?.renews && folder
              ? [{ tool, folder, digest: definition.digest }]
              : [],
          ),
        }),
        ...(tool && { toolLogin: tool.id, toolHost: tool.host }),
        ...(cli && { cli }),
        ...(spec.skills && { skills: spec.skills.hash }),
        ...(spec.memories && { memories: spec.memories.hash }),
        ...(signIn
          ? { signIn: true, signInMethod: signIn.method }
          : spec.ask || spec.toolCheck
            ? { cliQuestion: true }
            : {}),
        ...(spec.agent && { agent: true, session: session ?? spec.execution }),
        ...(spec.conversation && { conversation: spec.conversation }),
        ...((spec.login || (signIn && tool)) && {
          loginFolder: spec.login?.folder ?? tool?.folder,
        }),
        ...(!COUNTED_BY_SHIM.includes(spec.kind) && { seconds: spec.limits.seconds }),
        logMb: spec.limits.logMb,
        diskMb: spec.limits.diskMb,
        ...(isolatedHelper(spec.kind) && { explainerDiskMb: spec.limits.diskMb }),
      });
    });
  }

  /** An approved image may be missing here: on the new machine of a restored copy, or after somebody cleaned up Docker. */
  async function lookOrFetch(image: string) {
    try {
      return await images.look(image);
    } catch (error) {
      if (!isGone(error)) throw error;
      try {
        await images.fetch(image);
        return await images.look(image);
      } catch (problem) {
        const reason = problem instanceof Error ? problem.message : String(problem);
        throw new Error(`The image ${image} can't be fetched: ${reason}`, { cause: problem });
      }
    }
  }

  async function prepare(spec: LaunchSpec, signIn?: SignIn) {
    const isHelper = spec.image === "helper";
    if (isHelper && spec.kind !== "checkout" && spec.kind !== "source_check" && !spec.toolCheck)
      throw new Refused(400, 'Image "helper" is only allowed for checkout and source_check.');
    if (isHelper && !helperImage) throw new Refused(500, "No image for helper containers is set.");
    const cli = cliOf(spec);
    const agentImage = cli ? agents?.image(cli) : undefined;
    if ((cli || spec.image === "agent") && (!agentImage || spec.image !== "agent"))
      throw new Refused(400, "This CLI image isn't available.");
    await restored;
    const resolvedSpec: LaunchSpec = {
      ...spec,
      image: (isHelper ? helperImage : agentImage) ?? spec.image,
    };
    if (!cli && !isHelper && !images.allowed(resolvedSpec.image))
      throw new Refused(403, "The image isn't approved.");
    const { volumes, path } = agentImage
      ? await images.look(agentImage)
      : isHelper
        ? { volumes: [], path: undefined }
        : await lookOrFetch(resolvedSpec.image);
    const toolFilesForStep = await Promise.all(
      spec.tools.map(async (tool) => {
        const configured = tools?.(tool.tool, tool.definition);
        const digest = tool.definition?.digest ?? configured?.image;
        if (
          !digest ||
          (!tool.definition && !/^sha256:[0-9a-f]{64}$/.test(digest)) ||
          (tool.folder && !configured)
        )
          throw new Refused(400, toolImageUnavailable(tool.tool));
        try {
          const image = await images.look(digest);
          if (spec.footer && isBuiltInTool(tool.tool) && !image.toolFooter)
            throw new Refused(400, "Update the Runvo tool images to use project footers.");
        } catch (error) {
          if (!isGone(error)) throw error;
          if (!tool.definition || !images.fetchTool)
            throw new Refused(400, toolImageUnavailable(tool.tool));
          await images.fetchTool(digest);
        }
        return { tool, configured, digest };
      }),
    );
    const toolHostsForStep = toolHosts(spec.tools, !!signIn);
    const baseHosts = spec.tools.length && (signIn || spec.toolCheck) ? [] : spec.hosts;
    const hosts =
      baseHosts === "any_public" ? baseHosts : [...new Set([...baseHosts, ...toolHostsForStep])];
    const destinations = toolHostsForStep.some((host) => host.includes(":"))
      ? { hosts, toolHosts: toolHostsForStep }
      : hosts;
    const network = spec.reuse
      ? undefined
      : await networks.make(resolvedSpec.execution, destinations);
    const fileSpec =
      cli && !spec.agent
        ? { ...resolvedSpec, files: { from: "none" as const, siblings: {} } }
        : resolvedSpec;
    let prepared = await files.prepare(fileSpec, volumes);
    const checkoutMissing =
      spec.kind === "explainer" &&
      spec.files.from !== "empty" &&
      spec.files.from !== "none" &&
      !prepared.ok &&
      prepared.problems.some(({ code }) => code === "not_found");
    if (checkoutMissing)
      prepared = await files.prepare(
        { ...fileSpec, files: { from: "empty", siblings: {} } },
        volumes,
      );
    if (!prepared.ok)
      throw new Refused(400, prepared.problems.map((problem) => problem.text).join(" "));
    if (prepared.value.reused) {
      await gate.through(async () => {
        const row = journal.row(spec.execution);
        if (row?.state !== "unknown" || journalBroken) throw new Error("It was stopped meanwhile.");
        journal.write({
          ...row,
          outcome: written({
            ending: { known: true, success: true, endedBeforeSignal: true },
            log: "complete",
            result: "complete",
          }),
        });
      });
      return undefined;
    }

    const connected = network ?? (await networks.make(resolvedSpec.execution, destinations));
    const row = journal.row(spec.execution);
    if (row?.state !== "unknown") throw new Error("It was stopped meanwhile.");
    if (checkoutMissing) journal.write({ ...row, checkoutMissing: true });
    const mountedTools = (
      await Promise.all(
        toolFilesForStep.map(({ tool, configured }) =>
          tool.folder
            ? configured?.prepare(
                { ...tool, folder: tool.folder },
                !!signIn,
                !signIn && spec.toolCheck === "candidate",
              )
            : undefined,
        ),
      )
    ).flatMap((mounts) => mounts ?? []);
    const conflict = toolLoginConflict(spec.tools);
    if (conflict) throw new Refused(400, conflict);
    const toolTargets = mountedTools.map(({ at }) => at);
    if (
      toolTargets.some((at, i) =>
        toolTargets
          .slice(i + 1)
          .some((next) => next === at || next.startsWith(`${at}/`) || at.startsWith(`${next}/`)),
      )
    )
      throw new Refused(
        400,
        "Two tool logins use the same folder. Choose separate login locations.",
      );
    const variables = spec.tools.flatMap(({ definition }) => {
      const location = definition?.login?.location;
      return location && "variable" in location ? [location.variable] : [];
    });
    if (new Set(variables).size !== variables.length)
      throw new Refused(
        400,
        "Two tool logins use the same variable. Choose separate login variables.",
      );
    const extra = cli
      ? await agents?.prepare(
          cli,
          spec,
          row.session,
          !!signIn,
          spec.tools.length ? toolEnvironment(spec.tools, path, true, spec.footer) : undefined,
        )
      : undefined;
    if (journal.row(spec.execution)?.state !== "unknown")
      throw new Error("It was stopped meanwhile.");
    reached("runner.before_create");
    const create = (mounts: Mount[]) =>
      containers.create(
        resolvedSpec,
        connected.name,
        [...mounts, ...(extra ?? []), ...mountedTools],
        connected.proxy,
        signIn,
        toolFilesForStep.map(({ tool, digest }) => ({ tool: tool.tool, image: digest, path })),
      );
    const id = await create(prepared.value.mounts);
    reached("runner.created");
    const scratch = prepared.value.scratch;
    return { id, scratch, create };
  }

  /** At most one `start` is ever sent for a container: the row says so before it is sent. */
  const start = (
    execution: ExecutionId,
    id: string,
    scratchVolumes: string[],
    spec?: LaunchSpec,
  ): Promise<boolean> =>
    gate.through(async () => {
      const row = journal.row(execution);
      // A Stop that couldn't be written may be about this one.
      if (journalBroken) throw new Error("The runner couldn't write its journal.");
      if (row?.state !== "created") return false;
      if (
        spec &&
        !spec.toolCheckAfter &&
        spec.tools.some(
          ({ tool, definition }) => definition && !acceptsTool(tool, definition.digest),
        )
      ) {
        journal.write(fenced(row, "The tool approval changed before this execution could start."));
        return false;
      }
      if (diskLevelNow !== undefined) {
        journal.write(fenced(row, "disk", true));
        return false;
      }
      const sent: Entry = { ...row, state: "start_sent", sentAt: Date.now() };
      journal.write(sent);
      reached("runner.before_start");
      try {
        await containers.start(id);
        reached("runner.started");
      } catch (error) {
        if (
          error instanceof Refused &&
          error.status === 500 &&
          scratchVolumes.some((volume) => error.message.includes(`/volumes/${volume}/_data`)) &&
          error.message.includes("error while mounting volume") &&
          (await containers.look(id).catch(() => undefined))?.state === "created"
        ) {
          // Docker refused to mount scratch before running the program. A crash now fences the replacement.
          journal.write({ ...row, state: "unknown", containerId: undefined, witness: undefined });
          return true;
        }
        // Without a reply it may have started: `follow` finds out. After a refusal it looks once more too, before that counts.
        if (error instanceof Refused && !isGone(error))
          journal.write({
            ...fenced(
              sent,
              sent.signIn
                ? "The sign-in could not start."
                : spec
                  ? wordsOf(error, spec)
                  : "Docker could not start the image check.",
            ),
            refused: true,
          });
      }
      return false;
    });

  async function begin(spec: LaunchSpec, signIn?: SignIn): Promise<void> {
    const { execution } = spec;
    async function send(id: string, scratchVolumes: string[]) {
      const witness = await containers.witness();
      const row = journal.row(execution);
      if (row?.state !== "unknown") return false;
      journal.write({ ...row, state: "created", containerId: id, witness });
      if (signIn) {
        if (!containers.attach) throw new Error("The sign-in terminal is unavailable.");
        terminals.set(
          execution,
          await containers.attach(
            id,
            spec.tools[0]?.definition
              ? CUSTOM_TOOL_PROMPT
              : signIn.method === "token"
                ? TOKEN_PROMPT
                : undefined,
          ),
        );
      }
      return start(execution, id, scratchVolumes, spec);
    }

    try {
      const prepared = await prepare(spec, signIn);
      if (!prepared) return;
      const { id, scratch, create } = prepared;
      if ((await send(id, scratch?.volumes ?? [])) && scratch) {
        terminals.get(execution)?.close();
        terminals.delete(execution);
        await containers.remove(id, execution);
        const mounts = await scratch.fallback();
        if (journal.row(execution)?.state === "unknown") await send(await create(mounts), []);
      }
    } catch (error) {
      const row = journal.row(execution);
      const final =
        error instanceof Refused &&
        error.status !== 409 &&
        error.status !== 429 &&
        (error.status < 500 || error.status === 501);
      if (row && row.state !== "start_sent")
        journal.write({ ...fenced(row, wordsOf(error, spec)), ...(final && { refused: true }) });
    }

    const row = journal.row(execution);
    if (row?.state === "fenced_never") await tidy(row).catch(() => {});
    else if (row && isSent(row)) void follow(execution);
  }

  // --- Cleaning up ---

  /** What never started leaves nothing behind. */
  async function tidy(row: Entry): Promise<void> {
    await containers.remove(row.containerId ?? nameOf(row.execution), row.execution);
    await networks.remove(row.execution);
    await files.remove({ execution: row.execution, privateOnly: false });
    terminals.get(row.execution)?.close();
    terminals.delete(row.execution);
    await agents?.removeRun(row.execution);
    const current = journal.row(row.execution) ?? row;
    journal.write({ ...current, cleaned: true, ...(current.signIn && { discardLogin: true }) });
  }

  // Journaled first. After a restart the same sweep can safely retry each deletion.
  async function cleanLogins() {
    if (!agents && !tools) return;
    await gate.through(async () => {
      for (const row of journal.agentRows?.() ?? []) {
        if (!row.discardLogin && expiredLogin(row)) journal.write({ ...row, discardLogin: true });
      }
    });
    for (const row of journal.agentRows?.() ?? []) {
      if (!row.signIn || !row.discardLogin || !row.loginFolder || beginnings.has(row.execution))
        continue;
      if (
        journal.open().some((other) => usesFolder(other, row.loginFolder)) ||
        [...beginnings.keys()].some((execution) =>
          usesFolder(journal.row(execution), row.loginFolder),
        )
      )
        continue;
      const cli = rowCli(row);
      const tool = toolLoginExecution(row.loginFolder) && toolName.safeParse(cli).data;
      const configured = tool && tools?.(tool);
      if (configured) await configured.remove(row.loginFolder);
      else if (agents?.image(cli)) await agents.removeLogin(cli, row.loginFolder);
      else continue;
      const now = journal.row(row.execution) ?? row;
      journal.write({ ...now, loginFolder: undefined });
    }
  }

  function beginInBackground(spec: LaunchSpec, signIn?: SignIn) {
    const beginning = begin(spec, signIn)
      .catch(() => {})
      .finally(() => beginnings.delete(spec.execution));
    beginnings.set(spec.execution, beginning);
    return beginning;
  }

  async function removeScratch(execution: ExecutionId): Promise<void> {
    await files.remove({ execution, privateOnly: true });
    const row = journal.row(execution);
    if (row?.outcome !== undefined && !row.cleaned && !row.scratchCleared)
      journal.write({ ...row, scratchCleared: true });
  }

  async function sweep(): Promise<void> {
    // When the journal couldn't be written for a moment, a row may be left that nobody takes care of any more.
    await gate.through(async () => {
      for (const row of unsent())
        if (!beginnings.has(row.execution))
          journal.write(fenced(row, "The runner gave up on it before it could start.", true));
    });
    for (const row of journal.open()) if (isSent(row)) void follow(row.execution);
    for (const row of journal.uncleaned()) {
      if (row.state === "fenced_never" && !beginnings.has(row.execution))
        await tidy(row).catch(() => {});
      else if ((row.signIn || row.imageCheck) && row.outcome !== undefined)
        await cleanup(row.execution, "nothing").catch(() => {});
      else if (row.outcome !== undefined && !row.scratchCleared)
        await removeScratch(row.execution).catch(() => {});
    }

    await cleanLogins();
    for (const [execution, terminal] of terminals) {
      const row = journal.row(execution);
      if (row?.outcome !== undefined) {
        terminal.close();
        terminals.delete(execution);
      }
    }

    // Also finds a container that Docker made long after the runner had given up on it.
    for (const { id, execution } of await containers.list()) {
      const row = execution && journal.row(execution);
      if (!row || row.cleaned) await containers.remove(id, execution).catch(() => {});
    }

    await files
      .sweepPrivate?.((execution) => {
        const row = journal.row(execution);
        return !row || row.cleaned === true;
      })
      .catch(() => {});
    const level = await disk.level().catch(() => diskLevelNow);
    if (level !== undefined) await handleDisk(level);
    else {
      diskLevelNow = undefined;
      emergencySince = undefined;
      emergencyVictim = undefined;
      emergencyVictimAt = undefined;
    }
  }

  // --- Disk space ---

  async function measureOnce(): Promise<void> {
    if (measuring) return measuring;
    measuring = (async () => {
      const level = await disk.level().catch(() => diskLevelNow);
      if (level === undefined) await disk.ensureBallast().catch(() => {});
      const rows = journal.open().filter(isSent);
      const running = rows.map((row) => row.execution);
      if (!running.length) {
        previousUsage = undefined;
        lastUsage = undefined;
        return;
      }
      const { usage, overLimit } = await disk.pickVictim(
        running,
        lastUsage,
        undefined,
        diskLimits(rows),
      );
      previousUsage = lastUsage;
      lastUsage = usage;
      if (overLimit.length)
        await forbid(() => overLimit.flatMap((id) => journal.row(id) ?? []), "disk");
    })().finally(() => {
      measuring = undefined;
    });
    return measuring;
  }

  async function keepMeasuring(): Promise<void> {
    for (;;) {
      await measureOnce().catch(() => {});
      await pause(MEASURE_EVERY);
    }
  }

  async function handleDisk(level: "low" | "emergency"): Promise<void> {
    diskLevelNow = level;
    // Never await file removals here: a queued collect helper must not block ballast drop or stopping a step.
    for (const row of journal.uncleaned()) {
      if (row.outcome !== undefined && !row.scratchCleared)
        void removeScratch(row.execution).catch(() => {});
    }

    if (level !== "emergency") {
      emergencySince = undefined;
      emergencyVictim = undefined;
      emergencyVictimAt = undefined;
      return;
    }

    // Drop ballast and forbid unsent launches/copies immediately.
    await disk.dropBallast().catch(() => {});
    await forbid(unsent, "disk");
    const now = Date.now();
    emergencySince ??= now;
    const running = journal.open().filter(isSent);
    if (!running.length) return;
    if (now - emergencySince >= EMERGENCY_STOP_ALL_MS) {
      await forbid(() => journal.open().filter(isSent), "disk");
      return;
    }

    // Wait while any open row is already fenced for "disk" (survives runner restart) and not yet cleaned up, or until 60 s pass.
    const alreadyFenced = running.find(
      (row) => row.state === "fenced_started" && row.reason === "disk" && !row.cleaned,
    );
    if (alreadyFenced) {
      emergencyVictim ??= alreadyFenced.execution;
      emergencyVictimAt ??= now;
    }

    if (emergencyVictim) {
      const victimRow = journal.row(emergencyVictim);
      if (
        victimRow &&
        !victimRow.cleaned &&
        now - (emergencyVictimAt ?? now) < EMERGENCY_STOP_ALL_MS
      )
        return;
      emergencyVictim = undefined;
      emergencyVictimAt = undefined;
    }

    const ids = running.map((row) => row.execution);
    let victim: ExecutionId | undefined;
    let overLimit: ExecutionId[] = [];
    if (measuring) {
      // A measurement is already running: choose from the last two measurements right away.
      victim = lastUsage ? chooseVictim(ids, lastUsage, previousUsage) : ids[0];
    } else {
      measuring = (async () => {
        const result = await disk.pickVictim(
          ids,
          lastUsage,
          Date.now() + EMERGENCY_WALK_MS,
          diskLimits(running),
        );
        if (result.timedOut) {
          victim = lastUsage ? chooseVictim(ids, lastUsage, previousUsage) : ids[0];
        } else {
          previousUsage = lastUsage;
          lastUsage = result.usage;
          victim = result.victim;
          overLimit = result.overLimit;
        }
      })().finally(() => {
        measuring = undefined;
      });
      await measuring;
    }

    const toStop = overLimit.length ? overLimit : victim ? [victim] : ids.slice(0, 1);
    if (toStop.length) {
      emergencyVictim = toStop[0];
      emergencyVictimAt = Date.now();
      await forbid(() => toStop.flatMap((id) => journal.row(id) ?? []), "disk");
    }
  }

  async function keepSweeping(): Promise<void> {
    for (;;) {
      await sweep().catch(() => {});
      await pause(SWEEP);
    }
  }

  // --- Networks and proxy ---

  /** Networks come back before anything new gets one, however long the proxy is away. Until then a Stop works. */
  async function restore(): Promise<void> {
    for (;;) {
      try {
        // Asked each time: what is over meanwhile needs no network, and must not hold up the others.
        return await networks.restore(journal.open().map((row) => row.execution));
      } catch {
        await pause(1000);
      }
    }
  }

  /** A proxy that was restarted knows no rules any more, so every running step gets its own back. */
  async function watchProxy(): Promise<void> {
    await restored;
    let seen: string | undefined;
    for (;;) {
      const now = await containers.proxy().catch(() => undefined);
      if (now !== undefined && seen !== undefined && now !== seen) await restore();
      seen = now ?? seen;
      await pause(PROXY);
    }
  }

  // --- Executions that are over ---

  const known = (execution: ExecutionId): Entry => {
    const row = journal.row(execution);
    if (!row) throw new Error("The runner doesn't know this execution.");
    return row;
  };

  const isOver = (execution: ExecutionId) => known(execution).outcome !== undefined;

  /** `forget`: also what a CLI noted about its conversation, while the files stay. */
  async function cleanup(execution: ExecutionId, keep: "files" | "nothing", forget = false) {
    if (!journal.row(execution)) return null;
    if (!isOver(execution)) throw new Error("It is still running, so it can't be cleaned up.");
    reached("runner.cleaning");
    if (!known(execution).imageCheck) await beginnings.get(execution);
    const row = known(execution);
    await containers.remove(row.containerId ?? nameOf(execution), execution);
    await networks.remove(execution);
    await files.remove({ execution, privateOnly: keep === "files" });
    if (row.explainerDiskMb !== undefined && row.loginFolder && row.session)
      await agents?.keepRenewedLogin(rowCli(row), row.session, row.loginFolder);
    await agents?.removeRun(execution);
    if (row.conversation) {
      const conversation = row.conversation;
      if (keep === "nothing" || forget) {
        await gate.through(async () => {
          if (
            deletingChats.has(conversation) ||
            journal
              .open()
              .some((other) => other.conversation === conversation && other.outcome === undefined)
          )
            throw new Error("The conversation is still in use.");
          deletingChats.add(conversation);
        });
        try {
          if (keep === "nothing") await agents?.removeConversation(rowCli(row), conversation);
          else await agents?.forgetConversation(rowCli(row), conversation);
        } finally {
          deletingChats.delete(conversation);
        }
      }
      journal.write({ ...known(execution), cleaned: true, session: undefined });
      return null;
    }

    const remove = await gate.through(async () => {
      const current = known(execution);
      const session = keep === "nothing" ? current.session : undefined;
      if (
        session &&
        !deletingSessions.has(session) &&
        !journal
          .agentRows?.()
          .some((other) => other.execution !== execution && other.session === session)
      ) {
        deletingSessions.add(session);
        return session;
      }
      if (!session || !deletingSessions.has(session))
        journal.write({
          ...current,
          cleaned: true,
          ...(keep === "nothing" && { session: undefined }),
        });
    });
    if (remove) {
      try {
        await agents?.removeSession(rowCli(row), remove);
        const current = known(execution);
        journal.write({ ...current, cleaned: true, session: undefined });
      } finally {
        deletingSessions.delete(remove);
      }
    }

    return null;
  }

  // --- Checking a tool image ---

  async function checkImage(
    execution: ExecutionId,
    name: string,
    commands: string[],
    fetch: NonNullable<Images["fetchTool"]>,
    create: NonNullable<Images["createToolCheck"]>,
  ) {
    const key = "tool-image/" + execution;
    const admitted = await gate.through(async () => {
      if (
        journalBroken ||
        diskLevelNow !== undefined ||
        !journal.hasRoom() ||
        journal.noted("lock") ||
        journal.noted("update") ||
        journal.row(execution)
      )
        return false;
      journal.write({
        execution,
        owner: key,
        key,
        epoch: 1,
        state: "unknown",
        imageCheck: true,
        seconds: 15,
      });
      return true;
    });
    if (!admitted)
      throw new Refused(400, "This image check cannot start. Check the runner and try again.");
    let digest = "";
    let status: number | undefined;
    const work = (async () => {
      try {
        ({ digest } = await fetch(name));
        if (journal.row(execution)?.state !== "unknown") return;
        const id = await create(execution, digest, commands);
        const witness = await containers.witness();
        const row = journal.row(execution);
        if (row?.state !== "unknown") {
          await containers.remove(id, execution);
          return;
        }
        journal.write({ ...row, state: "created", containerId: id, witness });
        await start(execution, id, []);
      } finally {
        const row = known(execution);
        if (isSent(row)) {
          await follow(execution);
          while (known(execution).outcome === undefined) await pause(250);
          status = known(execution).imageCheckExit;
        } else {
          const latest = known(execution);
          if (latest.state !== "fenced_never")
            journal.write(fenced(latest, "The image check did not start."));
        }
      }
    })();
    beginnings.set(execution, work);
    try {
      await work;
    } finally {
      beginnings.delete(execution);
      await cleanup(execution, "nothing");
    }

    if (status === undefined)
      throw new Refused(400, "The image check stopped before it could finish.");
    toolImageResult(status, commands);
    return digest;
  }

  // --- Work that begins right away ---

  images.allow(JSON.parse(journal.noted("images") ?? "[]"));
  const restored = restore();
  for (const row of journal.open()) if (isSent(row)) void follow(row.execution);
  void keepSweeping();
  void keepMeasuring();
  void watchProxy();
  disk.watch((level) => void handleDisk(level).catch(() => {}));

  return {
    // --- Start and stop ---

    async launch(spec) {
      const answer = await gate.through(async () => {
        const before = journal.row(spec.execution) ?? journal.withKey(keyOf(spec));
        if (before) return { admitted: true as const, facts: factsOf(before) };
        const refused = refusal(spec);
        if (refused) return refused;
        const from = spec.files.from;
        if (
          spec.kind === "explainer" &&
          from !== "empty" &&
          from !== "none" &&
          !(await files.hasWorkspace(from))
        ) {
          return { admitted: false as const, why: "checkout_missing" as const, again: false };
        }
        const seconds =
          spec.kind === "ask_cli" ? 60 : spec.kind === "account_check" ? 120 : spec.limits.seconds;
        const bounded = {
          ...spec,
          limits: { ...spec.limits, seconds: Math.min(seconds, spec.limits.seconds) },
        };
        admit(bounded);
        beginInBackground(bounded);
        return { admitted: true as const };
      });
      return answer;
    },

    async stop(execution, reason) {
      const confirmed = await forbid(
        () => [
          journal.row(execution) ?? {
            execution,
            key: `never/${execution}`,
            epoch: 0,
            state: "unknown",
          },
        ],
        reason,
      );
      reached("runner.stop_noted");
      return confirmed;
    },

    raise_epoch: ({ owner, epoch }) =>
      forbid(
        () => journal.open().filter((row) => row.owner === owner && row.epoch < epoch),
        "replaced",
        () => journal.note(`epoch/${owner}`, String(Math.max(epoch, journal.epoch(owner)))),
      ),
    block({ login, secret, version, folder: namedFolder }) {
      const key = `login-block/${login}/${version}`;
      const secretUse = secret && `secret/${secret}/${version}`;
      let folder: string | undefined;
      return forbid(
        () => {
          folder = login
            ? (namedFolder ?? journal.noted(key) ?? journal.noted(`login/${login}`) ?? "")
            : undefined;
          if (login && namedFolder)
            return journal
              .open()
              .filter(
                (row) =>
                  row.toolFolders?.some(
                    ({ id, folder }) => id === login && folder === namedFolder,
                  ) ||
                  (row.toolLogin === login && row.toolFolder === namedFolder),
              );
          return unsent().filter(
            (row) =>
              (secretUse && row.uses?.includes(secretUse)) ||
              (login &&
                folder &&
                row.loginFolder === folder &&
                row.uses?.includes(`login/${login}`)),
          );
        },
        "It uses a login or secret that is no longer allowed.",
        () => {
          if (login) journal.note(key, folder ?? "");
          if (login && folder) journal.note(blockedFolder(login, folder), "yes");
          if (secretUse) journal.note(`blocked/${secretUse}`, "yes");
        },
      );
    },

    lock: (reason) =>
      forbid(journal.open, "locked", () => journal.note("lock", reason || "locked")),
    async update_mode(on) {
      await forbid(
        () => (on ? unsent() : []),
        "Runvo is being updated.",
        () => journal.note("update", on ? "yes" : ""),
      );
      return { quiet: journal.open().length === 0 && beginnings.size === 0 };
    },

    async use_login(login, folder) {
      let allowed = false;
      await forbid(
        () => {
          allowed =
            (!agents && !tools) || (loginBelongs(login, folder) && !folderBlocked(login, folder));
          return allowed
            ? unsent().filter(
                (row) => row.uses?.includes(`login/${login}`) && !usesFolder(row, folder),
              )
            : [];
        },
        "The login has changed.",
        () => {
          if (!allowed) return;
          const previous = journal.noted(`login/${login}`);
          const oldExecution =
            previous && previous !== folder ? signInExecution(previous) : undefined;
          const old = oldExecution && journal.row(oldExecution);
          if (old && !old.toolLogin) journal.write({ ...old, discardLogin: true });
          journal.note(`login/${login}`, folder);
          if (previous !== folder) journal.note(`blocked/login/${login}`, "");
        },
      );
      if (!allowed) throw new Error("This login folder is no longer available.");
      await cleanLogins();
      return null;
    },

    // --- State of the runner ---

    async inspect(execution) {
      const row = journal.row(execution);
      return row ? factsOf(row) : null;
    },

    list: async () => journal.uncleaned().map(factsOf),
    async tidy_skills(keep) {
      if (!agents?.shared) return null;
      const hashes = (row?: { skills?: string; memories?: string }) =>
        [row?.skills, row?.memories].filter((hash) => hash !== undefined);
      const containersUsing = (await containers.list()).flatMap(hashes);
      await agents.shared.tidy(() => {
        const preparing = [...beginnings.keys()].flatMap((execution) =>
          hashes(journal.row(execution)),
        );
        const inUse = journal.uncleaned().flatMap(hashes);
        return new Set([...keep, ...containersUsing, ...preparing, ...inUse]);
      });
      return null;
    },

    list_installations: () => containers.installations(),
    claim_live: async (firstOriginal, originals) =>
      journal.noted("lock") !== undefined
        ? refuse("locked", "This installation is stopped or locked.")
        : containers.claimLive(firstOriginal, originals),
    release_live: (firstOriginal) => containers.releaseLive(firstOriginal),
    usage: async () => {
      const locked = journal.noted("lock");
      return {
        diskFreeMb: (await disk.free()).mb,
        ...(diskLevelNow && { disk: diskLevelNow }),
        memoryFreeMb: Math.floor(freemem() / 1024 / 1024),
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        gitlabTools: true,
        toolFooters: true,
        ...(locked !== undefined && { locked }),
      };
    },

    // --- Files ---

    collect: async (execution) =>
      isOver(execution) ? files.collect(execution) : refuse("unavailable", "It is still running."),
    async publish(from, as, { owner, epoch }, reuse) {
      if (!isOver(from)) return refuse("unavailable", "It is still running.");
      if (epoch < journal.epoch(owner))
        return refuse("changed_meanwhile", "This step was restarted.");
      return files.publish(from, as, reuse);
    },

    take_back: (from, to) => files.takeBack(from, to),
    copy: (from, to) => files.copy(from, to),
    async delete_files(which) {
      await files.remove({ files: which });
      return null;
    },

    async attach(what, piece) {
      if (!agents) return refuse("unavailable", "This installation has no agents.");
      if (deletingChats.has(what.conversation))
        throw new Error("The conversation is being deleted.");
      if (journal.noted("lock")) return refuse("locked", "Runvo is locked.");
      if (diskLevelNow === "emergency")
        return refuse("unavailable", "The disk is full. Free some space and try again.");
      return agents.attach(what, piece);
    },

    async tidy_attachments(conversation, messages) {
      if (!deletingChats.has(conversation)) await agents?.tidyAttachments(conversation, messages);
      return null;
    },

    async *read_workspace(execution) {
      if (journal.noted("lock") || !isOver(execution))
        throw new Refused(404, "The workspace is unavailable.");
      yield* files.workspace(execution);
    },

    read_artifact: (file) => files.artifact(file),
    cleanup(execution, disposition, keep) {
      const clean = (cleanups.get(execution) ?? Promise.resolve())
        .catch(() => {})
        .then(() => cleanup(execution, keep, disposition === "dropped"));
      cleanups.set(execution, clean);
      return clean.finally(() => {
        if (cleanups.get(execution) === clean) cleanups.delete(execution);
      });
    },

    // --- Images ---

    async prepare_image(name, kind, execution) {
      try {
        if (kind === "tool") {
          const tool = isBuiltInTool(name) ? name : undefined;
          if (!tool) return refuse("unavailable", "This tool is unavailable.");
          const digest = tools?.(tool)?.image;
          if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest))
            return refuse(
              "unavailable",
              `${toolImageUnavailable(tool)} Run ./update to install it.`,
            );
          if (images.supportsImageMounts && !(await images.supportsImageMounts()))
            return refuse(
              "unavailable",
              `Enable Docker’s containerd image store to use the ${TOOLS[tool].provider} CLI.`,
            );
          return ok({ digest, ...(await images.look(digest)) });
        }
        if (Array.isArray(kind)) {
          if (!execution || !images.fetchTool || !images.createToolCheck)
            return refuse("unavailable", "This runner cannot check custom tool images.");
          const digest = await checkImage(
            execution,
            name,
            kind,
            images.fetchTool,
            images.createToolCheck,
          );
          return ok({ digest, user: "", volumes: [] });
        }
        const { digest } = await images.fetch(name);
        return { ok: true, value: { digest, ...(await images.look(digest)) } };
      } catch (error) {
        if (kind === "tool" && isGone(error))
          return refuse(
            "unavailable",
            `The ${name === "glab" ? TOOLS.glab.provider : TOOLS.gh.provider} CLI image is missing. Run ./update to install it.`,
          );
        if (error instanceof Refused) return refuse("invalid", error.message);
        throw error;
      }
    },

    async set_allowed_images(digests, version, definitions = []) {
      return gate.through(async () => {
        const current = Number(journal.noted("images_version") ?? 0);
        if (version < current) return null;
        journal.together(() => {
          journal.note("images", JSON.stringify(digests));
          journal.note("images_version", String(version));
          journal.note("named_tool_images", JSON.stringify(definitions));
        });
        images.allow(digests);
        setToolImages(definitions);
        return null;
      });
    },

    // --- Logs and terminals ---

    read_log(execution, from) {
      const row = known(execution);
      if (
        row.signIn ||
        row.imageCheck ||
        !row.containerId ||
        row.cleaned ||
        row.state === "fenced_never"
      )
        return nothing();
      return containers.log(row.containerId, from, (at) => {
        const whole = row.agent || isWhole(journal, execution, at);
        if (!whole)
          void forbid(() => [{ ...known(execution), logLost: true }], "log_limit").catch(() => {});
        return whole;
      });
    },

    async auth_session(input: SignInSpec) {
      const { login } = input;
      const tool = "tool" in input ? input.tool : undefined;
      const agent = "agent" in input ? input.agent : undefined;
      const method = "tool" in input ? input.method : undefined;
      const definition = "tool" in input ? input.definition : undefined;
      const host = "host" in input ? input.host : undefined;
      if (definition && method !== "device")
        return refuse("invalid", "Open the tool sign-in command.");
      if (tool === "glab" && method === "device") return refuse("invalid", GITLAB_TOKEN_ONLY);
      if (tool && (!tools?.(tool, definition) || !helperImage))
        return refuse("unavailable", toolImageUnavailable(tool));
      if (!tool && (!agent || !agents?.image(agent)))
        return refuse("unavailable", "This CLI image isn't available.");
      const command = "agent" in input ? input.command : toolSignIn(input, input.method);
      const hosts = "hosts" in input ? input.hosts : toolHosts([input], true);
      const answer = await gate.through(async () => {
        if (definition && !acceptsTool(definition.id, definition.digest))
          return refuse(
            "unavailable",
            "The runner is still receiving approval for this tool image. Try again in a moment.",
          );
        const current = journal.noted(`login/${login}`);
        const previous = (journal.agentRows?.() ?? journal.open()).find(
          (row) =>
            row.signIn &&
            rowCli(row) === (tool ?? agent) &&
            row.toolHost === host &&
            row.loginFolder !== undefined &&
            row.loginFolder !== current &&
            ("tool" in input || row.loginFolder.startsWith("main/") === (input.main === true)) &&
            !row.discardLogin &&
            row.uses?.includes(`login/${login}`) &&
            (row.outcome === undefined
              ? row.state !== "fenced_started"
              : loginBelongs(login, row.loginFolder)),
        );
        if (previous?.loginFolder) {
          if (tool && method && previous.signInMethod !== method && previous.outcome === undefined)
            return refuse(
              "changed_meanwhile",
              `A different ${toolLabel(tool)} sign-in terminal is already open. Finish it or press Ctrl-C to close it before switching methods.`,
            );
          return ok({ execution: previous.execution, folder: previous.loginFolder });
        }
        const execution = id<"execution">().parse(Bun.randomUUIDv7());
        const folder = tool
          ? `${login}/${execution}`
          : loginPath(execution, "main" in input ? input.main : undefined);
        const spec: LaunchSpec = {
          owner: `sign-in/${login}`,
          epoch: 0,
          execution,
          startKey: execution,
          generation: 1,
          kind: "account_check",
          image: tool ? "helper" : "agent",
          ...(agent && { ask: { agent, command }, login: { id: login, folder } }),
          ...(tool && { toolCheck: "candidate" as const }),
          env: {},
          secrets: [],
          tools: tool
            ? [
                {
                  tool,
                  id: login,
                  folder,
                  ...(host && { host }),
                  ...(definition && { definition }),
                },
              ]
            : [],
          files: { from: "none", siblings: {} },
          hosts,
          limits: { seconds: 900, cpu: 1, memoryMb: 1024, diskMb: 256, logMb: 1 },
        };
        if (
          journal.noted("lock") ||
          journal.noted("update") ||
          journalBroken ||
          !journal.hasRoom() ||
          diskLevelNow
        )
          return refuse("unavailable", "Runvo can't start a sign-in right now.");
        admit(spec, { command, method });
        beginInBackground(spec, { command, method });
        return ok({ execution, folder });
      });
      return answer;
    },

    async clean_login(login, folder) {
      await gate.through(async () => {
        const execution = signInExecution(folder);
        const row = execution && journal.row(execution);
        if (
          row?.signIn &&
          row.loginFolder === folder &&
          row.uses?.includes(`login/${login}`) &&
          (journal.noted(`login/${login}`) !== folder || folderBlocked(login, folder))
        ) {
          journal.write({ ...row, discardLogin: true });
        }
      });
      await cleanLogins();
      return null;
    },

    read_spool(execution, from) {
      const row = known(execution);
      return row.agent && !row.cleaned && agents ? agents.spool(execution, from) : nothing();
    },

    async connect_shim() {
      throw new Error("Connect to the agent socket in the run volume.");
    },

    async open_terminal(execution) {
      const row = known(execution);
      if (!row.signIn) throw new Error("There is no sign-in terminal for this execution.");
      await beginnings.get(execution);
      const terminal = terminals.get(execution);
      if (!terminal) throw new Error("The sign-in terminal is no longer available.");
      return terminal.open();
    },
  };
}
