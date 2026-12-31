import { parseArgs } from "node:util";
import {
  aboutText,
  describeOperation,
  findOperations,
  isOperation,
  type Operations,
  operationChange,
  type RunLine,
} from "@runvo/api";
import { type Client, callOperation, makeClient } from "@runvo/client";
import { bunPlatform } from "@runvo/client/bun";
import {
  type ButtonName,
  failureText,
  ok,
  operationCatalog,
  type PipelineId,
  type Problem,
  type ProjectId,
  pipelineText,
  type Result,
  type RunId,
  refuse,
  type Value,
} from "@runvo/core";
import { version } from "../../../package.json";
import { configDir, connectionFile, readConnection, saveConnection } from "./config";
import { followRun } from "./follow";
import { safeTerminalText as safe, safeJson } from "./safe";

export type CliIo = {
  stdout(text: string): Promise<void>;
  stderr(text: string): Promise<void>;
  readKey(): Promise<string>;
  onInterrupt(handler: () => void): () => void;
  configDir?: string;
  color?: boolean;
};

const HELP = `runvo — Runvo command line

Usage:
  runvo connect <address>                    Sign in with a key (asked for, or from standard input)
  runvo mcp                                  Serve tools over standard input and output
  runvo operations [words]                   Find available operations
  runvo describe <operation>                 Show its input, with an example
  runvo call <operation> [json]              Run an operation with JSON input
  runvo projects                             List projects
  runvo pipelines [project]                  List pipelines
  runvo check <file.yaml>                    Check a pipeline YAML file
  runvo start <pipeline> [--input name=value]... [--watch]
  runvo runs [project]                       List the newest runs
  runvo waiting-starts [project]             List starts still being checked
  runvo watch <run>                          Follow steps and logs live (Ctrl+C only stops watching)
  runvo stop <run> [--reason "text"]         Stop a run
  runvo resume|restart <run>                Let a run go on
  runvo version                              Show this program's version, and of everything on the server
  runvo --help                               Show this help

Add --json for scripts. Projects and pipelines by name or id.
`;

/** The exit code of a program ended by Ctrl+C. */
const INTERRUPTED = 130;

const BUTTONS: Record<string, ButtonName> = {
  stop: "stop_run",
  resume: "resume_run",
  restart: "restart_run",
};

function parse(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      reason: { type: "string" },
      watch: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      input: { type: "string", multiple: true },
    },
  });
  const [command, about, ...rest] = positionals;
  if (
    (command !== "operations" && !(command === "call" && rest.length === 1) && rest.length) ||
    ((command === "projects" || command === "version") && about)
  )
    throw new Error(`Unexpected: ${rest[0] ?? about}`);
  if (command !== "start" && (values.watch || values.input))
    throw new Error("--watch and --input belong to `runvo start`.");
  if (values.reason !== undefined && (command !== "stop" || values.reason.trim().length > 200))
    throw new Error("--reason is for stop and may have at most 200 characters.");
  const inputs = (values.input ?? []).map((pair): [string, string] => {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error("Use --input name=value.");
    return [pair.slice(0, at), pair.slice(at + 1)];
  });
  return {
    command,
    about,
    rest,
    inputs,
    json: values.json ?? false,
    watch: values.watch ?? false,
    reason: values.reason,
    help: values.help ?? false,
  };
}

/**
 * The address without a path. Without https, only on this computer: the key would travel in clear
 * text.
 */
function serverOf(address: string): Result<string> {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (url?.protocol !== "https:" && url?.protocol !== "http:")
    return refuse(
      "invalid",
      `Give the full address, like https://runvo.example.ts.net, not ${address}`,
    );
  const here = /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);
  if (url.protocol === "http:" && !here)
    return refuse(
      "invalid",
      "Use https://. With http://, others on the way could read your key; it only works for localhost.",
    );
  return ok(url.origin);
}

/** The one thing with this id or name. */
function pick<T extends { id: string; name: string }>(
  what: string,
  items: T[],
  wanted: string,
): Result<T> {
  const byId = items.find((item) => item.id === wanted);
  const found = byId ? [byId] : items.filter((item) => item.name === wanted);
  if (found[0] && found.length === 1) return ok(found[0]);
  if (!found.length) return refuse("not_found", `There is no ${what} "${wanted}".`);
  return refuse(
    "invalid",
    `More than one ${what} is named "${wanted}". Use an id: ${found.map((item) => item.id).join(", ")}`,
  );
}

async function projectOf(
  client: Client,
  wanted: string | undefined,
): Promise<Result<{ project?: ProjectId }>> {
  if (wanted === undefined) return ok({});
  const list = await client.call("project.list", {});
  const found = list.ok ? pick("project", list.value, wanted) : list;
  return found.ok ? ok({ project: found.value.id }) : found;
}

async function pipelinesOf(
  client: Client,
  where: { project?: ProjectId },
): Promise<Result<Operations["pipeline.list"]["out"]["items"]>> {
  const all = [];
  let next: string | undefined;
  do {
    const page = await client.call("pipeline.list", { ...where, ...(next && { next }) });
    if (!page.ok) return page;
    all.push(...page.value.items);
    next = page.value.next;
  } while (next);
  return ok(all);
}

/**
 * Texts from the command line as the types that the pipeline asks for. What doesn't fit stays a
 * text, and the server says so.
 */
async function inputsOf(
  client: Client,
  id: PipelineId,
  given: [string, string][],
): Promise<Result<Record<string, Value>>> {
  if (!given.length) return ok({});
  const pipeline = await client.call("pipeline.get", { id });
  if (!pipeline.ok) return pipeline;
  const read = pipelineText.read(pipeline.value.yaml);
  if (!read.ok) return read;
  const typed = (name: string, text: string): Value => {
    const type = read.value.inputs?.[name]?.type;
    if (type === "number" && text.trim() && Number.isFinite(Number(text))) return Number(text);
    if (type === "boolean" && (text === "true" || text === "false")) return text === "true";
    return text;
  };
  return ok(Object.fromEntries(given.map(([name, text]) => [name, typed(name, text)])));
}

/** Waits until the server has checked the code of a start. */
async function startedRun(
  client: Client,
  { run, checking }: { run?: RunId; checking?: string },
): Promise<Result<RunId>> {
  if (run) return ok(run);
  while (checking) {
    const check = await client.call("start.get", { id: checking });
    if (!check.ok) return check;
    if (check.value.run) return ok(check.value.run);
    if (check.value.state === "refused")
      return refuse("not_allowed", check.value.problem ?? "This start was refused.");
    await Bun.sleep(300);
  }
  return refuse("unavailable", "This start waits for your approval in the app.");
}

async function press(client: Client, id: RunId, button: ButtonName, stopReason?: string) {
  const before = await client.call("run.get", { id });
  const inspected =
    !before.ok && button === "stop_run" ? await client.call("run.inspect", { id }) : undefined;
  const basis = before.ok
    ? before.value.basis
    : inspected?.ok
      ? inspected.value.run.basis
      : undefined;
  if (basis === undefined) return before;
  const pressed = await client.call("run.press", {
    id,
    button,
    basis,
    ...(stopReason && { stopReason }),
  });
  if (!pressed.ok || !pressed.value.checking) return pressed;
  const started = await startedRun(client, { checking: pressed.value.checking });
  return started.ok ? client.call("run.get", { id: started.value }) : started;
}

/** The step that ended the run badly, and what happened. */
function whyFailed({ state, progress, ending, stop }: RunLine): string | undefined {
  if (stop) return stop;
  if (ending === "couldnt_check") {
    const issue = progress.find((step) => step.couldntCheck && !step.continuedAnyway);
    return issue && `(${issue.name}: ${issue.reason ?? "no reason"})`;
  }
  if (state === "succeeded") {
    const gaps = (progress ?? []).filter((step) => step.couldntCheck && step.continuedAnyway);
    return gaps.length ? `(not checked: ${gaps.map(({ name }) => name).join(", ")})` : undefined;
  }
  if (state !== "failed") return undefined;
  const broken = progress.filter(
    (step) => (step.state === "failed" || step.state === "lost") && !step.continuedAnyway,
  );
  const step = broken.find((step) => !step.couldntCheck) ?? broken[0];
  const text = step && failureText(step);
  return step && text && `(${step.name}: ${text})`;
}

const couldNotCheck = (io: CliIo) =>
  io.color ? "\x1b[33mcouldn’t check\x1b[0m" : "couldn’t check";

/** 0 only if the run succeeded, 75 if its checks could not run. */
async function watchRun(client: Client, run: RunId, io: CliIo, json: boolean): Promise<number> {
  const quit = new AbortController();
  const stopListening = io.onInterrupt(() => quit.abort());
  const interrupted = new Promise<undefined>((done) =>
    quit.signal.addEventListener("abort", () => done(undefined)),
  );
  const happened = followRun(client, run, quit.signal);
  try {
    for (;;) {
      const next = await Promise.race([happened.next(), interrupted]);
      if (!next || next.done) {
        await io.stderr("\nStopped watching. The run goes on.\n");
        return INTERRUPTED;
      }
      const event = next.value;
      if (event.is === "failed") return fail(io, event.problems, json);
      if (event.is === "lines") {
        const { execution, lines, step } = event;
        await io.stdout(
          lines
            .map((line) =>
              json
                ? safeJson({ is: "log", execution, ...(step && { step }), ...line })
                : `${step ? `${safe(step)} | ` : ""}${safe(line.text)}\n`,
            )
            .join(""),
        );
      } else if (json) await io.stdout(safeJson({ run, ...event }));
      else if (event.is === "step")
        await io.stdout(
          `[step] ${safe(event.step)}: ${event.couldntCheck ? couldNotCheck(io) : event.state === "lost" ? "unclear" : event.state}${event.reason ? ` (${safe([event.reason, event.words].filter(Boolean).join(": "))})` : ""}${event.retryAt !== undefined ? ` Tries again at ${new Date(event.retryAt).toISOString()}.` : ""}\n`,
        );
      else if (event.is === "waiting")
        await io.stdout("[run] waiting for your decision in the app\n");
      else if (event.is === "gap") await io.stdout(`[log] ${safe(event.why)}\n`);
      else
        await io.stdout(
          `[run] ${event.ending === "couldnt_check" ? couldNotCheck(io) : event.state}${event.stop ? ` · ${safe(event.stop)}` : ""}\n`,
        );
      if (event.is === "over")
        return event.ending === "couldnt_check" ? 75 : event.state === "succeeded" ? 0 : 1;
    }
  } finally {
    stopListening();
    void happened.return(undefined);
  }
}

const placeOf = ({ at }: Partial<Problem>): string =>
  [at?.line && `line ${at.line}`, at?.step && `step ${safe(at.step)}`].filter(Boolean).join(", ");

async function fail(
  io: CliIo,
  problems: (Partial<Problem> & { text: string })[],
  json: boolean,
): Promise<number> {
  if (json) await io.stdout(safeJson({ ok: false, problems }));
  else
    await io.stderr(
      problems
        .map((problem) => `${placeOf(problem) && `${placeOf(problem)}: `}${safe(problem.text)}\n`)
        .join(""),
    );
  return 1;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const dir = io.configDir ?? configDir();
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    await io.stderr(
      `${safe(error instanceof Error ? error.message : "This can't be read.")}\nSee runvo --help.\n`,
    );
    return 1;
  }
  const { command, about, rest, inputs, json, watch, help, reason } = parsed;
  /** Prints an answer, as JSON or line by line. */
  async function show<T>(answer: Result<T>, lines: (value: T) => string[]): Promise<number> {
    if (!answer.ok) return fail(io, answer.problems, json);
    await io.stdout(
      json
        ? safeJson(answer.value)
        : lines(answer.value)
            .map((line) => `${safe(line)}\n`)
            .join(""),
    );
    return 0;
  }

  if (help || !command) {
    await io.stdout(HELP);
    return 0;
  }
  if (command === "operations") {
    const words = [about, ...rest].filter(Boolean).join(" ");
    const items = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = findOperations(words, offset);
      items.push(...page.items);
      offset = page.nextOffset;
    }
    return show(ok(items), (entries) =>
      entries.map(
        ({ name, kind, decides, description }) => `${name}  ${kind}  ${decides}  ${description}`,
      ),
    );
  }
  if (command === "describe" && about) {
    if (!isOperation(about))
      return fail(io, [{ text: "Unknown operation. Find its name with runvo operations." }], json);
    await io.stdout(JSON.stringify(describeOperation(about), null, 2));
    return 0;
  }
  const needs = {
    describe: "<operation>",
    call: "<operation> [json]",
    connect: "<address>",
    check: "<file.yaml>",
    start: "<pipeline>",
    watch: "<run>",
    stop: "<run>",
    resume: "<run>",
    restart: "<run>",
  }[command];
  if (!needs && !["projects", "pipelines", "runs", "waiting-starts", "version"].includes(command))
    return fail(io, [{ text: `There is no command "${command}". See runvo --help.` }], json);
  if (needs && !about) return fail(io, [{ text: `Usage: runvo ${command} ${needs}` }], json);
  const wanted = about ?? "";

  if (command === "check") {
    const file = Bun.file(wanted);
    if (!(await file.exists())) return fail(io, [{ text: `There is no file ${wanted}` }], json);
    const read = pipelineText.read(await file.text());
    const compiled = read.ok ? pipelineText.compile(read.value) : read;
    return show(
      compiled.ok ? ok({ ok: true, name: compiled.value.pipeline.name }) : compiled,
      ({ name }) => [`OK: ${name}`],
    );
  }

  let updating = false;
  const onMaintenance = () => {
    if (updating) return;
    updating = true;
    void io.stderr("Runvo is being updated. Waiting for it to come back.\n");
  };

  if (command === "connect") {
    const server = serverOf(wanted);
    if (!server.ok) return fail(io, server.problems, json);
    const address = server.value;
    const key = (await io.readKey()).trim();
    if (!key) return fail(io, [{ text: "No key was given." }], json);
    // The key kept until now belongs to another server, so it isn't read here.
    const keep = {
      get: async () => undefined,
      set: async () => saveConnection(dir, { address, key }),
    };
    const signedIn = await makeClient(address, {
      ...bunPlatform({ server: address, keepIn: connectionFile(dir), onMaintenance }),
      keep,
    }).session.signIn({ key });
    return show(signedIn.ok ? ok({ ok: true, address }) : signedIn, () => [
      `Connected to ${address}`,
    ]);
  }

  // Also without a server.
  if (command === "version" && !json) await io.stdout(`Command line: ${version}\n`);
  const kept = await readConnection(dir);
  if (!kept) return fail(io, [{ text: "Not connected. Run: runvo connect <address>" }], json);
  const client = makeClient(
    kept.address,
    bunPlatform({ server: kept.address, keepIn: connectionFile(dir), onMaintenance }),
  );

  if (command === "call") {
    if (!isOperation(wanted))
      return fail(io, [{ text: "Unknown operation. Find its name with runvo operations." }], json);
    let given: unknown = {};
    try {
      given = JSON.parse(rest[0] ?? "{}");
    } catch {
      return fail(io, [{ text: "Operation input must be JSON." }], json);
    }
    if (
      !given ||
      typeof given !== "object" ||
      Array.isArray(given) ||
      JSON.stringify(given).includes(kept.key)
    )
      return fail(
        io,
        [{ text: "Give a JSON object and keep the connection key out of it." }],
        json,
      );
    const wrapped =
      "input" in given ||
      "confirm" in given ||
      "requestId" in given ||
      "offset" in given ||
      "data" in given;
    const args = operationChange.safeParse(
      wrapped ? { ...given, operation: wanted } : { operation: wanted, input: given },
    );
    if (!args.success)
      return fail(io, [{ text: "Check the operation input, requestId, confirm or offset." }], json);
    if (args.data.data && Buffer.from(args.data.data, "base64").includes(kept.key))
      return fail(io, [{ text: "Keep the connection key out of the file." }], json);
    const answer = await callOperation(
      client,
      kept.address,
      operationCatalog[wanted].kind === "read" ? "read" : "change",
      args.data,
      {
        newId: () => crypto.randomUUID(),
        encode: (bytes) => Buffer.from(bytes).toString("base64"),
        upload:
          args.data.data === undefined
            ? undefined
            : new Blob([Buffer.from(args.data.data, "base64")]),
      },
    );
    if (!answer.ok)
      return fail(
        io,
        answer.problems.map((problem) => ({
          ...problem,
          text: problem.text.replaceAll(kept.key, "[hidden]"),
        })),
        json,
      );
    await io.stdout(safeJson(answer.value).replaceAll(kept.key, "[hidden]"));
    return 0;
  }

  if (command === "projects")
    return show(await client.call("project.list", {}), (projects) =>
      projects.map(
        (project) => `${project.id}  ${project.name}${project.paused ? "  (paused)" : ""}`,
      ),
    );

  if (command === "version") {
    const about = await client.call("system.about", {});
    return show(about.ok ? ok({ commandLine: version, ...about.value }) : about, aboutText);
  }

  if (command === "pipelines") {
    const where = await projectOf(client, about);
    return show(where.ok ? await pipelinesOf(client, where.value) : where, (pipelines) =>
      pipelines.map((pipeline) => `${pipeline.id}  ${pipeline.name}`),
    );
  }

  if (command === "waiting-starts") {
    const where = await projectOf(client, about);
    const list = where.ok ? await client.call("start.waiting", where.value) : where;
    return show(list.ok ? ok(list.value.items) : list, (items) =>
      items.map((start) => `${start.id}  ${start.name}  ${start.startedBy}  ${start.reason}`),
    );
  }

  if (command === "runs") {
    const where = await projectOf(client, about);
    const page = where.ok ? await client.call("run.list", where.value) : where;
    if (page.ok && page.value.next)
      await io.stderr(`Only the newest ${page.value.items.length} runs are shown.\n`);
    return show(page.ok ? ok(page.value.items) : page, (runs) =>
      runs.map((run) =>
        [
          run.id,
          run.ending === "couldnt_check" ? couldNotCheck(io) : run.state,
          run.title ?? run.name,
          whyFailed(run),
        ]
          .filter(Boolean)
          .join("  "),
      ),
    );
  }

  if (command === "start") {
    const all = await pipelinesOf(client, {});
    const found = all.ok ? pick("pipeline", all.value, wanted) : all;
    if (!found.ok) return fail(io, found.problems, json);
    const values = await inputsOf(client, found.value.id, inputs);
    const asked = values.ok
      ? await client.call("start.now", { pipeline: found.value.id, inputs: values.value })
      : values;
    const started = asked.ok ? await startedRun(client, asked.value) : asked;
    if (started.ok && watch) return watchRun(client, started.value, io, json);
    return show(started.ok ? ok({ run: started.value }) : started, ({ run }) => [run]);
  }

  const button = BUTTONS[command];
  if (button)
    return show(await press(client, wanted as RunId, button, reason), (run) => [
      `${run.id}  ${run.state}`,
    ]);
  return watchRun(client, wanted as RunId, io, json);
}
