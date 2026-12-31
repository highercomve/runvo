import type { Activity } from "@runvo/core";
import { safeActivityKind } from "./activity";
import { diffTexts, type FileDiff, readDiff } from "./diff";
import { safeHref } from "./markdown";
import { showHiddenChars } from "./text";

/** A name and its value, as people read them. */
export type NamedValue = { name: string; value: string };
export type Find = { line?: number; text: string };
export type PlanItem = { text: string; state: "open" | "now" | "done" };

export type ChangedFile = FileDiff & {
  path: string;
  isNew: boolean /** The numbers are the file's own, not only counted from the change's first line. */;
  placed: boolean;
};

/**
 * What is inside a call after a press. All texts are safe to show as they are; only `markdown`
 * still has to be read as such.
 */
export type CallBody =
  | { is: "command"; command: string; output: string; exit?: number }
  | { is: "file"; path: string; text: string; from: number; language?: string }
  | { is: "changes"; files: ChangedFile[]; said?: string }
  | {
      is: "finds";
      what: string;
      where?: string;
      files: { path: string; finds: Find[] }[];
      text?: string;
    }
  | {
      is: "web";
      address?: string;
      query?: string;
      links: { title: string; href: string; site: string }[];
      markdown?: string;
    }
  | { is: "plan"; items: PlanItem[] }
  | { is: "agent"; task: string; markdown: string }
  | { is: "text"; text: string }
  | { is: "markdown"; markdown: string }
  | { is: "fields"; input: NamedValue[]; answer: NamedValue[]; json(): string };

export type CallIcon =
  | "command"
  | "read"
  | "edit"
  | "search"
  | "web"
  | "plan"
  | "agent"
  | "tool"
  | "thinking"
  | "message"
  | "question"
  | "memory"
  | "error";

/** One call in words. */
export type CallLine = {
  icon: CallIcon;
  text: string;
  /** The whole of what `text` shortens. */
  whole?: string;
  added?: number;
  removed?: number;
  state: "running" | "done" | "failed" | "left";
  /** Why it failed, or that nobody knows its end. */
  why?: string;
};

type Values = Record<string, unknown>;

const valuesOf = (value: unknown): Values =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function pick(values: Values, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = values[name];
    if (typeof value === "string" && value) return value;
  }
}

const oneLine = (text: string, longest = 90) => {
  const line = showHiddenChars(
    text
      .slice(0, longest * 8)
      .replace(/\s+/g, " ")
      .trim(),
  );
  return line.length > longest ? `${line.slice(0, longest - 1)}…` : line;
};

const json = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "(too deeply nested to show)";
  }
};

const parsed = (text: string): unknown => {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const CUT = /\n\[cut here: (\d+) bytes in all\]$/;

/**
 * The drivers keep the first 32 KB of a text and say so at its end. Shorter texts with these words
 * only quote them.
 */
export function cutOff(value: unknown): { value: unknown; bytes?: number } {
  const mark = typeof value === "string" && value.length > 8000 ? CUT.exec(value) : null;
  return typeof value === "string" && mark
    ? { value: value.slice(0, mark.index), bytes: Number(mark[1]) }
    : { value };
}

/** What is there of JSON whose end is missing. */
function begunJson(text: string): unknown {
  let closing = "";
  let quoted = false;
  /** The last place where something whole ended. */
  let safe = { at: 0, closing };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") safe = { at: i, closing };
    else if (ch === "{" || ch === "[") {
      closing = (ch === "{" ? "}" : "]") + closing;
      safe = { at: i + 1, closing };
    } else if (ch === "}" || ch === "]") closing = closing.slice(1);
  }
  const end = quoted ? `${text.replace(/(?<!\\)((?:\\\\)*)\\(?:u[\da-f]{0,3})?$/i, "$1")}"` : text;
  const whole = parsed(end + closing);
  if (whole !== undefined) return whole;
  // Only a name or a value that isn't whole may be missing. Anything else was no JSON.
  return /^,?\s*(?:"(?:[^"\\]|\\.)*"?\s*:?\s*)?[\w.+-]*$/.test(text.slice(safe.at))
    ? parsed(text.slice(0, safe.at) + safe.closing)
    : undefined;
}

/**
 * The drivers turn a large value into JSON before they cut it: then this is the value again, as far
 * as it was kept.
 */
function reopened(value: unknown): unknown {
  const { value: text, bytes } = cutOff(value);
  return typeof text === "string" && bytes !== undefined ? (begunJson(text) ?? value) : value;
}

/** The words of an answer: a text, or the parts that the CLIs and MCP servers put it in. */
export function answerText(result: unknown): string {
  const { value } = cutOff(result);
  if (typeof value === "string") {
    if (!value.startsWith('[{"type":"text","text":"')) return value;
    const whole = parsed(value) ?? begunJson(value);
    return whole === undefined ? value : answerText(whole);
  }
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        const { type, text } = valuesOf(part);
        return typeof text === "string"
          ? text
          : type === "image"
            ? "[image]"
            : typeof part === "string"
              ? part
              : json(part);
      })
      .filter((text) => !/^agentId: \S+/.test(text))
      .join("\n");
  }
  const values = valuesOf(value);
  if (Array.isArray(values.content)) return answerText(values.content);
  const printed = [values.stdout, values.stderr, values.output, values.message].filter(
    (text) => typeof text === "string" && text,
  );
  return printed.length
    ? printed.join("\n")
    : value === undefined || value === null
      ? ""
      : json(value);
}

type Shape = Exclude<CallIcon, "message" | "error" | "question" | "memory" | "thinking">;
type Tool = { shape: Shape; name: string; server?: string; input: Values };

const inputs = new WeakMap<Activity, unknown>();

function inputOf(activity: Activity): unknown {
  if (!inputs.has(activity)) inputs.set(activity, reopened(activity.input));
  return inputs.get(activity);
}

function toolOf(activity: Activity): Tool {
  const kind = safeActivityKind(activity.kind);
  const input = valuesOf(inputOf(activity));
  const name = /^([A-Za-z]\w*)(?=: |$)/.exec(activity.title)?.[1] ?? "";
  if (kind === "mcp_call") {
    const [, server, tool] = /^([^\s:]+): (\S+)/.exec(activity.title) ?? [];
    return { shape: "tool", name: tool ?? (activity.title.split(" ")[0] || "tool"), server, input };
  }
  if (kind === "command") return { shape: "command", name, input };
  if (kind === "file_edit") return { shape: "edit", name, input };
  if (kind === "subagent") return { shape: "agent", name, input };
  if (kind === "plan" || name === "TaskCreate" || name === "TaskUpdate" || name === "TaskList")
    return { shape: "plan", name, input };
  if (kind === "search" && name !== "ToolSearch")
    return {
      shape: typeof input.pattern === "string" && input.type !== "findInPage" ? "search" : "web",
      name,
      input,
    };
  if (name === "WebFetch" || (kind === "tool_call" && pick(input, "url", "Url")))
    return { shape: "web", name, input };
  if (kind === "tool_call" && /^(?:Read|read_file|view_file|NotebookRead)$/.test(name))
    return { shape: "read", name, input };
  return { shape: "tool", name, input };
}

const pathOf = (input: Values) =>
  pick(input, "file_path", "notebook_path", "path", "Path", "AbsolutePath");

/** The start of a long path and its file, without what is between. */
export function shortPath(path: string, longest = 48): string {
  const shown = showHiddenChars(path);
  if (shown.length <= longest) return shown;
  const parts = shown.split("/");
  const file = parts.pop() ?? "";
  if (file.length >= longest - 2) return `…${file.slice(-(longest - 1))}`;
  let start = "";
  for (const part of parts) {
    if (start.length + part.length + file.length + 3 > longest) break;
    start += `${part}/`;
  }
  return `${start}…/${file}`;
}

/** Who gets the request: what stands before an @ is only a name. */
export const siteOf = (address: string): string =>
  showHiddenChars(/^https?:\/\/(?:[^/?#]*@)?([^/?#]+)/i.exec(address)?.[1] ?? "");

/** "create_issue" and "createIssue" as words. */
export function inWords(name: string): string {
  const words = showHiddenChars(name)
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? (words[0] ?? "").toUpperCase() + words.slice(1) : "";
}

/** Without the shell that Codex starts for it. */
function commandOf(activity: Activity, input: Values): string {
  const { value } = cutOff(activity.input);
  const command =
    pick(input, "command", "CommandLine") ?? (typeof value === "string" ? value : activity.title);
  const [, quote, inside, bare] =
    /^(?:\/usr)?(?:\/bin\/)?(?:ba|z)?sh -l?c (?:(['"])([\s\S]*)\1|([^\s'"\\]+))$/.exec(command) ??
    [];
  return !inside
    ? (bare ?? command)
    : quote === "'"
      ? inside.replaceAll(`'"'"'`, "'").replaceAll("'\\''", "'")
      : inside.replace(/\\(["\\$`])/g, "$1");
}

function shortCommand(command: string): string {
  const lines = command
    .trim()
    .replace(/^cd [^\s;&]+ (?:&&|;)\s*/, "")
    .split("\n");
  return oneLine(`${lines[0] ?? ""}${lines.length > 1 ? " …" : ""}`, 64);
}

const EXIT = /^(?:Error: )?Exit code (\d+)\n?/;
function printed(activity: Activity): { output: string; exit?: number } {
  const text = answerText(activity.result);
  const known = valuesOf(activity.result).exitCode;
  const said = activity.status === "failed" ? EXIT.exec(text) : null;
  const exit = typeof known === "number" ? known : said ? Number(said[1]) : undefined;
  return { output: said ? text.slice(said[0].length) : text, ...(exit && { exit }) };
}
const withoutTags = (text: string) => text.replace(/<\/?tool_use_error>/g, "");

function whyFailed(activity: Activity, shape?: Shape): string {
  const { exit } = shape === "command" ? printed(activity) : {};
  if (exit) return `exit code ${exit}`;
  const first = withoutTags(answerText(activity.result))
    .split("\n")
    .find((line) => line.trim());
  return first ? oneLine(first.replace(/^Error: /, ""), 120) : "it gave no reason";
}

/** Lines as `cat -n` numbers them. */
const NUMBERED = /^\s*(\d+)(?:\t|→)(.*)$/;
function numbered(text: string): { text: string; from: number; to: number } | undefined {
  const lines: string[] = [];
  let from = 0;
  for (const line of text.split("\n")) {
    const [, number, words = ""] = NUMBERED.exec(line) ?? [];
    if (number === undefined || (lines.length && Number(number) !== from + lines.length)) break;
    if (!lines.length) from = Number(number);
    lines.push(words);
  }
  return lines.length ? { text: lines.join("\n"), from, to: from + lines.length - 1 } : undefined;
}

function changesOf(activity: Activity, input: Values): ChangedFile[] {
  // Codex: a list of files with their diffs.
  const changes = inputOf(activity);
  if (Array.isArray(changes))
    return changes.flatMap((one) => {
      const change = valuesOf(one);
      const path = pick(change, "path");
      if (!path) return [];
      const diff = pick(change, "diff") ?? "";
      const type = pick(valuesOf(change.kind), "type") ?? pick(change, "kind");
      const isNew = type === "add";
      const file =
        isNew && !diff.includes("@@")
          ? diffTexts("", diff.replace(/\n$/, ""))
          : type === "delete" && !diff.includes("@@")
            ? diffTexts(diff.replace(/\n$/, ""), "")
            : readDiff(diff);
      return [
        {
          path: showHiddenChars(path),
          isNew,
          placed: file.rows.some(({ old, new: now }) => old !== undefined || now !== undefined),
          ...file,
        },
      ];
    });
  const path = showHiddenChars(pathOf(input) ?? "");
  const content = pick(input, "content", "new_source", "CodeContent");
  if (content !== undefined)
    return [
      {
        path,
        isNew: !/\bupdated\b/.test(answerText(activity.result).slice(0, 200)),
        placed: true,
        ...diffTexts("", content.replace(/\n$/, "")),
      },
    ];
  const shown = answerText(activity.result);
  const edits = Array.isArray(input.edits) ? input.edits.map(valuesOf) : [input];
  const files = edits.flatMap((edit) => {
    const before = pick(edit, "old_string", "old", "before", "TargetContent");
    const after = pick(edit, "new_string", "new", "after", "ReplacementContent");
    if (before === undefined && after === undefined) return [];
    // The new text is missing because it was cut off, not because there is none.
    if (after === undefined && cutOff(activity.input).bytes !== undefined) return [];
    const from = placeOf(shown, after ?? "");
    return [{ placed: from !== undefined, ...diffTexts(before ?? "", after ?? "", from ?? 1) }];
  });
  if (!files.length) return [];
  return [
    {
      path,
      isNew: false,
      placed: files.every(({ placed }) => placed),
      rows: files.flatMap(({ rows }, index) =>
        index ? [{ kind: "gap" as const, text: "…" }, ...rows] : rows,
      ),
      added: files.reduce((sum, { added }) => sum + added, 0),
      removed: files.reduce((sum, { removed }) => sum + removed, 0),
    },
  ];
}

/** Where the new text begins, if the answer quotes the file around it. */
function placeOf(answer: string, text: string): number | undefined {
  const wanted = text.split("\n");
  const lines = answer.split("\n").flatMap((line) => {
    const [, number, words = ""] = NUMBERED.exec(line) ?? [];
    return number === undefined ? [] : [{ number: Number(number), words }];
  });
  const at = lines.findIndex((_, index) =>
    wanted.every((line, step) => lines[index + step]?.words === line),
  );
  return text ? lines[at]?.number : undefined;
}

const IN_FILE = /^([^:]+):(\d+):(.*)$/;
const IN_ONLY = /^(\d+)[:-](.*)$/;
/** The lines of a search by file. Nothing if they don't tell which part of a line is the file's name. */
function findsOf(text: string, { name, input }: Tool): { path: string; finds: Find[] }[] {
  const only = pathOf(input);
  const mode = name === "Glob" ? "files" : pick(input, "output_mode");
  const lines = text
    .split("\n")
    .filter(
      (line) =>
        line.trim() &&
        !/^(?:Found \d+|No (?:files|matches) found|\(Results are truncated|\[Showing results|--$)/.test(
          line,
        ),
    );
  const files = new Map<string, Find[]>();
  const file = (path: string) => {
    const finds = files.get(path) ?? [];
    files.set(path, finds);
    return finds;
  };
  const named = new Set(lines.flatMap((line) => IN_FILE.exec(line)?.[1] ?? []));
  if (mode !== undefined && mode !== "content") lines.forEach(file);
  else if (only && lines.every((line) => IN_ONLY.test(line)))
    for (const line of lines) {
      const [, number, words = ""] = IN_ONLY.exec(line) ?? [];
      file(only).push({ line: Number(number), text: words });
    }
  else if (named.size) {
    let path = "";
    for (const line of lines) {
      const [, begin, number, words = ""] = IN_FILE.exec(line) ?? [];
      // A line around a find: "src/a.ts-11-const x".
      const near =
        begin === undefined
          ? [...line.matchAll(/-(\d+)-/g)].findLast(({ index }) => named.has(line.slice(0, index)))
          : undefined;
      path = begin ?? (near ? line.slice(0, near.index) : path);
      file(path).push(
        near
          ? { line: Number(near[1]), text: line.slice(near.index + near[0].length) }
          : begin === undefined
            ? { text: line }
            : { line: Number(number), text: words },
      );
    }
  } else if (mode === undefined) lines.forEach(file);
  return [...files].map(([path, finds]) => ({
    path: showHiddenChars(path),
    finds: finds.map((find) => ({ ...find, text: showHiddenChars(find.text) })),
  }));
}

function linksOf(result: unknown): {
  links: { title: string; href: string; site: string }[];
  rest: string;
} {
  const text = answerText(result);
  const line = /^Links: (\[.*\])$/m.exec(text);
  const found = line
    ? listOf(parsed(line[1] ?? ""))
    : listOf(typeof result === "string" ? parsed(result) : result);
  const links = found.flatMap((one) => {
    const { title, url } = valuesOf(one);
    const href =
      typeof url === "string" && showHiddenChars(url) === url && /^https?:/i.test(url)
        ? safeHref(url)
        : undefined;
    return href
      ? [
          {
            title: oneLine(typeof title === "string" && title ? title : href, 160),
            href,
            site: siteOf(href),
          },
        ]
      : [];
  });
  const rest = line ? text.slice(line.index + line[0].length) : links.length ? "" : text;
  return { links, rest: rest.trim() };
}

/** The items of a plan as any of the CLIs writes it. */
export function planOf(activity: Activity): PlanItem[] | undefined {
  // Any tool can have a field with such a name.
  if (activity.kind !== "plan") return undefined;
  const input = valuesOf(inputOf(activity));
  const items = Array.isArray(input.todos)
    ? input.todos
    : Array.isArray(input.plan)
      ? input.plan
      : undefined;
  return items?.map((one) => {
    const item = valuesOf(one);
    const status = pick(item, "status") ?? "";
    return {
      text: oneLine(pick(item, "content", "step", "title") ?? "", 400),
      state: status === "completed" ? "done" : /^in_?progress$/i.test(status) ? "now" : "open",
    };
  });
}

const MOST_FIELDS = 100;
/** A value as rows of name and text, whatever is in it. */
export function fieldsOf(value: unknown): NamedValue[] {
  const { value: whole } = cutOff(reopened(value));
  const start = typeof whole === "string" ? (parsed(whole) ?? whole) : whole;
  const rows: NamedValue[] = [];
  const add = (name: string, item: unknown, depth: number) => {
    if (rows.length >= MOST_FIELDS || item === undefined || item === null || item === "") return;
    const simple = (one: unknown) => typeof one !== "object" || one === null;
    if (simple(item))
      rows.push({
        name,
        value: showHiddenChars(typeof item === "boolean" ? (item ? "yes" : "no") : String(item)),
      });
    else if (Array.isArray(item) && item.every(simple))
      rows.push({ name, value: showHiddenChars(item.join(", ")) });
    else if (depth >= 3) rows.push({ name, value: showHiddenChars(json(item)) });
    else
      for (const [key, inner] of Object.entries(item))
        add(
          [name, Array.isArray(item) ? String(Number(key) + 1) : inWords(key)]
            .filter(Boolean)
            .join(" › "),
          inner,
          depth + 1,
        );
  };
  add("", start, 0);
  if (rows.length >= MOST_FIELDS)
    rows.push({ name: "", value: "There is more. “Show as JSON” has all of it." });
  return rows;
}

const VERBS: Record<Shape, [now: string, done: string, failed: string]> = {
  command: ["Running", "Ran", "Couldn't run"],
  read: ["Reading", "Read", "Couldn't read"],
  edit: ["Changing", "Changed", "Couldn't change"],
  search: ["Searching for", "Searched for", "Couldn't search for"],
  web: ["Looking up", "Looked up", "Couldn't look up"],
  plan: ["Planning", "Updated the plan", "Couldn't update the plan"],
  agent: ["Helper working:", "Helper:", "Helper failed:"],
  tool: ["Using", "Used", "Couldn't use"],
};

function lineOf(activity: Activity, over: boolean, held: boolean): CallLine {
  const state: CallLine["state"] =
    activity.status !== "running" ? activity.status : over ? "left" : "running";
  const kind = safeActivityKind(activity.kind);
  const failed = (shape?: Shape) => ({
    state,
    ...(state === "failed" && { why: whyFailed(activity, shape) }),
    ...(state === "left" && { why: "still running when the turn ended" }),
  });
  if (kind === "thinking")
    return {
      icon: "thinking",
      text: oneLine(answerText(activity.result).replace(/[*_`#]+/g, "") || activity.title, 120),
      state,
    };
  if (kind === "message")
    return {
      icon: "message",
      text: oneLine(
        activity.title === "Message" ? answerText(activity.result) : activity.title,
        120,
      ),
      state,
    };
  if (kind === "question")
    return {
      icon: "question",
      text: `${state === "running" ? "Asking" : "Asked"}: ${oneLine(activity.title.replace(/^question: /, ""))}`,
      ...failed(),
    };
  if (kind === "permission")
    return {
      icon: "question",
      text: `${state === "running" ? "Waiting for your permission" : "Asked for permission"}: ${oneLine(activity.title)}`,
      ...failed(),
    };
  if (kind === "memory")
    return {
      icon: "memory",
      text: `Memory: ${inWords(activity.title).toLowerCase()}`,
      ...failed(),
    };
  if (kind === "error")
    return {
      icon: "error",
      text: oneLine(activity.title, 160),
      state: "failed",
      ...(activity.result !== undefined && { why: whyFailed(activity) }),
    };
  if (kind === "usage" || kind === "unknown")
    return { icon: "tool", text: oneLine(activity.title) || "Something else", ...failed() };

  const { shape, name, server, input } = toolOf(activity);
  const [now, done, not] = VERBS[shape];
  const verb = state === "running" ? now : state === "failed" ? not : done;
  const line = (text: string, more: Partial<CallLine> = {}): CallLine => ({
    icon: shape,
    text,
    ...more,
    ...failed(shape),
  });
  if (shape === "command") {
    const command = commandOf(activity, input);
    const purpose = pick(input, "description");
    return line(
      purpose
        ? oneLine(purpose, 120)
        : `${state === "failed" ? done : verb} ${shortCommand(command)}`,
    );
  }
  if (shape === "read") {
    const path = pathOf(input) ?? activity.title.replace(/^\w+: /, "");
    const part = state === "done" && !held ? numbered(answerText(activity.result)) : undefined;
    return line(
      `${verb} ${shortPath(path)}${part ? `, ${part.from === part.to ? `line ${part.from}` : `lines ${part.from}–${part.to}`}` : ""}`,
      { whole: showHiddenChars(path) },
    );
  }
  if (shape === "edit") {
    const files = changesOf(activity, input);
    const path = files[0]?.path || pathOf(input) || activity.title.replace(/^\w+: /, "");
    const what = files.length > 1 ? `${files.length} files` : shortPath(path);
    const word = files.length === 1 && files[0]?.isNew && state === "done" ? "Wrote" : verb;
    const counts =
      files.length && !held && state !== "failed"
        ? {
            added: files.reduce((sum, file) => sum + file.added, 0),
            removed: files.reduce((sum, file) => sum + file.removed, 0),
          }
        : {};
    return line(`${word} ${what}`, {
      whole: files.length > 1 ? files.map((file) => file.path).join("\n") : showHiddenChars(path),
      ...counts,
    });
  }
  if (shape === "search") {
    const where = pathOf(input);
    return line(
      `${verb} “${oneLine(pick(input, "pattern") ?? "", 60)}”${where ? ` in ${shortPath(where, 36)}` : ""}`,
      where ? { whole: showHiddenChars(where) } : {},
    );
  }
  if (shape === "web") {
    const address = pick(input, "url", "Url");
    if (address)
      return line(`${verb} ${siteOf(address) || oneLine(address)}`, {
        whole: showHiddenChars(address),
      });
    const query =
      pick(input, "query") ??
      (typeof activity.input === "string"
        ? activity.input
        : activity.title.replace(/^(?:WebSearch|search_web): /, ""));
    return line(
      `${state === "running" ? "Searching" : state === "failed" ? "Couldn't search" : "Searched"} the web for “${oneLine(query, 60)}”`,
    );
  }
  if (shape === "plan") return line(verb);
  if (shape === "agent")
    return line(
      `${verb} ${oneLine(pick(input, "description", "prompt", "Prompt") ?? activity.title.replace(/^\w+: /, ""), 90)}`,
    );
  const tool = inWords(name);
  const about = pick(input, "query", "question", "skill", "title", "name", "description");
  return line(
    `${verb} ${server ? `${showHiddenChars(server)}: ` : ""}${tool ? tool.toLowerCase() : oneLine(activity.title)}${about ? ` “${oneLine(about, 50)}”` : ""}`,
  );
}

const lines = new WeakMap<Activity, Map<string, CallLine>>();

/** `over`: its turn has ended. `held`: a part of it isn't here yet. */
export function describeActivity(
  activity: Activity,
  { over = false, held = false }: { over?: boolean; held?: boolean } = {},
): CallLine {
  const known = lines.get(activity) ?? new Map<string, CallLine>();
  lines.set(activity, known);
  const key = `${over}${held}`;
  const line = known.get(key) ?? lineOf(activity, over, held);
  known.set(key, line);
  return line;
}

/** What a group counts it as. */
export function countedAs(activity: Activity): { shape: Shape; what?: string } {
  const { shape, input } = toolOf(activity);
  return {
    shape,
    ...((shape === "read" || shape === "edit") && { what: pathOf(input) ?? activity.title }),
  };
}

export function activityBody(activity: Activity): CallBody {
  const kind = safeActivityKind(activity.kind);
  const answer = answerText(activity.result);
  if (kind === "message" || kind === "thinking")
    return { is: "markdown", markdown: answer || answerText(activity.input) || activity.title };
  if (kind === "error" || kind === "permission")
    return {
      is: "text",
      text: showHiddenChars(
        [kind === "permission" ? answerText(activity.input) : activity.title, answer]
          .filter(Boolean)
          .join("\n\n"),
      ),
    };
  const tool = toolOf(activity);
  const { shape, input } = tool;
  const failed = activity.status === "failed";
  if (shape === "command")
    return { is: "command", command: commandOf(activity, input), ...printed(activity) };
  const fields = (): CallBody => ({
    is: "fields",
    input: fieldsOf(activity.input),
    answer: fieldsOf(answerOf(activity.result)),
    json: () => showHiddenChars(json({ input: activity.input, answer: activity.result })),
  });
  if (failed && shape !== "agent" && shape !== "edit") return fields();
  switch (shape) {
    case "read": {
      const path = pathOf(input) ?? "";
      const part = numbered(answer);
      return {
        is: "file",
        path: showHiddenChars(path),
        text: showHiddenChars(part?.text ?? answer),
        from: part?.from ?? 1,
        language: languageOf(path),
      };
    }
    case "edit": {
      const files = changesOf(activity, input);
      return files.length
        ? { is: "changes", files, ...(failed && { said: showHiddenChars(withoutTags(answer)) }) }
        : fields();
    }
    case "search": {
      const files = findsOf(answer, tool);
      return {
        is: "finds",
        what: showHiddenChars(pick(input, "pattern") ?? ""),
        where: showHiddenChars(pathOf(input) ?? ""),
        files,
        ...(!files.length && { text: showHiddenChars(answer) }),
      };
    }
    case "web": {
      const { links, rest } = linksOf(activity.result);
      const address = pick(input, "url", "Url");
      return {
        is: "web",
        ...(address
          ? { address: showHiddenChars(address) }
          : {
              query: showHiddenChars(
                pick(input, "query") ?? (typeof activity.input === "string" ? activity.input : ""),
              ),
            }),
        links,
        ...(rest && { markdown: rest }),
      };
    }
    case "plan": {
      const items = planOf(activity);
      const words = pick(input, "plan") ?? (Object.keys(input).length ? undefined : answer);
      return items ? { is: "plan", items } : words ? { is: "markdown", markdown: words } : fields();
    }
    case "agent":
      return {
        is: "agent",
        task: showHiddenChars(pick(input, "prompt", "Prompt", "description") ?? activity.title),
        markdown: answer,
      };
    default:
      return fields();
  }
}

/** What a tool gave, without what the servers wrap it in. */
function answerOf(given: unknown): unknown {
  const result = reopened(given);
  if (typeof result !== "object" || result === null) return result;
  const answer = answerText(result);
  const inside = parsed(answer) ?? (result === given ? undefined : begunJson(answer));
  return inside ?? (answer && !/^\s*[[{]/.test(answer) ? withoutTags(answer) : result);
}

/** By its ending, for the colours. */
export const languageOf = (path: string): string | undefined =>
  /\.([a-z\d]{1,12})$/i.exec(path)?.[1]?.toLowerCase();

export type ShellSpan = { text: string; is?: "program" | "option" | "text" };

/**
 * The parts of a command, for its colours. It only looks at quotes and spaces and never runs or
 * completes anything.
 */
export function shellSpans(command: string): ShellSpan[] {
  const spans: ShellSpan[] = [];
  let first = true;
  for (const [text] of command.matchAll(
    /"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?|\s+|[|&;()]+|[^\s|&;()"']+/g,
  )) {
    const quoted = text.startsWith('"') || text.startsWith("'");
    const glue = /^[\s|&;()]/.test(text);
    if (glue) {
      if (/[|&;(\n]/.test(text)) first = true;
      spans.push({ text });
      continue;
    }
    const before = spans.at(-1)?.text ?? " ";
    const begins = /[\s|&;()]$/.test(before);
    const assigns = /^\w+=/.test(text);
    if (quoted) spans.push({ text, is: "text" });
    else if (begins && first && !assigns) spans.push({ text, is: "program" });
    else spans.push(text.startsWith("-") && begins ? { text, is: "option" } : { text });
    if (!assigns) first = false;
  }
  return spans.map((span) => ({ ...span, text: showHiddenChars(span.text) }));
}
