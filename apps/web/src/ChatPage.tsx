import type { Message, MessagePart, OpenConversation } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { ConversationId } from "@runvo/core";
import { chatStatus, chatTitle, openChat, showHiddenChars } from "@runvo/screens";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChatActivity, SafeMarkdown } from "./ActivityPanel";
import { PageShell, ProblemsList } from "./components";
import { useScreen } from "./useScreen";

/** Parts are only added at the end, so the place is what stays the same. */
const textsOf = (parts: MessagePart[] = []) => parts.flatMap((part, place) => (part.is === "text" && part.markdown ? [{ key: `text-${place}`, text: part.markdown }] : []));

function Turn({ message, conversation, pending }: { message: Message; conversation: OpenConversation; pending(action: "send" | "remove"): void }) {
  const status = chatStatus(message, conversation);
  const activity = message.reply?.flatMap((part) => (part.is === "activity" ? [part.activity] : [])) ?? [];
  return (
    <article className="grid gap-2 min-w-0">
      <div className="chat-owner">
        {textsOf(message.parts).map(({ key, text }) => (
          <p key={key} className="whitespace-pre-wrap wrap-anywhere">
            {showHiddenChars(text)}
          </p>
        ))}
        {status ? <span className="text-xs text-[var(--muted)]">{status}</span> : null}
        {message.problem ? <p className="text-xs">{showHiddenChars(message.problem)}</p> : null}
        {message.state === "not_sent" ? (
          <div className="flex flex-wrap gap-2 mt-2">
            <button type="button" className="btn text-sm min-h-11" onClick={() => pending("send")}>
              Send
            </button>
            <button type="button" className="btn text-sm min-h-11" onClick={() => pending("remove")}>
              Remove
            </button>
          </div>
        ) : null}
      </div>
      {activity.length ? <ChatActivity items={activity} /> : null}
      {textsOf(message.reply).map(({ key, text }) => (
        <div key={key} className="chat-answer">
          <SafeMarkdown text={text} scrollCode webLinksOnly />
        </div>
      ))}
    </article>
  );
}

export function ChatPage({ client, id, onHome, onOpen, onAgents }: { client: Client; id?: ConversationId; onHome(): void; onOpen(id?: ConversationId): void; onAgents(): void }) {
  const { screen, state } = useScreen(() => openChat(client, id), [client, id]);
  const [threads, setThreads] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const lastBottom = useRef<number | undefined>(undefined);
  const field = useRef<HTMLTextAreaElement>(null);
  const page = useRef<HTMLDivElement>(null);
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
    lastBottom.current = bottom;
  }, [conversation]);
  useEffect(() => {
    const viewport = window.visualViewport;
    const element = page.current?.closest<HTMLElement>(".chat-shell");
    if (!viewport || !element) return;
    const resize = () => {
      element.style.setProperty("--chat-height", `${viewport.height}px`);
      const el = scroller.current;
      if (el && follow.current) el.scrollTop = el.scrollHeight;
    };
    viewport.addEventListener("resize", resize);
    resize();
    return () => viewport.removeEventListener("resize", resize);
  }, []);
  const send = () => {
    follow.current = true;
    lastBottom.current = undefined;
    void screen?.send();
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
                <section
                  className="chat-log"
                  aria-label="Messages"
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrolling message history needs keyboard access.
                  tabIndex={0}
                  ref={scroller}
                  onScroll={(event) => {
                    const el = event.currentTarget;
                    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                  }}
                >
                  <div className="chat-transcript">
                    {conversation.restored ? <p className="text-sm text-[var(--muted)]">The saved agent session was unavailable. The agent uses the conversation record.</p> : null}
                    {conversation.messages.map((message) => (
                      <Turn key={message.id} message={message} conversation={conversation} pending={(action) => void screen?.pending(message.id, action)} />
                    ))}
                  </div>
                </section>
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
