import {
  type InlinePart,
  type MarkdownBlock,
  type MarkdownPiece,
  type MarkdownTable,
  type MarkdownText,
  readMarkdown,
  tableAsMarkdown,
  tableAsRows,
} from "@runvo/screens";
import { Link } from "@tanstack/react-router";
import { memo, type ReactNode, useMemo, useRef, useState } from "react";
import { CodeBlock, CopyButton, DiffBlock, ShowAll } from "./CodeBlock";

/** Text of an agent or a stranger. `writing`: more of it will come. */
export function SafeMarkdown({
  text,
  webLinksOnly = false,
  writing = false,
  appLink,
}: {
  text: string;
  webLinksOnly?: boolean;
  writing?: boolean;
  appLink?: (path: string) => boolean;
}) {
  const before = useRef<MarkdownText>(undefined);
  const read = useMemo(() => {
    before.current = readMarkdown(text, { webLinksOnly, writing, appLink }, before.current);
    return before.current;
  }, [text, webLinksOnly, writing, appLink]);
  const notes = read.pieces.filter(({ block }) => block.kind === "note");
  return (
    <div className="md">
      {read.pieces.map((piece, place) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: blocks are only added at the end, so the place is what stays the same.
        <Piece key={place} piece={piece} />
      ))}
      {notes.length ? (
        <section className="md-notes" aria-label="Notes to the text">
          {notes.map(({ block }, place) =>
            block.kind === "note" ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: as above.
              <div key={place} className="md-note">
                <sup>{block.label}</sup>
                <div>
                  <Blocks blocks={block.blocks} />
                </div>
              </div>
            ) : null,
          )}
        </section>
      ) : null}
    </div>
  );
}
/** Only a piece that changed is drawn again. */
const Piece = memo(({ piece }: { piece: MarkdownPiece }) =>
  piece.block.kind === "note" ? null : <Block block={piece.block} />,
);

function Blocks({ blocks }: { blocks: MarkdownBlock[] }) {
  // biome-ignore lint/suspicious/noArrayIndexKey: a block has only its place.
  return blocks.map((block, place) => <Block key={place} block={block} />);
}

function Block({ block }: { block: MarkdownBlock }): ReactNode {
  switch (block.kind) {
    case "heading": {
      // The page has its own first two levels.
      const Tag = (["h3", "h4", "h5", "h6"] as const)[block.level - 1] ?? "h6";
      return (
        <Tag className={`md-h${block.level}`}>
          <Inline parts={block.parts} />
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p>
          <Inline parts={block.parts} />
        </p>
      );
    case "code":
      return block.lang === "diff" || block.lang === "patch" ? (
        <DiffBlock text={block.text} />
      ) : (
        <CodeBlock text={block.text} language={block.lang} />
      );
    case "quote":
      return (
        <blockquote>
          <Blocks blocks={block.blocks} />
        </blockquote>
      );
    case "list": {
      const items = block.items.map((item, place) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: an item has only its place.
        <li key={place} className={item.checked === undefined ? undefined : "md-task"}>
          {item.checked === undefined ? null : <Tick done={item.checked} />}
          <Blocks blocks={item.blocks} />
        </li>
      ));
      return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case "table":
      return <MarkdownTableView table={block} />;
    case "rule":
      return <hr />;
    case "note":
      return <Blocks blocks={block.blocks} />;
  }
}

/** A mark, not something to press. */
export function Tick({ done, now }: { done: boolean; now?: boolean }) {
  return (
    <span
      className={done ? "tick is-done" : now ? "tick is-now" : "tick"}
      role="img"
      aria-label={done ? "Done:" : now ? "In progress:" : "Open:"}
    />
  );
}

function Inline({ parts }: { parts: InlinePart[] }) {
  // biome-ignore lint/suspicious/noArrayIndexKey: a part has only its place.
  return parts.map((part, place) => <InlineOf key={place} part={part} />);
}

function InlineOf({ part }: { part: InlinePart }): ReactNode {
  switch (part.kind) {
    case "text":
      return part.text;
    case "code":
      return <code>{part.text}</code>;
    case "strong":
      return (
        <strong>
          <Inline parts={part.parts} />
        </strong>
      );
    case "em":
      return (
        <em>
          <Inline parts={part.parts} />
        </em>
      );
    case "strike":
      return (
        <del>
          <Inline parts={part.parts} />
        </del>
      );
    case "note":
      return (
        <sup>
          <span className="sr-only">note </span>
          {part.label}
        </sup>
      );
    case "unfinished_link":
      return (
        <span className="md-link">
          <Inline parts={part.parts} />
        </span>
      );
    case "link":
      if (part.app)
        return (
          <Link to={part.href} className="md-link">
            {part.parts ? <Inline parts={part.parts} /> : part.label}
          </Link>
        );
      return (
        <>
          <a href={part.href} target="_blank" rel="noopener noreferrer" className="md-link">
            {part.parts ? <Inline parts={part.parts} /> : part.label}
          </a>
          {part.label === part.href || `http://${part.label}` === part.href ? null : (
            <span className="md-address"> ({part.href})</span>
          )}
        </>
      );
  }
}

const FIRST_ROWS = 100;
function MarkdownTableView({ table }: { table: MarkdownTable }) {
  const [open, setOpen] = useState(false);
  const { head, rows, align } = table;
  const side = (place: number) => (align[place] ? { textAlign: align[place] } : undefined);
  return (
    <div className="md-table">
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: what scrolls needs the keyboard too. */}
      <section className="md-table-scroll" aria-label="Table" tabIndex={0}>
        <table>
          <thead>
            <tr>
              {head.map((cell, place) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a cell has only its place.
                <th key={place} scope="col" style={side(place)}>
                  <div>
                    <Inline parts={cell.parts} />
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(open ? rows : rows.slice(0, FIRST_ROWS)).map((row, number) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a row has only its place.
              <tr key={number}>
                {head.map((_, place) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a cell has only its place.
                  <td key={place} style={side(place)}>
                    <div>
                      <Inline parts={row[place]?.parts ?? []} />
                    </div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <div className="md-table-buttons">
        {rows.length > FIRST_ROWS ? (
          <ShowAll all={rows.length} open={open} toggle={() => setOpen(!open)} what="rows" />
        ) : null}
        <CopyButton text={() => tableAsMarkdown(table)} label="Copy as Markdown" />
        <CopyButton text={() => tableAsRows(table)} label="Copy for a spreadsheet" />
      </div>
    </div>
  );
}
