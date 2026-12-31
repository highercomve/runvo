import type { Ask, ChatRun } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { RunId } from "@runvo/core";
import {
  chatRunStatus,
  type chatTranscript,
  localTimes,
  showHiddenChars,
  words,
} from "@runvo/screens";
import { useEffect, useRef, useState } from "react";
import { AskCard } from "./AskCard";
import { browserDevice } from "./device";

export function ChatRunAsk({
  ask,
  client,
  onRun,
}: {
  ask: Ask;
  client: Client;
  onRun?: (id: RunId) => void;
}) {
  return ask.closed ? (
    <p className="px-3 text-sm text-[var(--muted)]">{showHiddenChars(ask.title)} · Closed</p>
  ) : (
    <AskCard client={client} device={browserDevice} ask={ask} onOpenRun={onRun} />
  );
}

function Summary({ run, needsAnswer }: { run: ChatRun; needsAnswer: boolean }) {
  const { state, progress } = chatRunStatus(run, needsAnswer);
  return (
    <>
      <span className="chat-run-name">{showHiddenChars(run.name)}</span>
      <span
        className={needsAnswer && run.state === "waiting" ? "chat-run-answer" : "chat-run-status"}
      >
        {state}
        {progress ? ` · ${progress}` : ""}
      </span>
      {needsAnswer && run.state !== "waiting" ? (
        <span className="chat-run-answer">Waiting for you</span>
      ) : null}
    </>
  );
}

export function ChatRunLine({
  run,
  asks,
  client,
  onRun,
}: {
  run: ChatRun;
  asks: Ask[];
  client: Client;
  onRun: (id: RunId) => void;
}) {
  const [open, setOpen] = useState(false);
  const needsAnswer = asks.some(({ closed }) => !closed);
  const { state, progress } = chatRunStatus(run, needsAnswer);
  return (
    <section className="chat-run" aria-label="Live run">
      <div className="chat-run-line">
        <button
          id={`chat-run-${run.id}`}
          type="button"
          className="chat-run-button"
          aria-expanded={open}
          aria-controls={`chat-steps-${run.id}`}
          onClick={() => setOpen(!open)}
        >
          <span className="chat-run-chevron" aria-hidden="true" />
          <Summary run={run} needsAnswer={needsAnswer} />
        </button>
        <button type="button" className="chat-run-link" onClick={() => onRun(run.id)}>
          Open run
        </button>
      </div>
      <span className="sr-only" role="status">
        {showHiddenChars(run.name)} · {state}
        {progress ? ` · ${progress}` : ""}
      </span>
      <ul id={`chat-steps-${run.id}`} className="chat-run-steps" hidden={!open}>
        {run.steps.map(({ name, state, couldntCheck, reason }) => (
          <li key={name} style={couldntCheck ? { color: "var(--asks-ink)" } : undefined}>
            {showHiddenChars(name)} ·{" "}
            {couldntCheck
              ? "Couldn’t check"
              : state === "pending"
                ? "Waiting"
                : words.state(state).label}
            {reason ? ` · ${showHiddenChars(localTimes(reason))}` : ""}
          </li>
        ))}
      </ul>
      {run.stop ? <p className="chat-run-status">{showHiddenChars(localTimes(run.stop))}</p> : null}
      {asks.map((ask) => (
        <ChatRunAsk
          key={ask.id}
          ask={ask}
          client={client}
          onRun={ask.kind === "sign_in" || ask.kind === "model_pick" ? onRun : undefined}
        />
      ))}
    </section>
  );
}

type Active = ReturnType<typeof chatTranscript>["active"];

export function ChatRunBar({ active, makeRoom }: { active: Active; makeRoom(): void }) {
  const [open, setOpen] = useState(false);
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !bar.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  const first = active[0];
  if (!first) return null;
  function jump({ run, ask }: Active[number]) {
    const line = document.getElementById(`chat-run-${run.id}`);
    const target = ask ? document.getElementById(`ask-${ask.id}`) : line;
    if (!target) return;
    setOpen(false);
    makeRoom();
    target.focus({ preventScroll: true });
    const log = target.closest(".chat-log");
    if (!log) return;
    const fitsWithLine =
      ask &&
      line &&
      target.getBoundingClientRect().bottom - line.getBoundingClientRect().top <= log.clientHeight;
    // Only the messages move. `scrollIntoView` would also push the page's heading out of a low window.
    const { top, bottom } = (fitsWithLine ? line : target).getBoundingClientRect();
    const view = log.getBoundingClientRect();
    if (ask || top < view.top) log.scrollTop += top - view.top;
    else if (bottom > view.bottom) log.scrollTop += bottom - view.bottom;
  }
  const multiple = active.length > 1;
  return (
    <section
      ref={bar}
      className="chat-run-bar"
      aria-label="Active runs"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        // Here it only closes the menu. It must not count towards stopping the turn.
        event.stopPropagation();
        setOpen(false);
        bar.current?.querySelector("button")?.focus();
      }}
    >
      <button
        type="button"
        className="chat-run-button"
        aria-expanded={multiple ? open : undefined}
        aria-controls={
          multiple
            ? "chat-active-runs"
            : first.ask
              ? `ask-${first.ask.id}`
              : `chat-run-${first.run.id}`
        }
        onClick={() => {
          makeRoom();
          if (multiple) setOpen(!open);
          else jump(first);
        }}
      >
        {multiple ? (
          <>
            <span className="chat-run-chevron" aria-hidden="true" />
            <span>{active.length} runs</span>
            {first.ask ? <span className="chat-run-answer">Waiting for you</span> : null}
          </>
        ) : (
          <Summary run={first.run} needsAnswer={!!first.ask} />
        )}
      </button>
      {multiple ? (
        <ul id="chat-active-runs" className="chat-active-runs" hidden={!open}>
          {active.map((item) => (
            <li key={item.run.id}>
              <button type="button" className="chat-run-button" onClick={() => jump(item)}>
                <Summary run={item.run} needsAnswer={!!item.ask} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
