import type { Client } from "@runvo/client";
import { newId } from "@runvo/client/browser";
import { type ConversationId, pictureOf, usageForModel, visibleName } from "@runvo/core";
import {
  agentName,
  type ChatBoxScreen,
  chatPreferenceKey,
  openChatBox,
  secretInDraft,
  showHiddenChars,
} from "@runvo/screens";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BoxFiles, Icon, MessageFiles } from "./ChatFiles";
import { AgentMark, ChatConnections, ChatModelMenu, quotaText } from "./ChatModelMenu";
import { ProblemsList } from "./components";
import { browserDevice } from "./device";
import { SecretCard } from "./SecretCard";
import { TerminalSignIn } from "./TerminalSignInPage";
import { useScreen } from "./useScreen";

async function add(screen: ChatBoxScreen, files: File[]) {
  const looked = await Promise.all(
    files.map(async (file) => {
      const begin = await file
        .slice(0, 12)
        .arrayBuffer()
        .catch(() => undefined);
      return (
        begin && {
          name: file.name || "file",
          size: file.size,
          picture: pictureOf(new Uint8Array(begin)) !== undefined,
          bytes: file,
        }
      );
    }),
  );
  screen.add(looked.filter((file) => file !== undefined));
  const unread = files
    .filter((_, place) => !looked[place])
    .map(({ name }) => `"${visibleName(name)}"`);
  if (unread.length)
    screen.refuse(`${unread.join(", ")} can't be read. A folder can't be attached.`);
}

type State = ReturnType<ChatBoxScreen["now"]>;

function Waiting({
  waiting,
  screen,
  onEdit,
}: {
  waiting: State["waiting"];
  screen: ChatBoxScreen;
  onEdit(): void;
}) {
  if (!waiting.length) return null;
  return (
    <ul className="chat-waiting" aria-label="Waiting messages">
      {waiting.map(({ message, status }) => (
        <li key={message.id}>
          {message.parts.map((part, place) =>
            part.is === "text" && part.markdown ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: parts of a message never move.
              <p key={place} className="chat-waiting-text">
                {showHiddenChars(part.markdown)}
              </p>
            ) : null,
          )}
          <MessageFiles files={message.files} />
          <p className="text-xs text-[var(--muted)]">
            {status}
            {message.problem ? `. ${showHiddenChars(message.problem)}` : null}
          </p>
          <div className="flex flex-wrap items-center justify-end gap-x-4">
            <button
              type="button"
              className="chat-link"
              onClick={() => void screen.pending(message, "now")}
            >
              Send now
            </button>
            <button
              type="button"
              className="chat-link"
              onClick={() => void screen.pending(message, "edit").then(onEdit)}
            >
              Edit
            </button>
            <button
              type="button"
              className="chat-link"
              onClick={() => void screen.pending(message, "remove")}
            >
              Remove
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Pick({
  name,
  camera,
  picked,
}: {
  name: string;
  camera?: boolean;
  picked(files: File[]): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className={camera ? "chat-round chat-camera" : "chat-round"}
        aria-label={name}
        title={name}
        onClick={() => input.current?.click()}
      >
        <Icon name={camera ? "camera" : "attach"} />
      </button>
      <input
        ref={input}
        type="file"
        hidden
        {...(camera ? { accept: "image/*", capture: "environment" as const } : { multiple: true })}
        onChange={(event) => {
          picked([...(event.target.files ?? [])]);
          // So that the same file can be chosen again.
          event.target.value = "";
        }}
      />
    </>
  );
}

/** Files that are dropped anywhere on the conversation. */
function useDrop(
  field: { current: HTMLElement | null },
  screen: ChatBoxScreen | undefined,
  adding: { current: Promise<void> },
) {
  useEffect(() => {
    const place = field.current?.closest<HTMLElement>(".chat-conversation");
    if (!place || !screen) return;
    const over = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      place.classList.add("is-dropping");
    };

    const leave = (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node) || !place.contains(event.relatedTarget))
        place.classList.remove("is-dropping");
    };

    const drop = (event: DragEvent) => {
      place.classList.remove("is-dropping");
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      adding.current = add(screen, [...event.dataTransfer.files]);
    };
    place.addEventListener("dragover", over);
    place.addEventListener("dragleave", leave);
    place.addEventListener("drop", drop);
    return () => {
      place.removeEventListener("dragover", over);
      place.removeEventListener("dragleave", leave);
      place.removeEventListener("drop", drop);
    };
  }, [field, screen, adding]);
}

const touch = () => window.matchMedia("(pointer: coarse)").matches;

const examples = ["What failed today, and why?", "Start a pipeline", "Make a pipeline that "];

export function ChatBox({
  client,
  id,
  quota,
  onSend,
  onOpen,
}: {
  client: Client;
  id?: ConversationId;
  quota?: { agent: string; until?: number };
  onSend(): void;
  onOpen(id: ConversationId): void;
}) {
  const { screen, state } = useScreen(
    () => openChatBox(client, id, { remember: browserDevice.remember, newId, opened: onOpen }),
    [client, id],
  );
  const [secret, setSecret] = useState<{ value?: string }>();
  const [terminal, setTerminal] = useState<{ id: string; agent: string }>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (terminal && !dialog.current?.open) dialog.current?.showModal();
  }, [terminal]);
  const connect = (agent: string) =>
    void screen?.signIn(agent).then((id) => {
      if (id) setTerminal({ id, agent });
    });

  const close = () => {
    dialog.current?.close();
    setTerminal(undefined);
  };
  const field = useRef<HTMLTextAreaElement>(null);
  /** Files whose first bytes are still being read: a message must not go without them. */
  const adding = useRef<Promise<void>>(Promise.resolve());
  const attach = (files: File[]) => {
    if (screen) adding.current = add(screen, files);
    return adding.current;
  };
  useDrop(field, screen, adding);
  const text = state?.text ?? "";
  const suggestion = secretInDraft(text);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  const send = (now?: boolean) => {
    const first = state?.waiting[0]?.message;
    // With nothing in the box it is the message that waits first.
    if (now && first && state?.empty) return void screen?.pending(first, "now");
    if (!state?.canSend) return;
    onSend();
    void adding.current.then(() => screen?.send(now));
  };

  const keys = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    // A key that is held down is one press, not the second one that stops.
    if (event.key === "Escape" && !event.repeat && screen?.escape()) event.preventDefault();
    if (event.key !== "Enter" || event.shiftKey) return;
    const now = event.ctrlKey || event.metaKey;
    // A phone's keyboard has no Shift+Enter, so there Enter is a new line.
    if (!now && touch()) return;
    event.preventDefault();
    send(now);
  };
  const stops = state?.button === "stop";
  const unsent = state?.files.some(({ state }) => state === "sending");
  const agents = state?.connections.is === "ready" ? state.connections.value : [];
  const current = agents.find(({ agent }) => agent === state?.model?.agent);
  const windows = state?.model
    ? usageForModel(current?.windows ?? [], state.model.model, Date.now())
    : [];
  const limit = windows.find(({ used }) => (used ?? 0) >= 100);
  const otherAgents =
    quota &&
    agents.filter(
      ({ agent, state, defaultModel }) =>
        agent !== quota.agent && state === "ready" && defaultModel,
    );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only keeps the field in focus.
    <div
      className="chat-bottom"
      onMouseDown={(event) => {
        // A press on a button leaves the field in focus: without it a phone's keyboard closes, the
        // box moves, and the press misses.
        if (
          document.activeElement === field.current &&
          event.target instanceof Element &&
          event.target.closest("button")
        )
          event.preventDefault();
      }}
    >
      {terminal ? (
        <dialog
          ref={dialog}
          className="chat-sign-in"
          aria-label={`Connect ${agentName(terminal.agent)}`}
          onClose={close}
        >
          <button className="btn min-h-11 mb-3" type="button" onClick={close}>
            Back to Chat
          </button>
          <TerminalSignIn
            client={client}
            terminalId={terminal.id}
            agent={agentName(terminal.agent)}
            onBack={close}
          />
        </dialog>
      ) : null}
      {limit ? (
        <p className="chat-picker-message" role="status">
          {quotaText(limit.resetsAt)} This provider may decline the next message while the limit is
          in effect.
        </p>
      ) : null}
      {quota ? (
        <div className="chat-quota" role="status">
          <p>{quotaText(quota.until)}</p>
          {otherAgents
            ? otherAgents.map(({ agent, defaultModel }) =>
                defaultModel ? (
                  <button
                    type="button"
                    key={agent}
                    className="btn min-h-11"
                    aria-pressed={state?.model?.agent === agent}
                    onClick={() => {
                      const effort =
                        state?.preferences[chatPreferenceKey(defaultModel)]?.effort ??
                        defaultModel.effort;
                      void screen?.choose({ ...defaultModel, effort });
                      field.current?.focus();
                    }}
                  >
                    <AgentMark agent={agent} /> Use {agentName(agent)}
                  </button>
                ) : null,
              )
            : null}
        </div>
      ) : null}
      {state?.model?.agent === "agy" && state.files.some(({ picture }) => picture) ? (
        <p className="chat-picker-message">Antigravity gets pictures as files in its workspace.</p>
      ) : null}
      {screen && state ? (
        <Waiting waiting={state.waiting} screen={screen} onEdit={() => field.current?.focus()} />
      ) : null}
      {state?.problems.length ? <ProblemsList problems={state.problems} /> : null}
      {state?.problem ? (
        <p role="status" className="text-sm">
          {showHiddenChars(state.problem)}
        </p>
      ) : null}
      {state?.askStop || unsent ? (
        <p role="status" className="text-sm text-[var(--muted)]">
          {state?.askStop ? "Press Escape again to stop." : "You can send when all files are up."}
        </p>
      ) : null}
      {state?.longPaste ? (
        <button
          type="button"
          className="btn min-h-11 self-start"
          onClick={() => screen?.pasteAsFile()}
        >
          Attach the pasted text as a file
        </button>
      ) : null}
      {secret && screen ? (
        <SecretCard
          client={client}
          draft={{
            value: secret.value,
            conversation: screen.secretConversation,
            close: () => setSecret(undefined),
          }}
        />
      ) : null}
      {suggestion && !secret ? (
        <button
          type="button"
          className="chat-link self-start text-sm"
          onClick={() => {
            screen?.type(suggestion.text);
            setSecret({ value: suggestion.value });
          }}
        >
          Send this as a secret instead
        </button>
      ) : null}
      <form
        className="chat-box"
        onSubmit={(event) => {
          event.preventDefault();
          if (stops) void screen?.stop();
          else send();
        }}
      >
        <BoxFiles
          files={state?.files ?? []}
          again={(key) => screen?.again(key)}
          drop={(key) => screen?.drop(key)}
        />
        <textarea
          ref={field}
          className="chat-draft"
          rows={1}
          value={text}
          aria-label="Message the main agent"
          placeholder="Message the main agent"
          onChange={(event) => screen?.type(event.target.value)}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text/plain");
            const files = [...event.clipboardData.files];
            // Office programs add a picture of the text that they copy.
            if (pasted || !files.length) return void (pasted && screen?.pasted(pasted));
            event.preventDefault();
            void attach(files);
          }}
          onBlur={(event) => {
            // Where the box gets lower without the focus, the first lines show which text it is.
            event.currentTarget.scrollTop = 0;
          }}
          onKeyDown={keys}
        />
        <div className="chat-tools">
          <Pick
            name="Attach files"
            picked={(files) => void attach(files).then(() => field.current?.focus())}
          />
          <button
            type="button"
            className="chat-round"
            title="Give a secret"
            aria-label="Give a secret"
            aria-expanded={!!secret}
            onClick={() => setSecret((open) => (open ? undefined : {}))}
          >
            <Icon name="key" />
          </button>
          <Pick name="Take a picture" camera picked={(files) => void attach(files)} />
          <span className="mr-auto" />
          {screen && state ? (
            <ChatModelMenu
              screen={screen}
              menu={state.menu}
              model={state.model}
              connections={state.connections}
              preferences={state.preferences}
              connect={connect}
            />
          ) : null}
          {state?.alsoStop ? (
            <button
              type="button"
              className="chat-round chat-stop"
              aria-label="Stop"
              title="Stop"
              disabled={state.stopping}
              onClick={() => void screen?.stop()}
            >
              <Icon name="stop" />
            </button>
          ) : null}
          <button
            type="submit"
            className={stops ? "chat-round chat-stop" : "chat-round chat-send"}
            aria-label={stops ? "Stop" : "Send"}
            title={stops ? "Stop" : "Send"}
            disabled={stops ? state?.stopping : !state?.canSend}
          >
            <Icon name={stops ? "stop" : "send"} />
          </button>
        </div>
      </form>
      {!id && !state?.text ? (
        <section className="chat-examples" aria-label="Examples">
          {examples.map((example) => (
            <button
              key={example}
              className="chat-choice"
              type="button"
              onClick={() => {
                if (screen?.now().text) return;
                screen?.type(example);
                field.current?.focus();
              }}
            >
              {example.replace(/ $/, "…")}
            </button>
          ))}
        </section>
      ) : null}
      {screen && !id && agents.length ? (
        <div className="chat-connection-footer">
          <ChatConnections agents={agents} screen={screen} connect={connect} />
          <p className="chat-picker-message">
            Chat has sign-ins of its own, so it and pipeline steps never wait for each other.
          </p>
        </div>
      ) : null}
    </div>
  );
}
