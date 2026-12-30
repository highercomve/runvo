import type { Client } from "@runvo/client";
import type { ConversationId, RunId } from "@runvo/core";
import { agentName, chatDraftName, chatTitle, openChat, words } from "@runvo/screens";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AskCard } from "./AskCard";
import { ChatBox } from "./ChatBox";
import { ChatCard } from "./ChatCard";
import { Icon } from "./ChatFiles";
import { AgentMark, ChatNotes } from "./ChatModelMenu";
import { ChatTitle } from "./ChatTitle";
import { Announcer, Background, ChatTurn, type TurnActions } from "./ChatTurn";
import { PageShell, ProblemsList } from "./components";
import { browserDevice } from "./device";
import { SecretCard } from "./SecretCard";
import { useScreen } from "./useScreen";

/** What stands at the upper edge of the messages, so that it can stay there. */
function anchorOf(log: HTMLElement): { element: Element; top: number } | undefined {
  const { left, top, width } = log.getBoundingClientRect();
  for (const below of [8, 32, 64]) {
    const element = document.elementFromPoint(left + Math.min(width / 2, 200), top + below);
    if (element && log.contains(element) && !element.contains(log.firstElementChild))
      return { element, top: element.getBoundingClientRect().top };
  }
}

function threadGroup(at?: number) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (at !== undefined && at >= today.getTime()) return "Today";
  today.setDate(today.getDate() - 1);
  return at !== undefined && at >= today.getTime() ? "Yesterday" : "Earlier";
}

type Props = {
  client: Client;
  id?: ConversationId;
  onHome(): void;
  onOpen(id?: ConversationId): void;
  onRun(id: RunId): void;
};

export function ChatPage({ client, id, onHome, onOpen, onRun }: Props) {
  const { screen, state } = useScreen(() => openChat(client, id), [client, id]);
  const [threads, setThreads] = useState(() => window.matchMedia("(min-width: 640px)").matches);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [help, setHelp] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const shortcuts = useRef<HTMLDialogElement>(null);
  const { screen: searched, state: results } = useScreen(
    () => openChat(client, undefined, query.trim().slice(0, 200)),
    [client, query],
  );
  const [cardError, setCardError] = useState("");
  const [switching, setSwitching] = useState<boolean>();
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
      whole: (message, activity) =>
        screen?.whole(message, activity) ?? Promise.reject(new Error("The page is closed.")),
      reading: () => !follow.current,
    }),
    [screen],
  );
  const selected = state?.conversation;
  const conversation = selected?.is === "ready" ? selected.value : undefined;
  // What waits stands at the box.
  const messages = conversation?.messages.filter(({ state }) => state !== "waiting") ?? [];
  const messageIds = new Set(messages.map(({ id }) => id));
  const secretPlacement = new Map(
    conversation?.secretCards?.map(({ id, message, at }) => [
      id,
      message
        ? messageIds.has(message)
          ? message
          : undefined
        : messages.find(
            (item) => at !== undefined && (item.at > at || (item.at === at && item.id > id)),
          )?.id,
    ]),
  );
  const allThreads = state?.conversations;
  const list = query.trim() ? results?.conversations : allThreads;
  const last = messages.at(-1);
  const quota = last?.quota && last.model ? { ...last.quota, agent: last.model.agent } : undefined;
  const begin = () => {
    if (id) onOpen();
    else page.current?.querySelector<HTMLTextAreaElement>(".chat-draft")?.focus();
  };
  useEffect(() => {
    if (searching && threads) search.current?.focus();
  }, [searching, threads]);
  useEffect(() => {
    if (help && !shortcuts.current?.open) shortcuts.current?.showModal();
  }, [help]);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.isComposing || document.querySelector("dialog[open], .chat-menu")) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setThreads(true);
        setSearching(true);
        search.current?.focus();
      } else if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "o"
      ) {
        event.preventDefault();
        onOpen();
        page.current?.querySelector<HTMLTextAreaElement>(".chat-draft")?.focus();
      } else if (
        event.key === "?" &&
        !(
          event.target instanceof HTMLElement &&
          event.target.closest("input, textarea, [contenteditable]")
        )
      )
        setHelp(true);
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [onOpen]);

  const withoutAsking = switching ?? !!conversation?.withoutAsking;
  useEffect(() => {
    if (switching === !!conversation?.withoutAsking) setSwitching(undefined);
  }, [conversation?.withoutAsking, switching]);
  const show = (next?: ConversationId) => {
    if (window.matchMedia("(max-width: 639px)").matches) setThreads(false);
    onOpen(next);
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !conversation) return;
    const bottom = el.scrollHeight - el.clientHeight;
    const previous = lastBottom.current;
    if (follow.current && previous !== undefined && el.scrollTop < Math.min(previous, bottom) - 48)
      follow.current = false;
    if (follow.current) el.scrollTop = el.scrollHeight;
    else {
      // Not every browser keeps the place by itself when something above it folds.
      const kept = anchor.current;
      if (kept?.element.isConnected)
        el.scrollTop += kept.element.getBoundingClientRect().top - kept.top;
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
      // A notice, such as "Runvo was updated", can stand above the page.
      element.style.setProperty("--chat-height", `${viewport.height - element.offsetTop}px`);
      // A phone scrolls the page to the field when its keyboard opens; now everything fits above
      // it.
      window.scrollTo(0, 0);
      const el = scroller.current;
      if (el && follow.current) el.scrollTop = el.scrollHeight;
      // A larger window can show the end without any scrolling.
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 48) setAway("no");
    };
    viewport.addEventListener("resize", resize);
    const watch = new ResizeObserver(resize);
    watch.observe(document.body);
    resize();
    return () => {
      viewport.removeEventListener("resize", resize);
      watch.disconnect();
    };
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
          <button
            type="button"
            className="btn min-h-11 chat-show-list"
            aria-expanded={threads}
            aria-controls="chat-conversations"
            onClick={() => setThreads(!threads)}
          >
            {threads ? "Hide conversations" : "Conversations"}
          </button>
          <button
            type="button"
            className="btn min-h-11 chat-new"
            aria-label="New conversation"
            onClick={begin}
          >
            New<span> conversation</span>
          </button>
          <button
            type="button"
            className="btn min-h-11 min-w-11"
            aria-label="Keyboard shortcuts"
            onClick={() => setHelp(true)}
          >
            ?
          </button>
        </div>
        {help ? (
          <dialog
            ref={shortcuts}
            className="chat-sign-in"
            aria-label="Keyboard shortcuts"
            onClose={() => setHelp(false)}
          >
            <h2 className="text-lg font-semibold">Keyboard shortcuts</h2>
            <ul className="space-y-2 my-3">
              <li>
                <kbd>Ctrl+K</kbd> Search conversations
              </li>
              <li>
                <kbd>Ctrl+Shift+O</kbd> New conversation
              </li>
              <li>
                <kbd>Ctrl+1–9</kbd> Choose a model from the open menu
              </li>
              <li>
                <kbd>Enter</kbd> Send. <kbd>Shift+Enter</kbd> New line
              </li>
              <li>
                <kbd>Escape</kbd> Close the model menu
              </li>
            </ul>
            <button
              className="btn min-h-11"
              type="button"
              onClick={() => shortcuts.current?.close()}
            >
              Close
            </button>
          </dialog>
        ) : null}
        {state?.problems.length ? <ProblemsList problems={state.problems} /> : null}
        <div className={threads ? "chat-layout with-threads" : "chat-layout"}>
          <nav
            id="chat-conversations"
            aria-label="Conversations"
            className="chat-conversations"
            hidden={!threads}
          >
            {searching ||
            query ||
            (allThreads?.is === "ready" && allThreads.value.items.length >= 10) ? (
              <input
                ref={search}
                className="input chat-thread-search"
                aria-label="Search conversations"
                placeholder="Search conversations"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setQuery("");
                    setSearching(false);
                  }
                  if (event.key === "Enter" && list?.is === "ready" && list.value.items[0])
                    show(list.value.items[0].id);
                }}
              />
            ) : null}
            {list?.is === "failed" ? <ProblemsList problems={list.problems} /> : null}
            {list?.is === "ready" ? (
              <>
                {list.value.items.length === 0 ? (
                  <p className="text-sm text-[var(--muted)] px-2">
                    {query ? "No matching conversations." : "No conversations yet."}
                  </p>
                ) : null}
                {["Today", "Yesterday", "Earlier"].map((label) => {
                  const group = list.value.items.filter(({ at }) => threadGroup(at) === label);
                  return group.length ? (
                    <div key={label}>
                      <h2 className="chat-thread-group">{label}</h2>
                      {group.map(({ id: key, title, agent, at, openCards }) => (
                        <button
                          type="button"
                          key={key}
                          aria-current={key === id ? "page" : undefined}
                          className="chat-thread"
                          onClick={() => show(key)}
                        >
                          {agent ? (
                            <span title={agentName(agent)}>
                              <AgentMark agent={agent} />
                            </span>
                          ) : null}
                          <span>
                            {chatTitle(title)}
                            {openCards ? (
                              <strong className="chat-open-cards"> · {openCards} open</strong>
                            ) : null}
                          </span>
                          {at !== undefined ? (
                            <time
                              dateTime={new Date(at).toISOString()}
                              title={new Date(at).toLocaleString()}
                            >
                              {label === "Today"
                                ? new Date(at).toLocaleTimeString([], {
                                    hour: "numeric",
                                    minute: "2-digit",
                                  })
                                : new Date(at).toLocaleDateString([], {
                                    month: "short",
                                    day: "numeric",
                                  })}
                            </time>
                          ) : null}
                        </button>
                      ))}
                    </div>
                  ) : null;
                })}
                {list.value.next ? (
                  <button
                    type="button"
                    className="btn min-h-11"
                    onClick={() => (query.trim() ? searched : screen)?.more()}
                  >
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
                  <ChatTitle
                    title={conversation.title}
                    rename={async (title) => (await screen?.rename(title)) ?? false}
                  />
                  <button
                    type="button"
                    className="chat-round"
                    aria-label="Delete"
                    title="Delete"
                    onClick={() => screen?.askDelete(true)}
                  >
                    <Icon name="delete" />
                  </button>
                </header>
                {state?.confirmDelete ? (
                  <div
                    className="p-3 border-b border-[var(--line)] space-y-2"
                    role="alertdialog"
                    aria-label="Delete conversation"
                  >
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
                      <button
                        type="button"
                        className="btn min-h-11"
                        onClick={() => screen?.askDelete(false)}
                      >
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
                      {conversation.restored ? (
                        <p className="text-sm text-[var(--muted)]">
                          The saved agent session was unavailable. The agent uses the conversation
                          record.
                        </p>
                      ) : null}
                      {messages.map((message, place) => (
                        <Fragment key={message.id}>
                          {conversation.secretCards
                            ?.filter(
                              (card) =>
                                !card.message && secretPlacement.get(card.id) === message.id,
                            )
                            .map((card) => (
                              <SecretCard key={card.id} client={client} card={card} />
                            ))}
                          <ChatNotes before={messages[place - 1]?.model} message={message} />
                          <ChatTurn
                            message={message}
                            paused={conversation.paused}
                            crowded={conversation.crowded}
                            ahead={state?.ahead ?? 0}
                            actions={actions}
                          />
                          {conversation.secretCards
                            ?.filter((card) => card.message === message.id)
                            .map((card) => (
                              <SecretCard key={card.id} client={client} card={card} />
                            ))}
                          {conversation.cards
                            ?.filter((card) => card.message === message.id)
                            .map((card) => (
                              <ChatCard key={card.id} card={card} client={client} />
                            ))}
                        </Fragment>
                      ))}
                      {conversation.secretCards
                        ?.filter((card) => !secretPlacement.get(card.id))
                        .map((card) => (
                          <SecretCard key={card.id} client={client} card={card} />
                        ))}
                      {conversation.cards
                        ?.filter((card) => !messages.some(({ id }) => id === card.message))
                        .map((card) => (
                          <ChatCard key={card.id} card={card} client={client} />
                        ))}
                      {conversation.runs?.map((run) => (
                        <section
                          key={run.id}
                          className="card min-w-0 space-y-2 p-4"
                          aria-label="Live run"
                        >
                          <h3 className="font-semibold break-words">{run.name}</h3>
                          <p role="status">{words.state(run.state).label}</p>
                          <ul className="text-sm">
                            {run.steps.map(({ name, state }) => (
                              <li key={name}>
                                {name} · {words.state(state).label}
                              </li>
                            ))}
                          </ul>
                          <button
                            type="button"
                            className="btn min-h-11"
                            onClick={() => onRun(run.id)}
                          >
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
                          <AskCard
                            key={ask.id}
                            client={client}
                            device={browserDevice}
                            ask={ask}
                            onOpenRun={onRun}
                          />
                        ),
                      )}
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
                  {away === "no" ? null : (
                    <button type="button" className="chat-newest" onClick={toNewest}>
                      Jump to the newest
                      {away === "news" ? <span className="chat-news">New</span> : null}
                    </button>
                  )}
                </div>
                <div className="chat-switch">
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={withoutAsking}
                      disabled={switching !== undefined}
                      onChange={(event) => {
                        const on = event.target.checked;
                        setSwitching(on);
                        setCardError("");
                        void client
                          .call("chat.without_asking", { id: conversation.id, on })
                          .then((result) => {
                            if (!result.ok) {
                              setSwitching(undefined);
                              setCardError(
                                result.problems[0]?.text ?? "The setting could not be saved.",
                              );
                            }
                          });
                      }}
                    />
                    Do it without asking
                  </label>
                </div>
                <Announcer key={conversation.id} messages={conversation.messages} />
                {withoutAsking ? (
                  <p className="px-3 text-sm">
                    A web page or a log the agent reads could trick it into making a change.
                  </p>
                ) : null}
                {cardError ? (
                  <p role="alert" className="px-3 text-sm">
                    {cardError}
                  </p>
                ) : null}
                <ChatBox
                  client={client}
                  id={conversation.id}
                  onSend={toEnd}
                  quota={quota}
                  onOpen={onOpen}
                />
              </>
            ) : !id ? (
              <div className="chat-welcome">
                <h2>What are we working on?</h2>
                <ChatBox client={client} onSend={toEnd} onOpen={onOpen} />
              </div>
            ) : null}
          </section>
        </div>
      </div>
    </PageShell>
  );
}
