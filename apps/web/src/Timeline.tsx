import type { Activity, Result } from "@runvo/core";
import {
  type AnsiSpan,
  activityBody,
  ansiLines,
  type CallBody,
  type CallIcon,
  type CallLine,
  cutOff,
  describeActivity,
  failedIn,
  formatBytes,
  formatDuration,
  groupLine,
  type NamedValue,
  shellSpans,
  showHiddenChars,
  type TimelineCall,
  type TimelineRow,
} from "@runvo/screens";
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CodeBlock, CopyButton, Diff, ShowAll } from "./CodeBlock";
import { SafeMarkdown, Tick } from "./Markdown";

/** What the rows of one turn share. */
export type TurnView = {
  /** Nothing of it goes on, so what is still "running" was left. */
  over: boolean;
  /** Addresses for mail are links too, as in the activity of a step. */
  mail?: boolean;
  appLink?(href: string): boolean;
  card?(id: string): ReactNode;
  isOpen(key: string): boolean | undefined;
  toggle(key: string, open: boolean): void;
  /** Asks for a call that was too large to be sent at once. */
  whole?(activity: string): Promise<Result<Activity>>;
  /** Draws parts of a kind of their own: run cards, proposals. */
  part?(part: Extract<TimelineRow, { is: "part" }>["part"]): ReactNode;
  /** This device's clock is so far behind the server's. */
  ahead: number;
};
const Turn = createContext<TurnView>({
  over: true,
  isOpen: () => undefined,
  toggle() {},
  ahead: 0,
});
export const TurnProvider = Turn.Provider;

/** What is open in a turn stays open wherever it moves. */
export function useOpened() {
  const [opened, setOpened] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  return {
    isOpen: (key: string) => opened.get(key),
    toggle: (key: string, open: boolean) => setOpened((before) => new Map(before).set(key, open)),
    any: [...opened.values()].includes(true),
  };
}

const PATHS: Record<CallIcon, string> = {
  command: "M4 6l5 6-5 6M12 18h8",
  read: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6",
  edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  search: "M10.5 4a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM15.5 15.5L20 20",
  web: "M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  plan: "M4 6l1.5 1.5L8 5M4 13l1.5 1.5L8 12M12 6h8M12 13h8M12 19h8",
  agent: "M12 4a4 4 0 100 8 4 4 0 000-8zM5 20c0-4 3-6 7-6s7 2 7 6",
  tool: "M14 6a4 4 0 005 5l-8 8a2 2 0 01-4-4l8-8zM19 11l1-4-3-3-3 2",
  thinking:
    "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM18 16l.8 2.2L21 19l-2.2.8L18 22l-.8-2.2L15 19l2.2-.8z",
  message: "M4 5h16v11H9l-5 4z",
  question:
    "M12 3a9 9 0 100 18 9 9 0 000-18zM9.5 9.5a2.5 2.5 0 114 2c-1 .7-1.5 1.200-1.500 2.500M12 17v.01",
  memory: "M6 3h12v18l-6-4-6 4z",
  error: "M12 3l10 18H2zM12 10v5M12 18v.01",
};
export function Icon({ name }: { name: CallIcon }) {
  return (
    <svg
      className="call-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Counts by itself, without drawing anything else again. */
export function Elapsed({ from, ahead = 0 }: { from: number; ahead?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return formatDuration(from, now + ahead);
}

export function TimelineRows({ rows }: { rows: TimelineRow[] }) {
  return rows.map((row) => <Row key={row.key} row={row} />);
}

export function Row({ row }: { row: TimelineRow }) {
  const { part, over, mail, appLink, card } = use(Turn);
  switch (row.is) {
    case "text":
      return (
        <SafeMarkdown
          text={row.markdown}
          webLinksOnly={!mail}
          appLink={appLink}
          writing={row.writing && !over}
        />
      );
    case "line":
      return <CallRow call={{ activity: row.activity, held: row.held, inside: [] }} />;
    case "calls": {
      const [only] = row.calls;
      return row.calls.length === 1 && only ? (
        <CallRow call={only} />
      ) : (
        <CallGroup name={row.key} calls={row.calls} />
      );
    }
    case "plan":
      return <Plan items={row.items} />;
    case "part":
      return part?.(row.part) ?? null;
    case "card":
      return card?.(row.id) ?? null;
  }
}

function CallGroup({ name, calls }: { name: string; calls: TimelineCall[] }) {
  const { isOpen } = use(Turn);
  const open = isOpen(name) ?? calls.some(({ activity }) => isOpen(activity.id));
  return (
    <div className="call-group">
      <GroupLine name={name} calls={calls} open={open} />
      {open ? (
        <div className="call-inside">
          {calls.map((call) => (
            <CallRow key={call.activity.id} call={call} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The line that stands for all of a group. */
export function GroupLine({
  name,
  calls,
  open,
}: {
  name: string;
  calls: TimelineCall[];
  open: boolean;
}) {
  const { toggle, over, ahead } = use(Turn);
  const newest = over ? undefined : calls.findLast(({ activity }) => activity.status === "running");
  const failed = failedIn(calls);
  const begin = Math.min(...calls.map(({ activity }) => activity.begin));
  const end = Math.max(...calls.map(({ activity }) => activity.end ?? activity.begin));
  const line: CallLine = newest
    ? describeActivity(newest.activity, { held: !!newest.held })
    : {
        icon: describeActivity(
          (
            calls.at(-1) ?? {
              activity: { id: "", kind: "unknown", status: "done", title: "", begin },
            }
          ).activity,
        ).icon,
        text: groupLine(calls),
        state: "done",
      };
  return (
    <LineButton
      line={line}
      open={open}
      press={() => toggle(name, !open)}
      time={
        newest ? <Elapsed from={newest.activity.begin} ahead={ahead} /> : formatDuration(begin, end)
      }
      note={failed ? `${failed} failed` : newest ? `${calls.length} calls` : undefined}
      bad={failed > 0 && !newest}
    />
  );
}

function LineButton({
  line,
  open,
  press,
  time,
  note,
  bad,
}: {
  line: CallLine;
  open: boolean;
  press(): void;
  time?: ReactNode;
  note?: string;
  bad?: boolean;
}) {
  const state =
    line.state === "left"
      ? "is-left"
      : line.state === "failed" || bad
        ? "is-failed"
        : line.state === "running"
          ? "is-running"
          : "";
  return (
    <button
      type="button"
      className={`call-line ${line.icon === "thinking" ? "is-thinking" : ""} ${state}`}
      aria-expanded={open}
      title={line.whole}
      onClick={press}
    >
      <Icon name={line.icon} />
      <span className="call-words">
        <span className="call-text">{line.text}</span>
        {line.added === undefined ? null : (
          <span className="call-counts">
            <span className="is-added">+{line.added}</span>{" "}
            <span className="is-removed">−{line.removed}</span>
          </span>
        )}
        {line.why ? (
          <span className="call-why">
            {line.state === "failed" ? `Failed: ${line.why}` : line.why}
          </span>
        ) : null}
        {note ? <span className={bad ? "call-why" : "call-note"}>{note}</span> : null}
      </span>
      {time === undefined ? null : <span className="call-time">{time}</span>}
      <svg className="call-arrow" viewBox="0 0 12 12" aria-hidden="true">
        <path
          d="M4 2l4 4-4 4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

/** One call: its line, and what is inside once it is open. */
export function CallRow({ call }: { call: TimelineCall }) {
  const { isOpen, toggle, over, ahead } = use(Turn);
  const { activity, held, inside } = call;
  const open = isOpen(activity.id) ?? false;
  const line = describeActivity(activity, { over, held: !!held });
  const time =
    activity.end !== undefined ? (
      formatDuration(activity.begin, activity.end)
    ) : line.state === "running" ? (
      <Elapsed from={activity.begin} ahead={ahead} />
    ) : undefined;
  return (
    <div className="call">
      <LineButton
        line={line}
        open={open}
        press={() => toggle(activity.id, !open)}
        time={line.icon === "thinking" ? undefined : time}
      />
      {open ? (
        <div className="call-box">
          {held ? (
            <Held key={activity.status} activity={activity} bytes={held} />
          ) : (
            <Body activity={activity} />
          )}
          {inside.length ? (
            <div className="call-inside">
              <TimelineRows rows={inside} />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Held({ activity, bytes }: { activity: Activity; bytes: number }) {
  const { whole } = use(Turn);
  const [got, setGot] = useState<Result<Activity>>();
  const [round, setRound] = useState(0);
  const ask = useRef(whole);
  ask.current = whole;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` asks again.
  useEffect(() => {
    let here = true;
    setGot(undefined);
    ask
      .current?.(activity.id)
      .then((result) => {
        if (here) setGot(result);
      })
      .catch(() => {
        if (here)
          setGot({
            ok: false,
            problems: [{ code: "unavailable", text: "The connection was lost." }],
          });
      });
    return () => {
      here = false;
    };
  }, [activity.id, round]);
  if (got?.ok) return <Body activity={got.value} />;
  return (
    <p className="call-quiet" role="status">
      {got ? (
        <>
          {got.problems.map(({ text }) => text).join(" ")}{" "}
          <button type="button" className="quiet-button" onClick={() => setRound(round + 1)}>
            Try again
          </button>
        </>
      ) : (
        `Loading ${formatBytes(bytes)}…`
      )}
    </p>
  );
}

/** What is inside a call, by its kind. */
function Body({ activity }: { activity: Activity }) {
  const body = useMemo(() => activityBody(activity), [activity]);
  const cut = Math.max(cutOff(activity.input).bytes ?? 0, cutOff(activity.result).bytes ?? 0);
  return (
    <>
      <BodyOf body={body} running={activity.status === "running"} />
      {cut ? (
        <p className="call-quiet">
          This was cut: only the first 32 KB of {formatBytes(cut)} were kept.
        </p>
      ) : null}
    </>
  );
}

function BodyOf({ body, running }: { body: CallBody; running: boolean }) {
  switch (body.is) {
    case "command":
      return (
        <>
          <Command text={body.command} />
          {body.output ? (
            <Output text={body.output} />
          ) : running ? null : (
            <p className="call-quiet">It printed nothing.</p>
          )}
          {body.exit === undefined ? null : <p className="call-exit">Exit code {body.exit}</p>}
        </>
      );
    case "file":
      return (
        <>
          <Path text={body.path} />
          {body.text ? (
            <CodeBlock text={body.text} language={body.language} from={body.from} />
          ) : running ? null : (
            <p className="call-quiet">The file is empty.</p>
          )}
        </>
      );
    case "changes":
      return (
        <>
          {body.files.map((file, place) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a file can be changed twice.
            <div key={place} className="call-part">
              <Path text={file.path} />
              {file.isNew ? (
                <CodeBlock
                  text={file.rows.map(({ text }) => showHiddenChars(text)).join("\n")}
                  language={/\.([a-z\d]+)$/i.exec(file.path)?.[1]}
                  name="New file"
                  from={1}
                />
              ) : (
                <Diff
                  diff={{
                    ...file,
                    rows: file.rows.map((row) => ({ ...row, text: showHiddenChars(row.text) })),
                  }}
                  name={file.placed ? "Changes" : "Changes, counted from their first line"}
                  copy={file.rows
                    .map(
                      ({ kind, text }) =>
                        `${kind === "add" ? "+" : kind === "remove" ? "-" : " "}${text}`,
                    )
                    .join("\n")}
                />
              )}
            </div>
          ))}
          {body.said ? <Output text={body.said} /> : null}
        </>
      );
    case "finds":
      return <Finds body={body} running={running} />;
    case "web":
      return (
        <>
          <p className="call-path">{body.address ?? `“${body.query}”`}</p>
          {body.links.length ? (
            <ul className="call-links">
              {body.links.map(({ title, href, site }, place) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: an address can be there twice.
                <li key={place}>
                  <a href={href} target="_blank" rel="noopener noreferrer" className="md-link">
                    {title}
                  </a>{" "}
                  <span className="md-address">{site}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {body.markdown ? (
            <SafeMarkdown text={body.markdown} webLinksOnly={!use(Turn).mail} />
          ) : null}
        </>
      );
    case "plan":
      return <Plan items={body.items} />;
    case "agent":
      return (
        <>
          <h4 className="call-title">Task</h4>
          <Plain text={body.task} />
          {body.markdown ? (
            <>
              <h4 className="call-title">Answer</h4>
              <SafeMarkdown text={body.markdown} webLinksOnly={!use(Turn).mail} />
            </>
          ) : null}
        </>
      );
    case "text":
      return <Output text={body.text} />;
    case "markdown":
      return <SafeMarkdown text={body.markdown} webLinksOnly={!use(Turn).mail} />;
    case "fields":
      return <Fields body={body} running={running} />;
  }
}

const Path = ({ text }: { text: string }) => (text ? <p className="call-path">{text}</p> : null);

/** A text whose first four lines are there at once. */
function Plain({ text }: { text: string }) {
  return (
    <Fold text={text}>
      <p className="call-plain">{text}</p>
    </Fold>
  );
}

function Fold({ text, children }: { text: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(text.split("\n").length > 4);
  useLayoutEffect(() => {
    const element = box.current;
    if (element && !open && element.scrollHeight > element.clientHeight + 2) setLong(true);
  });
  return (
    <div>
      <div ref={box} className={open ? "" : "call-fold"}>
        {children}
      </div>
      {long ? (
        <button
          type="button"
          className="quiet-button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show more"}
        </button>
      ) : null}
    </div>
  );
}

function Command({ text }: { text: string }) {
  const spans = useMemo(() => shellSpans(text), [text]);
  return (
    <div className="call-command">
      <Fold text={text}>
        <pre>
          <span className="call-prompt" aria-hidden="true" />
          {spans.map(({ text, is }, place) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a piece has only its place.
            <span key={place} className={is && `shell-${is}`}>
              {text}
            </span>
          ))}
        </pre>
      </Fold>
      <CopyButton text={text} name="Copy command" />
    </div>
  );
}

const LAST = 20;
/** What a program printed. It opens at its end, and its lower edge can be pulled down. */
function Output({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const field = useRef<HTMLPreElement>(null);
  const lines = useMemo(() => ansiLines(text), [text]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: at its end again after either changed.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    // Its first height only: a largest one in the style sheet would also stop the person who pulls.
    element.style.height = "auto";
    element.style.height = `${Math.min(element.offsetHeight, open ? window.innerHeight * 0.6 : 256)}px`;
    element.scrollTop = element.scrollHeight;
  }, [open, text]);
  const from = open ? 0 : Math.max(0, lines.length - LAST);
  return (
    <div>
      {lines.length > LAST ? (
        <ShowAll all={lines.length} open={open} toggle={() => setOpen(!open)} />
      ) : null}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: what scrolls needs the keyboard too. */}
      <pre ref={field} className="call-output" tabIndex={0}>
        {lines.slice(from).map((line, place) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a line has only its place.
          <span key={from + place}>
            <AnsiLine spans={line} />
            {"\n"}
          </span>
        ))}
      </pre>
    </div>
  );
}

function AnsiLine({ spans }: { spans: AnsiSpan[] }) {
  return spans.map(({ text, color, bold, dim, underline }, place) =>
    color || bold || dim || underline ? (
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: a piece has only its place.
        key={place}
        className={[
          color && `ansi-${color}`,
          bold && "font-bold",
          dim && "ansi-dim",
          underline && "underline",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        {text}
      </span>
    ) : (
      text
    ),
  );
}

function Finds({ body, running }: { body: Extract<CallBody, { is: "finds" }>; running: boolean }) {
  const [open, setOpen] = useState(false);
  const all = body.files.length;
  return (
    <>
      <p className="call-path">
        “{body.what}”{body.where ? ` in ${body.where}` : ""}
      </p>
      {body.text ? <Plain text={body.text} /> : null}
      {all || running || body.text ? null : <p className="call-quiet">Nothing was found.</p>}
      <ul className="call-finds">
        {(open ? body.files : body.files.slice(0, LAST)).map(({ path, finds }) => (
          <li key={path}>
            <span className="call-path">{path}</span>
            {finds.length ? (
              <pre>
                {finds.map(({ line, text }, place) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a line can be there twice.
                  <span key={place}>
                    <span className="line-number" data-number={line ?? ""} aria-hidden="true" />
                    {text}
                    {"\n"}
                  </span>
                ))}
              </pre>
            ) : null}
          </li>
        ))}
      </ul>
      {all > LAST ? (
        <ShowAll all={all} open={open} toggle={() => setOpen(!open)} what="files" />
      ) : null}
    </>
  );
}

function Plan({ items }: { items: { text: string; state: "open" | "now" | "done" }[] }) {
  return (
    <ul className="call-plan" aria-label="Plan">
      {items.map(({ text, state }, place) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: an item keeps its place while it changes.
        <li key={place} className={`is-${state}`}>
          <Tick done={state === "done"} now={state === "now"} />
          <span>{showHiddenChars(text)}</span>
        </li>
      ))}
    </ul>
  );
}

function Fields({
  body,
  running,
}: {
  body: Extract<CallBody, { is: "fields" }>;
  running: boolean;
}) {
  const [json, setJson] = useState(false);
  return (
    <>
      {json ? (
        <CodeBlock text={body.json()} language="json" />
      ) : (
        <>
          <FieldTable title="Input" fields={body.input} />
          <FieldTable title="Answer" fields={body.answer} />
          {!body.input.length && !body.answer.length ? (
            <p className="call-quiet">
              {running ? "Nothing yet." : "It has no input and no answer."}
            </p>
          ) : null}
        </>
      )}
      {body.input.length || body.answer.length ? (
        <button
          type="button"
          className="quiet-button"
          aria-pressed={json}
          onClick={() => setJson(!json)}
        >
          {json ? "Show as fields" : "Show as JSON"}
        </button>
      ) : null}
    </>
  );
}

function FieldTable({ title, fields }: { title: string; fields: NamedValue[] }) {
  if (!fields.length) return null;
  return (
    <table className="call-fields">
      <caption>{title}</caption>
      <tbody>
        {fields.map(({ name, value }, place) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: names can be the same.
          <tr key={place}>
            {name ? <th scope="row">{name}</th> : null}
            <td colSpan={name ? 1 : 2}>
              <Plain text={value} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
