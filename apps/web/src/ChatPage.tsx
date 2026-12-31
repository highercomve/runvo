import type { Client } from "@runvo/client";
import type { ConversationId, RunId } from "@runvo/core";
import { agentName, chatDraftName, chatTitle, chatTranscript, openChat } from "@runvo/screens";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChatBox } from "./ChatBox";
import { ChatCard } from "./ChatCard";
import { Icon } from "./ChatFiles";
import { AgentMark, ChatNotes } from "./ChatModelMenu";
import { ChatRunAsk, ChatRunBar, ChatRunLine } from "./ChatRuns";
import { ChatTitle } from "./ChatTitle";
import { Announcer, Background, ChatTurn, type TurnActions } from "./ChatTurn";
import { PageShell, ProblemsList } from "./components";
import { browserDevice } from "./device";
import { SecretCard } from "./SecretCard";
import { useScreen } from "./useScreen";

const NEAR_NEWEST = 48;

/** What stands at the upper edge of the messages, so that it can stay there. */
function anchorsOf(log: HTMLElement): { element: Element; top: number }[] {
  const { left, top, width } = log.getBoundingClientRect();
  const transcript = log.firstElementChild;
  if (!transcript) return [];
  const position = (element: Element) => ({
    element,
    top: element.getBoundingClientRect().top - top,
  });
  for (const below of [8, 32, 64]) {
    const element = document.elementFromPoint(left + Math.min(width / 2, 200), top + below);
    if (!element || element === transcript || !transcript.contains(element)) continue;
    let entry = element;
    while (entry.parentElement && entry.parentElement !== transcript) entry = entry.parentElement;
    return [
      position(element),
      ...(entry.nextElementSibling ? [position(entry.nextElementSibling)] : []),
      position(entry),
    ];
  }
  const element = [...transcript.children].find(
    (child) => child.getBoundingClientRect().bottom > top,
  );
  return element ? [position(element)] : [];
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
  appLink(href: string): boolean;
};
export function ChatPage({ client, id, onHome, onOpen, onRun, appLink }: Props) {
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
  /** Where the messages began on the screen. The rows above them can come back when the last run ends. */
  const lastTop = useRef(0);
  const lastMessages = useRef<unknown>(undefined);
  const page = useRef<HTMLDivElement>(null);
  const anchors = useRef<ReturnType<typeof anchorsOf>>([]);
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
  const transcript = useMemo(
    () => chatTranscript(conversation ?? { messages: [] }),
    [conversation],
  );
  const draw = useCallback(
    (entry: (typeof transcript.unplaced)[number]) => {
      switch (entry.is) {
        case "card":
          return entry.replaced ? null : (
            <ChatCard key={entry.card.id} card={entry.card} client={client} />
          );
        case "secret":
          return <SecretCard key={entry.card.id} card={entry.card} client={client} />;
        case "run":
          return (
            <ChatRunLine
              key={entry.run.id}
              run={entry.run}
              asks={entry.asks}
              client={client}
              onRun={onRun}
            />
          );
        case "ask":
          return <ChatRunAsk key={entry.ask.id} ask={entry.ask} client={client} onRun={onRun} />;
      }
    },
    [client, onRun],
  );
  const allThreads = state?.conversations;
  const list = query.trim() ? results?.conversations : allThreads;
  const last = transcript.turns.at(-1)?.message;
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
    if (
      follow.current &&
      previous !== undefined &&
      el.scrollTop < Math.min(previous, bottom) - NEAR_NEWEST
    )
      follow.current = false;
    if (follow.current) {
      el.style.removeProperty("--chat-reading-space");
      el.scrollTop = el.scrollHeight;
    } else {
      // Not every browser keeps the place by itself when something above it folds.
      const kept = anchors.current.find(({ element }) => element.isConnected);
      if (kept) {
        const top =
          el.scrollTop + kept.element.getBoundingClientRect().top - lastTop.current - kept.top;
        const space = Number.parseFloat(el.style.getPropertyValue("--chat-reading-space")) || 0;
        // When the bar shrinks, the larger viewport can put the reading position past the new scroll limit.
        const needed = Math.ceil(top - bottom + space) + NEAR_NEWEST;
        if (needed > 0) el.style.setProperty("--chat-reading-space", `${needed}px`);
        else if (space) el.style.removeProperty("--chat-reading-space");
        el.scrollTop = top;
      }
      anchors.current = anchorsOf(el);
      // The messages stay the same object while nothing in them changed.
      if (previous !== undefined && lastMessages.current !== conversation.messages) setAway("news");
    }
    lastBottom.current = el.scrollHeight - el.clientHeight;
    lastTop.current = el.getBoundingClientRect().top;
    lastMessages.current = conversation.messages;
  }, [conversation]);
  const shown = conversation !== undefined;
  useEffect(() => {
    const el = scroller.current;
    if (!shown || !el) return;
    // The box below grows with its text, its files and the messages that wait.
    const watch = new ResizeObserver(() => {
      lastTop.current = el.getBoundingClientRect().top;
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
      // A phone scrolls the page to the field when its keyboard opens; now everything fits above it.
      window.scrollTo(0, 0);
      const el = scroller.current;
      if (el && follow.current) el.scrollTop = el.scrollHeight;
      // A larger window can show the end without any scrolling.
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_NEWEST) setAway("no");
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
  /** In a very low view the rows above the messages step aside, see styles.css. */
  const makeRoom = useCallback(
    (on = true) => void page.current?.closest(".chat-shell")?.toggleAttribute("data-chat-room", on),
    [],
  );
  useEffect(() => {
    let later: ReturnType<typeof setTimeout> | undefined;
    const inside = (target: EventTarget | null) =>
      target instanceof Element && !!target.closest(".chat-conversation");

    const focus = ({ target }: FocusEvent) => {
      clearTimeout(later);
      if (!inside(target)) makeRoom(false);
      // A field, or somebody who uses the keyboard. A button that was pressed changes nothing.
      else if (target instanceof Element && target.matches(":focus-visible")) makeRoom();
    };

    // After the press: Safari's buttons don't take the focus, and nothing may move before the click.
    const blur = () => {
      clearTimeout(later);
      later = setTimeout(() => !inside(document.activeElement) && makeRoom(false), 400);
    };
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", blur);
    return () => {
      clearTimeout(later);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", blur);
    };
  }, [makeRoom]);
  const toEnd = () => {
    follow.current = true;
    lastBottom.current = undefined;
    setAway("no");
  };

  /** Where the person is now. */
  const look = () => {
    const el = scroller.current;
    if (!el) return;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_NEWEST;
    if (follow.current && el.style.getPropertyValue("--chat-reading-space")) {
      el.style.removeProperty("--chat-reading-space");
      el.scrollTop = el.scrollHeight;
    }
    anchors.current = follow.current ? [] : anchorsOf(el);
    lastTop.current = el.getBoundingClientRect().top;
    setAway((before) => (follow.current ? "no" : before === "no" ? "yes" : before));
  };

  const toNewest = () => {
    const el = scroller.current;
    if (!el) return;
    follow.current = true;
    setAway("no");
    if (!page.current?.querySelector(".chat-draft:focus")) el.focus({ preventScroll: true });
    el.style.removeProperty("--chat-reading-space");
    el.scrollTop = el.scrollHeight;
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
          <section
            className="chat-conversation"
            aria-label="Open conversation"
            onMouseDown={(event) => {
              // Keep the keyboard and layout in place until the button activates.
              if (
                event.target instanceof Element &&
                event.target.closest(".chat-newest") &&
                event.currentTarget.querySelector(".chat-draft:focus")
              )
                event.preventDefault();
            }}
          >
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
                      {transcript.unplaced.map(draw)}
                      {transcript.turns.map(
                        ({ message, before, entries, atCall, hidePrompt, keepText }, place) => (
                          <Fragment key={message.id}>
                            {before.map(draw)}
                            <ChatNotes
                              before={transcript.turns[place - 1]?.message.model}
                              message={message}
                            />
                            <ChatTurn
                              message={message}
                              paused={conversation.paused}
                              crowded={conversation.crowded}
                              ahead={state?.ahead ?? 0}
                              actions={actions}
                              hidePrompt={hidePrompt}
                              keepText={keepText}
                              appLink={appLink}
                              atCall={atCall.size ? atCall : undefined}
                              drawCard={draw}
                            />
                            {entries.map(draw)}
                          </Fragment>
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
                <ChatRunBar active={transcript.active} makeRoom={makeRoom} />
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
