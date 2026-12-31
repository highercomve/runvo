import type { Message } from "@runvo/api";
import type { Activity, Result } from "@runvo/core";
import {
  chatStatus,
  type chatTranscript,
  foldRows,
  inBackground,
  parseSafeMarkdown,
  showHiddenChars,
  type TimelineRow,
  textOfBlock,
  timelineRows,
  turnLine,
} from "@runvo/screens";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { MessageFiles } from "./ChatFiles";
import { AgentMark } from "./ChatModelMenu";
import { CopyButton } from "./CodeBlock";
import { CallRow, Elapsed, TimelineRows, TurnProvider, useOpened } from "./Timeline";

/** Parts are only added at the end, so the place is what stays the same. */
const textsOf = (message: Message) =>
  message.parts.flatMap((part, place) =>
    part.is === "text" && part.markdown ? [{ key: `text-${place}`, text: part.markdown }] : [],
  );

/** What the page can do for its turns. It stays the same object, so that a turn is drawn again only if it changed. */
export type TurnActions = {
  pending(message: string, action: "send" | "remove"): void;
  whole(message: string, activity: string): Promise<Result<Activity>>;
  /** Whether the person reads further up. */
  reading(): boolean;
  part?(part: Extract<TimelineRow, { is: "part" }>["part"]): ReactNode;
};

export const ChatTurn = memo(function ChatTurn({
  message,
  paused,
  crowded,
  ahead,
  actions,
  hidePrompt,
  keepText,
  atCall,
  drawCard,
  appLink,
}: {
  message: Message;
  paused: boolean;
  crowded: boolean;
  ahead: number;
  actions: TurnActions;
  hidePrompt?: boolean;
  keepText?: boolean;
  atCall?: ReturnType<typeof chatTranscript>["turns"][number]["atCall"];
  drawCard?: (entry: ReturnType<typeof chatTranscript>["unplaced"][number]) => ReactNode;
  appLink?: (href: string) => boolean;
}) {
  const running = message.state === "running";
  const opened = useOpened();
  const [unfolded, setUnfolded] = useState(false);
  const [was, setWas] = useState(running);
  if (was !== running) {
    setWas(running);
    // Nothing goes away under the eyes of somebody who reads or has opened something.
    if (!running) setUnfolded(opened.any || actions.reading());
  }
  const rows = useMemo(
    () => timelineRows(message.reply ?? [], false, (id) => atCall?.get(id)?.card.id),
    [message.reply, atCall],
  );
  const card =
    atCall && drawCard
      ? (id: string) => {
          const entry = [...atCall.values()].find(({ card }) => card.id === id);
          return entry ? drawCard(entry) : null;
        }
      : undefined;
  const { steps, rest, count } = foldRows(rows, message.state === "answered", keepText);
  const status =
    running && message.began !== undefined ? undefined : chatStatus(message, { paused, crowded });
  const folded = steps.length > 0 && !unfolded;
  const line = turnLine(message, 0);
  // What one sees of it is copied.
  if (hidePrompt && !running && !rows.length && !status && !message.problem) return null;
  const said = (folded ? rest : rows)
    .flatMap((row) => (row.is === "text" ? [row.markdown] : []))
    .join("\n\n");
  return (
    <article className="chat-turn">
      {hidePrompt ? null : (
        <div className={message.from === "runvo" ? "chat-answer" : "chat-owner"}>
          {message.from === "runvo" ? <p className="text-xs text-[var(--muted)]">Runvo</p> : null}
          {textsOf(message).map(({ key, text }) => (
            <p key={key} className="whitespace-pre-wrap wrap-anywhere">
              {showHiddenChars(text)}
            </p>
          ))}
          <MessageFiles files={message.files} />
          {status ? <span className="text-xs text-[var(--muted)]">{status}</span> : null}
          {message.problem ? <p className="text-xs">{showHiddenChars(message.problem)}</p> : null}
          {message.state === "not_sent" && message.from === "person" ? (
            <div className="flex flex-wrap gap-2 mt-2">
              <button
                type="button"
                className="btn text-sm min-h-11"
                onClick={() => actions.pending(message.id, "send")}
              >
                Send
              </button>
              <button
                type="button"
                className="btn text-sm min-h-11"
                onClick={() => actions.pending(message.id, "remove")}
              >
                Remove
              </button>
            </div>
          ) : null}
        </div>
      )}
      {line || rows.length || (hidePrompt && (status || message.problem)) ? (
        <TurnProvider
          value={{
            over: !running,
            isOpen: opened.isOpen,
            toggle: opened.toggle,
            whole: (activity) => actions.whole(message.id, activity),
            part: actions.part,
            ahead,
            card,
            appLink,
          }}
        >
          <div className="chat-answer">
            {message.model ? (
              <div className="chat-author">
                <AgentMark agent={message.model.agent} /> {showHiddenChars(message.model.name)}
              </div>
            ) : null}
            {hidePrompt && status ? <p className="text-xs">{status}</p> : null}
            {hidePrompt && message.problem ? (
              <p className="text-xs">{showHiddenChars(message.problem)}</p>
            ) : null}
            {line ? (
              <div className="turn-line">
                {running && message.began !== undefined ? (
                  <span className="is-running">
                    Working for <Elapsed from={message.began} ahead={ahead} />
                  </span>
                ) : steps.length ? (
                  <button
                    type="button"
                    className="quiet-button"
                    aria-expanded={!folded}
                    onClick={() => setUnfolded(folded)}
                  >
                    {line}
                    {count ? ` · ${count} ${count === 1 ? "step" : "steps"}` : ""}
                  </button>
                ) : (
                  line
                )}
              </div>
            ) : null}
            <TimelineRows rows={folded ? rest : rows} />
            {running ? null : (
              <div className="turn-end">
                {said ? <CopyButton text={said} name="Copy answer" /> : null}
                <Times sent={message.at} ended={message.ended} />
              </div>
            )}
          </div>
        </TurnProvider>
      ) : null}
    </article>
  );
});

const clock = (at: number) =>
  new Date(at).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

function Times({ sent, ended }: { sent: number; ended?: number }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="quiet-button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        Times
      </button>
      {open ? (
        <span>
          Sent {clock(sent)}
          {ended === undefined ? "" : `, ended ${clock(ended)}`}
        </span>
      ) : null}
    </>
  );
}

/** What the agent left running when it answered. */
export function Background({
  messages,
  ahead,
  stopping,
  stop,
  whole,
}: {
  messages: Message[];
  ahead: number;
  stopping: boolean;
  stop?(): void;
  whole: TurnActions["whole"];
}) {
  const items = useMemo(() => inBackground(messages), [messages]);
  const opened = useOpened();
  const [open, setOpen] = useState(false);
  const [first] = items;
  if (!first) return null;
  return (
    <section className="chat-background" aria-label="In the background">
      <div className="chat-background-line">
        <span className="is-running">
          {items.length === 1 ? "1 task goes on" : `${items.length} tasks go on`} in the background
          ·{" "}
          <Elapsed from={Math.min(...items.map(({ call }) => call.activity.begin))} ahead={ahead} />
        </span>
        <button
          type="button"
          className="quiet-button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          Details
        </button>
        {stop ? (
          <button
            type="button"
            className="quiet-button is-danger"
            disabled={stopping}
            onClick={stop}
          >
            Stop
          </button>
        ) : null}
      </div>
      {open
        ? items.map(({ message, call }) => (
            <TurnProvider
              key={call.activity.id}
              value={{
                over: false,
                isOpen: opened.isOpen,
                toggle: opened.toggle,
                whole: (activity) => whole(message, activity),
                ahead,
              }}
            >
              <CallRow call={call} />
            </TurnProvider>
          ))
        : null}
    </section>
  );
}

const LONGEST = 2000;
/** Tells screen readers each text once, when it is whole. */
export function Announcer({ messages }: { messages: Message[] }) {
  const told = useRef<Set<string>>(undefined);
  const [text, setText] = useState("");
  useEffect(() => {
    const whole = messages.flatMap(({ id, state, reply = [] }) =>
      reply.flatMap((part, place) =>
        part.is === "text" && part.markdown && (state !== "running" || !part.writing)
          ? [{ key: `${id}/${place}`, markdown: part.markdown }]
          : [],
      ),
    );
    const fresh = told.current ? whole.filter(({ key }) => !told.current?.has(key)) : [];
    told.current = new Set(whole.map(({ key }) => key));
    if (!fresh.length) return;
    const words = fresh
      .flatMap(({ markdown }) => parseSafeMarkdown(markdown, true).map(textOfBlock))
      .join("\n");
    setText(
      words.length > LONGEST
        ? `${words.slice(0, LONGEST)}… The rest is in the conversation.`
        : words,
    );
  }, [messages]);
  return (
    <p className="sr-only" role="status" data-testid="chat-news">
      {text}
    </p>
  );
}
