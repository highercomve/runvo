import type { Client } from "@runvo/client";
import type { ConversationId } from "@runvo/core";
import { chatTitle, openChat } from "@runvo/screens";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Announcer, Background, ChatTurn, type TurnActions } from "./ChatTurn";
import { PageShell, ProblemsList } from "./components";
import { useScreen } from "./useScreen";

/** What stands at the upper edge of the messages, so that it can stay there. */
function anchorOf(log: HTMLElement): { element: Element; top: number } | undefined {
  const { left, top, width } = log.getBoundingClientRect();
  for (const below of [8, 32, 64]) {
    const element = document.elementFromPoint(left + Math.min(width / 2, 200), top + below);
    if (element && log.contains(element) && !element.contains(log.firstElementChild)) return { element, top: element.getBoundingClientRect().top };
  }
}

export function ChatPage({ client, id, onHome, onOpen, onAgents }: { client: Client; id?: ConversationId; onHome(): void; onOpen(id?: ConversationId): void; onAgents(): void }) {
  const { screen, state } = useScreen(() => openChat(client, id), [client, id]);
  const [threads, setThreads] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const lastBottom = useRef<number | undefined>(undefined);
  const lastMessages = useRef<unknown>(undefined);
  const field = useRef<HTMLTextAreaElement>(null);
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
  const list = state?.conversations;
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
  useEffect(() => {
    const viewport = window.visualViewport;
    const element = page.current?.closest<HTMLElement>(".chat-shell");
    if (!viewport || !element) return;
    const resize = () => {
      element.style.setProperty("--chat-height", `${viewport.height}px`);
      const el = scroller.current;
      if (el && follow.current) el.scrollTop = el.scrollHeight;
      // A larger window can show the end without any scrolling.
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 48) setAway("no");
    };
    viewport.addEventListener("resize", resize);
    resize();
    return () => viewport.removeEventListener("resize", resize);
  }, []);
  const send = () => {
    follow.current = true;
    lastBottom.current = undefined;
    setAway("no");
    void screen?.send();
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
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-bold mr-auto">Chat</h1>
          <button type="button" className="btn min-h-11 sm:hidden" aria-expanded={threads} aria-controls="chat-conversations" onClick={() => setThreads(!threads)}>
            Conversations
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
        {state?.setup ? (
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
                {list.value.items.map(({ id: key, title }) => (
                  <button type="button" key={key} aria-current={key === id ? "page" : undefined} className="chat-thread min-h-11" onClick={() => show(key)}>
                    {chatTitle(title)}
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
                <header className="flex items-center flex-wrap gap-2 p-2 border-b border-[var(--line)]">
                  <h2 className="font-semibold min-w-0 mr-auto wrap-anywhere">{chatTitle(conversation.title)}</h2>
                  {conversation.working ? (
                    <button type="button" className="btn btn-danger min-h-11" disabled={state?.stopping} onClick={() => void screen?.stop()}>
                      Stop
                    </button>
                  ) : null}
                  <button type="button" className="btn min-h-11" onClick={() => screen?.askDelete(true)}>
                    Delete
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
                            if (deleted) show();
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
                      {conversation.messages.map((message) => (
                        <ChatTurn key={message.id} message={message} paused={conversation.paused} crowded={conversation.crowded} ahead={state?.ahead ?? 0} actions={actions} />
                      ))}
                      {conversation.awake ? (
                        <Background messages={conversation.messages} ahead={state?.ahead ?? 0} stopping={state?.stopping ?? false} stop={() => void screen?.stop()} whole={actions.whole} />
                      ) : null}
                    </div>
                  </section>
                  {away === "no" ? null : (
                    <button type="button" className="chat-newest" onClick={toNewest}>
                      Jump to the newest
                      {away === "news" ? <span className="chat-news">New</span> : null}
                    </button>
                  )}
                </div>
                <Announcer key={conversation.id} messages={conversation.messages} />
                <form
                  className="chat-compose"
                  onSubmit={(event) => {
                    event.preventDefault();
                    send();
                  }}
                >
                  <textarea
                    ref={field}
                    className="textarea chat-draft"
                    rows={2}
                    maxLength={64_000}
                    value={state?.draft ?? ""}
                    aria-label="Message the main agent"
                    placeholder="Message the main agent"
                    disabled={!state?.available}
                    onChange={(event) => screen?.type(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !window.matchMedia("(pointer: coarse)").matches) {
                        event.preventDefault();
                        send();
                      }
                    }}
                  />
                  <button type="submit" className="btn btn-primary min-h-11" disabled={!state?.available || !state.draft.trim() || state.busy}>
                    Send
                  </button>
                </form>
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
