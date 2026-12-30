import type { Message, MessagePart, OpenConversation } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { ConversationId } from "@runvo/core";
import { chatDraftName, chatStatus, chatTitle, openChat, showHiddenChars } from "@runvo/screens";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChatActivity, SafeMarkdown } from "./ActivityPanel";
import { ChatBox } from "./ChatBox";
import { Icon, MessageFiles } from "./ChatFiles";
import { ChatNotes } from "./ChatModelMenu";
import { ChatTitle } from "./ChatTitle";
import { PageShell, ProblemsList } from "./components";
import { browserDevice } from "./device";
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
        <MessageFiles files={message.files} />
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

type Props = { client: Client; id?: ConversationId; onHome(): void; onOpen(id?: ConversationId): void; onAgents(): void; openTerminal(id: string): void };
export function ChatPage({ client, id, onHome, onOpen, onAgents, openTerminal }: Props) {
  const { screen, state } = useScreen(() => openChat(client, id), [client, id]);
  const [threads, setThreads] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const lastBottom = useRef<number | undefined>(undefined);
  const page = useRef<HTMLDivElement>(null);
  const selected = state?.conversation;
  const conversation = selected?.is === "ready" ? selected.value : undefined;
  // What waits stands at the box.
  const messages = conversation?.messages.filter(({ state }) => state !== "waiting") ?? [];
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
    };
    viewport.addEventListener("resize", resize);
    resize();
    return () => viewport.removeEventListener("resize", resize);
  }, []);
  const toEnd = () => {
    follow.current = true;
    lastBottom.current = undefined;
  };
  return (
    <PageShell onHome={onHome} wide chat>
      <div className="chat-page" ref={page}>
        <div className="chat-heading flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-bold mr-auto">Chat</h1>
          <button type="button" className="btn min-h-11 chat-show-list" aria-expanded={threads} aria-controls="chat-conversations" onClick={() => setThreads(!threads)}>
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
                    {messages.map((message, place) => (
                      <Fragment key={message.id}>
                        <ChatNotes before={messages[place - 1]?.model} message={message} />
                        <Turn message={message} conversation={conversation} pending={(action) => void screen?.pending(message.id, action)} />
                      </Fragment>
                    ))}
                    <ChatNotes before={messages.at(-1)?.model} message={{ model: conversation.model }} />
                  </div>
                </section>
                <ChatBox client={client} id={conversation.id} onSend={toEnd} openTerminal={openTerminal} />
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
