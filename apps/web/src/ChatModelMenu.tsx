import type { ChatModel, Message } from "@runvo/api";
import { usageForModel } from "@runvo/core";
import {
  agentName,
  type ChatBoxScreen,
  chatNotes,
  chatPreferenceKey,
  type MenuAgent,
  modelText,
  showHiddenChars,
} from "@runvo/screens";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { ProblemsList } from "./components";

type State = ReturnType<ChatBoxScreen["now"]>;
type Menu = NonNullable<State["menu"]>;
type Connect = (agent: string) => void;

export function AgentMark({ agent }: { agent: string }) {
  return <span aria-hidden="true" className="chat-agent-mark" data-agent={agent} />;
}

export const ChatNotes = ({
  before,
  message,
}: {
  before?: ChatModel;
  message: Pick<Message, "model" | "fresh">;
}) =>
  chatNotes(before, message).map((note) => (
    <p key={note} className="chat-note">
      {note}
    </p>
  ));

export function ChatConnections({
  agents,
  screen,
  connect,
}: {
  agents: MenuAgent[];
  screen: ChatBoxScreen;
  connect: Connect;
}) {
  return (
    <section className="chat-connections" aria-label="Chat connections">
      {agents.map((agent) => (
        <div className="chat-connection" key={agent.agent}>
          <AgentMark agent={agent.agent} />
          <strong>{agentName(agent.agent)}</strong>
          {agent.state === "ready" || agent.state === "quota" ? (
            <span>Connected{agent.account ? ` · ${showHiddenChars(agent.account)}` : ""}</span>
          ) : null}
          {agent.state === "signed_out" ? (
            <button
              className="chat-choice"
              type="button"
              data-arrow
              aria-label={`Connect ${agentName(agent.agent)}`}
              onClick={() => connect(agent.agent)}
            >
              Connect
            </button>
          ) : null}
          {agent.problem ? <span role="status">{showHiddenChars(agent.problem)}</span> : null}
          {agent.state === "checking" ? <span role="status">Checking sign-in…</span> : null}
          {agent.state === "other_account" ? (
            <>
              <button
                className="chat-choice"
                type="button"
                onClick={() => void screen.accept(agent, true)}
              >
                Use {showHiddenChars(agent.newAccount ?? "this account")}
              </button>
              <button
                className="chat-choice"
                type="button"
                onClick={() => void screen.accept(agent, false)}
              >
                Cancel
              </button>
            </>
          ) : null}
        </div>
      ))}
    </section>
  );
}

export function quotaText(until?: number) {
  return until === undefined
    ? "The provider reached its usage limit."
    : `Usage resets ${new Date(until).toLocaleString()}.`;
}

function Picker({
  menu,
  model,
  screen,
  preferences,
  usage,
  connect,
  close,
}: {
  menu: Menu;
  usage: string;
  model?: ChatModel;
  screen: ChatBoxScreen;
  preferences: State["preferences"];
  connect: Connect;
  close(): void;
}) {
  const [source, setSource] = useState(model?.agent ?? "favorites");
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const agents = menu.agents.is === "ready" ? menu.agents.value : [];
  const words = query.trim().toLowerCase().split(/\s+/);
  const rows = agents.flatMap(({ agent, models }) =>
    models.is === "ready"
      ? models.value
          .map((entry) => ({ ...entry, agent, model: entry.id }))
          .filter((row) =>
            query.trim()
              ? words.every((word) =>
                  `${agentName(agent)} ${row.name} ${row.id}`.toLowerCase().includes(word),
                )
              : source === agent ||
                (source === "favorites" && preferences[chatPreferenceKey(row)]?.favorite),
          )
      : [],
  );
  const current = agents.find(({ agent }) => agent === source);
  const choose = (row: (typeof rows)[number]) => {
    const effort =
      row.agent === model?.agent && row.model === model.model
        ? model.effort
        : preferences[chatPreferenceKey(row)]?.effort;
    void screen.choose({
      agent: row.agent,
      model: row.model,
      effort: row.efforts?.find((level) => level === effort),
    });
  };
  useEffect(() => search.current?.focus(), []);

  function navigated(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.ctrlKey && /^[1-9]$/.test(event.key)) {
      const row = rows[Number(event.key) - 1];
      if (row) {
        event.preventDefault();
        choose(row);
      }
      return;
    }
    const group =
      event.target instanceof HTMLElement ? event.target.closest("[data-picker-column]") : null;
    if (!group || !panel.current) return;
    const controls = "button:not(:disabled), input";
    const columns = [...panel.current.querySelectorAll("[data-picker-column]")].filter((column) =>
      column.querySelector(controls),
    );
    const isQuery = event.target === search.current;
    const sidewaysRail =
      group.getAttribute("data-picker-column") === "providers" &&
      window.matchMedia("(max-width: 639px)").matches;
    const vertical =
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      (sidewaysRail && (event.key === "ArrowLeft" || event.key === "ArrowRight"));
    const lateral = !isQuery && (event.key === "ArrowLeft" || event.key === "ArrowRight");
    if (isQuery && event.key === "Enter") {
      event.preventDefault();
      if (query.trim() && rows[0]) choose(rows[0]);
      return;
    }
    if (vertical || lateral || event.key === "Tab") {
      const next = columns.indexOf(group) + (event.shiftKey || event.key === "ArrowLeft" ? -1 : 1);
      const within = vertical
        ? group
        : columns[event.key === "Tab" ? (next + columns.length) % columns.length : next];
      const targets = [
        ...(within?.querySelectorAll<HTMLElement>(vertical ? "[data-arrow]" : controls) ?? []),
      ];
      if (!targets.length) return;
      const from = targets.findIndex((target) => target === document.activeElement);
      const back = event.key === "ArrowUp" || event.key === "ArrowLeft";
      const position = !vertical
        ? 0
        : from < 0
          ? back
            ? targets.length - 1
            : 0
          : (from + (back ? -1 : 1) + targets.length) % targets.length;
      event.preventDefault();
      targets[position]?.focus();
    }
  }

  return (
    <div ref={panel} className="chat-menu" role="dialog" aria-label="Model" onKeyDown={navigated}>
      <section className="chat-picker-rail" aria-label="Providers" data-picker-column="providers">
        <button
          type="button"
          data-arrow
          className="chat-choice"
          aria-label="Favourites"
          aria-pressed={source === "favorites"}
          onClick={() => {
            setSource("favorites");
            setQuery("");
          }}
        >
          <span className="chat-star" aria-hidden="true" />
        </button>
        {agents.map(({ agent, state }) => (
          <button
            key={agent}
            type="button"
            data-arrow
            className={state === "signed_out" ? "chat-choice is-disconnected" : "chat-choice"}
            title={agentName(agent)}
            aria-label={agentName(agent)}
            aria-pressed={source === agent}
            onClick={() => {
              setSource(agent);
              setQuery("");
            }}
          >
            <AgentMark agent={agent} />
          </button>
        ))}
        <button
          type="button"
          data-arrow
          className="chat-choice"
          aria-label="Connect providers"
          aria-pressed={source === "connect"}
          onClick={() => {
            setSource("connect");
            setQuery("");
          }}
        >
          <span className="chat-plus" aria-hidden="true">
            +
          </span>
        </button>
      </section>
      <div className="chat-picker-models" data-picker-column>
        <div className="chat-picker-search">
          <input
            ref={search}
            className="input"
            placeholder="Search models"
            aria-label="Search models"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button
            type="button"
            className="chat-choice"
            aria-label="Close model menu"
            onClick={close}
          >
            ×
          </button>
        </div>
        {menu.agents.is === "failed" ? <ProblemsList problems={menu.agents.problems} /> : null}
        {!query.trim() &&
        (source === "connect" ||
          (current && current.state !== "ready" && current.state !== "quota")) ? (
          <ChatConnections
            agents={source === "connect" ? agents : current ? [current] : []}
            screen={screen}
            connect={connect}
          />
        ) : null}
        {current?.state === "ready" && current.models.is === "loading" ? (
          <p className="chat-picker-message" role="status">
            Asking the CLI for models…
          </p>
        ) : null}
        {current?.models.is === "failed" ? (
          <ProblemsList problems={current.models.problems} />
        ) : null}
        {rows.map((row, index) => {
          const key = chatPreferenceKey(row);
          const favorite = preferences[key]?.favorite === true;
          const selected = row.agent === model?.agent && row.id === model.model;
          return (
            <div className="chat-picker-model" key={key}>
              <button
                className="chat-choice"
                type="button"
                data-arrow
                aria-label={showHiddenChars(row.name)}
                aria-pressed={selected}
                onClick={() => choose(row)}
              >
                <AgentMark agent={row.agent} />
                <span>{showHiddenChars(row.name)}</span>
                {index < 9 ? <kbd>Ctrl+{index + 1}</kbd> : null}
                {selected ? <span className="chat-check" aria-hidden="true" /> : null}
              </button>
              <button
                className="chat-choice"
                type="button"
                data-arrow
                aria-pressed={favorite}
                aria-label={`Favourite ${showHiddenChars(row.name)}`}
                onClick={() => void screen.favorite(row, !favorite)}
              >
                <span className="chat-star" aria-hidden="true" />
              </button>
            </div>
          );
        })}
        {rows.length === 0 && (query.trim() || source === "favorites") ? (
          <p className="chat-picker-message">
            {query.trim() ? "No matching models" : "Star a model to find it here."}
          </p>
        ) : null}
      </div>
      <div className="chat-picker-effort" data-picker-column>
        <h2>Reasoning</h2>
        {model && menu.efforts.length ? (
          [undefined, ...menu.efforts].map((effort) => (
            <button
              className="chat-choice"
              type="button"
              data-arrow
              key={effort ?? ""}
              aria-pressed={model.effort === effort}
              onClick={() => void screen.choose({ ...model, effort })}
            >
              {effort ? showHiddenChars(effort) : "CLI default"}
              {model.effort === effort ? <span className="chat-check" aria-hidden="true" /> : null}
            </button>
          ))
        ) : (
          <p className="chat-picker-message">CLI default</p>
        )}
        {usage ? <p className="chat-picker-message">{usage}</p> : null}
      </div>
    </div>
  );
}

export function ChatModelMenu({
  screen,
  menu,
  model,
  connections,
  preferences,
  connect,
}: Pick<State, "menu" | "model" | "connections" | "preferences"> & {
  screen: ChatBoxScreen;
  connect: Connect;
}) {
  const around = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const open = menu !== undefined;
  const windows =
    model && connections.is === "ready"
      ? connections.value.find(({ agent }) => agent === model.agent)?.windows
      : undefined;
  const usage = model
    ? usageForModel(windows ?? [], model.model, Date.now()).filter(({ used }) => used !== undefined)
    : [];
  const details = usage
    .map(
      ({ name, used, resetsAt }) =>
        `${showHiddenChars(name)}: ${used}% used.${resetsAt ? ` Resets ${new Date(resetsAt).toLocaleString()}.` : ""}`,
    )
    .join(" ");
  const fullest = usage.toSorted((a, b) => (b.used ?? 0) - (a.used ?? 0))[0];
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !around.current?.contains(event.target))
        screen.openMenu(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, screen]);
  const close = () => {
    screen.openMenu(false);
    button.current?.focus();
  };
  return (
    <div className="chat-model" ref={around}>
      {fullest ? (
        <span className="chat-model-usage" title={details}>
          <span>{showHiddenChars(fullest.name)} </span>
          {fullest.used}%
        </span>
      ) : null}
      <button
        ref={button}
        type="button"
        className="chat-model-button"
        aria-label={model ? `Model: ${modelText(model)}` : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => screen.openMenu(!open)}
      >
        {model ? <AgentMark agent={model.agent} /> : null}
        <span className="chat-model-name">{model ? modelText(model) : "Choose a model"}</span>
        <span className="chat-chevron" aria-hidden="true" />
      </button>
      {menu ? (
        <Picker
          menu={menu}
          model={model}
          screen={screen}
          preferences={preferences}
          usage={details}
          close={close}
          connect={(agent) => {
            close();
            connect(agent);
          }}
        />
      ) : null}
    </div>
  );
}
