import { type DiffRow, type FileDiff, readDiff } from "@runvo/screens";
import { memo, type ReactNode, useMemo, useState } from "react";
import { useColors } from "./colors";
import { browserDevice } from "./device";

/** So many lines are there at first. */
const FIRST = 30;

export function CopyButton({
  text,
  label = "Copy",
  name,
}: {
  text: string | (() => string);
  label?: string;
  name?: string;
}) {
  const [said, setSaid] = useState<string>();
  return (
    <button
      type="button"
      className="quiet-button"
      aria-label={name && !said ? name : undefined}
      onClick={() => {
        browserDevice.copy(typeof text === "string" ? text : text()).then(
          () => setSaid("Copied"),
          () => setSaid("Couldn't copy"),
        );
        setTimeout(() => setSaid(undefined), 2000);
      }}
    >
      <span aria-live="polite">{said ?? label}</span>
    </button>
  );
}

export function ShowAll({
  all,
  open,
  toggle,
  what = "lines",
}: {
  all: number;
  open: boolean;
  toggle(): void;
  what?: string;
}) {
  return (
    <button type="button" className="quiet-button show-all" aria-expanded={open} onClick={toggle}>
      {open ? "Show less" : `Show all ${all} ${what}`}
    </button>
  );
}

function CodeFrame({
  name,
  copy,
  long,
  open,
  toggle,
  children,
}: {
  name: string;
  copy: string;
  long: number;
  open: boolean;
  toggle(): void;
  children: ReactNode;
}) {
  const [wrap, setWrap] = useState(false);
  return (
    <figure
      className={wrap ? "code-block is-wrapped" : "code-block"}
      aria-label={name ? `Code, ${name}` : "Code"}
    >
      <figcaption>
        <span className="code-name">{name || "Text"}</span>
        <button
          type="button"
          className="quiet-button"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        >
          Wrap lines
        </button>
        <CopyButton text={copy} name="Copy code" />
      </figcaption>
      {children}
      {long > FIRST ? <ShowAll all={long} open={open} toggle={toggle} /> : null}
    </figure>
  );
}

/** `from`: the number of its first line, if lines are to be numbered. */
export const CodeBlock = memo(function CodeBlock({
  text,
  language,
  name = language ?? "",
  from,
}: {
  text: string;
  language?: string;
  name?: string;
  from?: number;
}) {
  const [open, setOpen] = useState(false);
  const all = useMemo(() => text.split("\n"), [text]);
  const shown = open ? all : all.slice(0, FIRST);
  const colors = useColors(language, shown.join("\n"));
  return (
    <CodeFrame name={name} copy={text} long={all.length} open={open} toggle={() => setOpen(!open)}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: what scrolls needs the keyboard too. */}
      <pre className="code-lines" tabIndex={0}>
        <code>
          {shown.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a line has only its place.
            <span key={index} className="code-line">
              {from === undefined ? null : <LineNumber value={from + index} />}
              <span className="code-text">
                {colors?.[index]?.map(({ text, tone }, place) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a piece has only its place.
                  <span key={place} className={tone && `tone-${tone}`}>
                    {text}
                  </span>
                )) ?? line}
                {"\n"}
              </span>
            </span>
          ))}
        </code>
      </pre>
    </CodeFrame>
  );
});

const LineNumber = ({ value }: { value: number | undefined }) => (
  <span className="line-number" data-number={value ?? ""} aria-hidden="true" />
);

export function DiffBlock({ text }: { text: string }) {
  const diff = useMemo(() => readDiff(text), [text]);
  return <Diff diff={diff} copy={text} name="diff" />;
}

const SIGNS: Record<DiffRow["kind"], string> = { add: "+", remove: "−", same: " ", gap: "" };
const SAID: Partial<Record<DiffRow["kind"], string>> = { add: "added: ", remove: "removed: " };

export function Diff({ diff, name, copy }: { diff: FileDiff; name: string; copy: string }) {
  const [open, setOpen] = useState(false);
  const { rows } = diff;
  const numbers = rows.some(({ old, new: now }) => old !== undefined || now !== undefined);
  return (
    <CodeFrame name={name} copy={copy} long={rows.length} open={open} toggle={() => setOpen(!open)}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: what scrolls needs the keyboard too. */}
      <pre className="code-lines" tabIndex={0}>
        <code>
          {(open ? rows : rows.slice(0, FIRST)).map((row, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a line has only its place.
            <span key={index} className={`code-line diff-${row.kind}`}>
              {numbers ? <LineNumber value={row.old} /> : null}
              {numbers ? <LineNumber value={row.new} /> : null}
              <span className="diff-sign" data-sign={SIGNS[row.kind]} aria-hidden="true" />
              <span className="code-text">
                {SAID[row.kind] ? <span className="sr-only">{SAID[row.kind]}</span> : null}
                {row.text}
                {"\n"}
              </span>
            </span>
          ))}
        </code>
      </pre>
    </CodeFrame>
  );
}
