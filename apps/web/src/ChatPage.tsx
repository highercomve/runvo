import type { Client } from "@runvo/client";
import type { ConversationId } from "@runvo/core";
import { chatDraftName, chatTitle, openChat, words } from "@runvo/screens";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AskCard } from "./AskCard";
import { ChatBox } from "./ChatBox";
import { ChatCard } from "./ChatCard";
import { Icon } from "./ChatFiles";
import { ChatNotes } from "./ChatModelMenu";
import { ChatTitle } from "./ChatTitle";
import { Announcer, Background, ChatTurn, type TurnActions } from "./ChatTurn";
import { PageShell, ProblemsList } from "./components";
import { browserDevice } from "./device";
import { useScreen } from "./useScreen";

/** What stands at the upper edge of the messages, so that it can stay there. */
function anchorOf(log: HTMLElement): { element: Element; top: number } | undefined {
  const { left, top, width } = log.getBoundingClientRect();
  for (const below of [8, 32, 64]) {
    const element = document.elementFromPoint(left + Math.min(width / 2, 200), top + below);
    if (element && log.contains(element) && !element.contains(log.firstElementChild)) return { element, top: element.getBoundingClientRect().top };
  }
}

type Props = { client: Client; id?: ConversationId; onHome(): void; onOpen(id?: ConversationId): void; onAgents(): void; onRun(id: import("@runvo/core").RunId): void; openTerminal(id: string): void };
export function ChatPage({ client, id, onHome, onOpen, onAgents, onRun, openTerminal }: Props) {
  const { screen, state } = useScreen(() => openChat(client, id), [client, id]);
  const [cardError, setCardError] = useState("");
  const [switching, setSwitching] = useState<boolean>();
  const [threads, setThreads] = useState(false);
  const [example, setExample] = useState<{ id: ConversationId; text: string }>();
  const scroller = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const lastBottom = useRef<number | undefined>(undefined);
  const lastMessages = useRef<unknown>(undefined);
  const page = useRef<HTMLDivElement>(null);
  const anchor = useRef<ReturnType<typeof anchorOf>>(undefined);
  /** Whether the person is further up, and whether something came since. */
  const [away, setAway] = useState<"no" | "yes" | "news">("no");
  const actions = useMemo(
    (): TurnActions => ({
      pending: (message, action) => void screen?.pending(message, action),
      whole: (message, activity) => screen?.whole(message, activity) ?? Promise.reject(new Error("The page is closed.")),
      reading: () => !follow.current,
    }),
    [screen],
  );
  const selected = state?.conversation;
  const conversation = selected?.is === "ready" ? selected.value : undefined;
  // What waits stands at the box.
  const messages = conversation?.messages.filter(({ state }) => state !== "waiting") ?? [];
  const list = state?.conversations;
  const withoutAsking = switching ?? !!conversation?.withoutAsking;
  useEffect(() => {
    if (switching === !!conversation?.withoutAsking) setSwitching(undefined);
  }, [conversation?.withoutAsking, switching]);
  const show = (next?: ConversationId) => {
    setThreads(false);
    onOpen(next);
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !conversation) return;
    const bottom = el.scrollHeight - el.clientHeight;
    const previous = lastBottom.current;
    if (follow.current && previous !== undefined && el.scrollTop < Math.min(previous, bottom) - 48) follow.current = false;
    if (follow.current) el.scrollTop = el.scrollHeight;
    else {
      // Not every browser keeps the place by itself when something above it folds.
      const kept = anchor.current;
      if (kept?.element.isConnected) el.scrollTop += kept.element.getBoundingClientRect().top - kept.top;
      anchor.current = anchorOf(el);
      // The messages stay the same object while nothing in them changed.
      if (previous !== undefined && lastMessages.current !== conversation.messages) setAway("news");
    }
    lastBottom.current = bottom;
    lastMessages.current = conversation.messages;
  }, [conversation]);
  const shown = conversation !== undefined;
  useEffect(() => {
    const el = scroller.current;
    if (!shown || !el) return;
    // The box below grows with its text, its files and the messages that wait.
    const watch = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [shown]);
  useEffect(() => {
    const viewport = window.visualViewport;
    const element = page.current?.closest<HTMLElement>(".chat-shell");
    if (!viewport || !element) return;
    const resize = () => {
      element.style.setProperty("--chat-height", `${viewport.height}px`);
      // A phone scrolls the page to the field when its keyboard opens; now everything fits above it.
      window.scrollTo(0, 0);
      const el = scroller.current;
      if (el && follow.current) el.scrollTop = el.scrollHeight;
      // A larger window can show the end without any scrolling.
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 48) setAway("no");
    };
    viewport.addEventListener("resize", resize);
    resize();
    return () => viewport.removeEventListener("resize", resize);
  }, []);
  const toEnd = () => {
    follow.current = true;
    lastBottom.current = undefined;
    setAway("no");
  };
  /** Where the person is now. */
  const look = () => {
    const el = scroller.current;
    if (!el) return;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    anchor.current = follow.current ? undefined : anchorOf(el);
    setAway((before) => (follow.current ? "no" : before === "no" ? "yes" : before));
  };
  const toNewest = () => {
    const el = scroller.current;
    if (!el) return;
    follow.current = true;
    setAway("no");
    el.scrollTop = el.scrollHeight;
    el.focus({ preventScroll: true });
  };
  return (
    <PageShell onHome={onHome} wide chat>
      <div className="chat-page" ref={page}>
        <div className="chat-heading flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-bold mr-auto">Chat</h1>
          <button type="button" className="btn min-h-11 chat-show-list" aria-expanded={threads} aria-controls="chat-conversations" onClick={() => setThreads(!threads)}>
            {threads ? "Hide conversations" : "Conversations"}
          </button>
          <button
            type="button"
            className="btn min-h-11"
            disabled={!screen || state?.busy}
            onClick={() =>
              void screen?.create().then((created) => {
                if (created) show(created);
              })
            }
          >
            New conversation
          </button>
        </div>
        {state?.setup && !id ? (
          <p className="text-sm text-[var(--muted)]">
            {state.setup}{" "}
            <button type="button" className="underline min-h-11 cursor-pointer" onClick={onAgents}>
              Open Agents
            </button>
          </p>
        ) : null}
        {state?.problems.length ? <ProblemsList problems={state.problems} /> : null}
        <div className="chat-layout card">
          <nav id="chat-conversations" aria-label="Conversations" className={threads ? "chat-conversations is-open" : "chat-conversations"}>
            {list?.is === "failed" ? <ProblemsList problems={list.problems} /> : null}
            {list?.is === "ready" ? (
              <>
                {list.value.items.length === 0 ? <p className="text-sm text-[var(--muted)] px-2">No conversations yet.</p> : null}
                {list.value.items.map(({ id: key, title, openCards }) => (
                  <button type="button" key={key} aria-current={key === id ? "page" : undefined} className="chat-thread min-h-11" onClick={() => show(key)}>
                    {chatTitle(title)}
                    {openCards ? ` · ${openCards} open` : ""}
                  </button>
                ))}
                {list.value.next ? (
                  <button type="button" className="btn min-h-11" onClick={() => screen?.more()}>
                    More conversations
                  </button>
                ) : null}
              </>
            ) : null}
          </nav>
          <section className="chat-conversation" aria-label="Open conversation">
            {selected?.is === "failed" ? <ProblemsList problems={selected.problems} /> : null}
            {conversation ? (
              <>
                <header className="flex items-center gap-1 px-2 py-1 border-b border-[var(--line)]">
                  <ChatTitle title={conversation.title} rename={async (title) => (await screen?.rename(title)) ?? false} />
                  <button type="button" className="chat-round" aria-label="Delete" title="Delete" onClick={() => screen?.askDelete(true)}>
                    <Icon name="delete" />
                  </button>
                </header>
                {state?.confirmDelete ? (
                  <div className="p-3 border-b border-[var(--line)] space-y-2" role="alertdialog" aria-label="Delete conversation">
                    <p>Delete this conversation and its private files?</p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="btn btn-danger min-h-11"
                        onClick={() =>
                          void screen?.remove().then((deleted) => {
                            if (!deleted) return;
                            browserDevice.remember.set(chatDraftName(conversation.id), "");
                            show();
                          })
                        }
                      >
                        Delete conversation
                      </button>
                      <button type="button" className="btn min-h-11" onClick={() => screen?.askDelete(false)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}
                <div className="chat-log-frame">
                  {/* biome-ignore lint/a11y/useKeyWithClickEvents: it only looks where the page is, and a button pressed by a key tells of a click too. */}
                  <section
                    className="chat-log"
                    aria-label="Messages"
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrolling message history needs keyboard access.
                    tabIndex={0}
                    ref={scroller}
                    onScroll={look}
                    // What one opens stays where it is, also when more comes.
                    onClick={() => requestAnimationFrame(look)}
                  >
                    <div className="chat-transcript">
                      {conversation.restored ? <p className="text-sm text-[var(--muted)]">The saved agent session was unavailable. The agent uses the conversation record.</p> : null}
                      {messages.map((message, place) => (
                        <Fragment key={message.id}>
                          <ChatNotes before={messages[place - 1]?.model} message={message} />
                          <ChatTurn message={message} paused={conversation.paused} crowded={conversation.crowded} ahead={state?.ahead ?? 0} actions={actions} />
                          {conversation.cards
                            ?.filter((card) => card.message === message.id)
                            .map((card) => (
                              <ChatCard key={card.id} card={card} client={client} />
                            ))}
                        </Fragment>
                      ))}
                      {conversation.messages.length === 0 ? (
                        <ul className="space-y-2 text-sm">
                          {["What failed today, and why?", "Start a pipeline", "Make a pipeline that…"].map((text) => (
                            <li key={text}>
                              <button
                                type="button"
                                className="btn min-h-11"
                                onClick={() => {
                                  if (text.endsWith("…")) {
                                    setExample({ id: conversation.id, text: text.replace(/…$/, " ") });
                                    return;
                                  }
                                  setCardError("");
                                  void client.call("chat.send", { to: conversation.id, text }).then(
                                    (result) => {
                                      if (!result.ok) setCardError(result.problems[0]?.text ?? "The message could not be sent.");
                                    },
                                    () => setCardError("The message could not be sent."),
                                  );
                                }}
                              >
                                {text}
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {conversation.cards
                        ?.filter((card) => !messages.some(({ id }) => id === card.message))
                        .map((card) => (
                          <ChatCard key={card.id} card={card} client={client} />
                        ))}
                      {conversation.runs?.map((run) => (
                        <section key={run.id} className="card min-w-0 space-y-2 p-4" aria-label="Live run">
                          <h3 className="font-semibold break-words">{run.name}</h3>
                          <p role="status">{words.state(run.state).label}</p>
                          <ul className="text-sm">
                            {run.steps.map(({ name, state }) => (
                              <li key={name}>
                                {name} · {words.state(state).label}
                              </li>
                            ))}
                          </ul>
                          <button type="button" className="btn min-h-11" onClick={() => onRun(run.id)}>
                            Open run
                          </button>
                        </section>
                      ))}
                      {conversation.asks?.map((ask) =>
                        ask.closed ? (
                          <p key={ask.id} className="text-sm">
                            {ask.title} · Closed
                          </p>
                        ) : (
                          <AskCard key={ask.id} client={client} device={browserDevice} ask={ask} onOpenRun={onRun} />
                        ),
                      )}
                      <ChatNotes before={messages.at(-1)?.model} message={{ model: conversation.model }} />
                      {conversation.awake ? (
                        <Background
                          messages={conversation.messages}
                          ahead={state?.ahead ?? 0}
                          stopping={state?.busy ?? false}
                          // It ends the turn that runs too, and that one has its own Stop.
                          stop={conversation.working ? undefined : () => void screen?.stop()}
                          whole={actions.whole}
                        />
                      ) : null}
                    </div>
                  </section>
                </div>
                <Announcer key={conversation.id} messages={conversation.messages} />
                <div className="flex flex-wrap items-center justify-between px-3">
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={withoutAsking}
                      disabled={switching !== undefined}
                      onChange={(event) => {
                        const on = event.target.checked;
                        setSwitching(on);
                        setCardError("");
                        void client.call("chat.without_asking", { id: conversation.id, on }).then((result) => {
                          if (!result.ok) {
                            setSwitching(undefined);
                            setCardError(result.problems[0]?.text ?? "The setting could not be saved.");
                          }
                        });
                      }}
                    />
                    Do it without asking
                  </label>
                  {away === "no" ? null : (
                    <button type="button" className="btn min-h-11 text-xs" onClick={toNewest}>
                      Jump to the newest
                      {away === "news" ? <span className="chat-news">New</span> : null}
                    </button>
                  )}
                </div>
                {withoutAsking ? <p className="px-3 text-sm">A web page or a log the agent reads could trick it into making a change.</p> : null}
                {cardError ? (
                  <p role="alert" className="px-3 text-sm">
                    {cardError}
                  </p>
                ) : null}
                <ChatBox client={client} id={conversation.id} example={example?.id === conversation.id ? example : undefined} onSend={toEnd} openTerminal={openTerminal} />
              </>
            ) : !selected ? (
              <p className="p-4 text-sm text-[var(--muted)]">Open a conversation or start a new one.</p>
            ) : null}
          </section>
        </div>
      </div>
    </PageShell>
  );
}
