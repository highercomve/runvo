import type { ChatModel, Message } from "@runvo/api";
import { type ChatBoxScreen, chatNotes, type MenuAgent, modelText, showHiddenChars } from "@runvo/screens";
import { useEffect, useRef } from "react";
import { ProblemsList } from "./components";

type Menu = NonNullable<ReturnType<ChatBoxScreen["now"]>["menu"]>;
type Props = { screen: ChatBoxScreen; menu?: Menu; model?: ChatModel; openTerminal(id: string): void };

export const ChatNotes = ({ before, message }: { before?: ChatModel; message: Pick<Message, "model" | "fresh"> }) =>
  chatNotes(before, message).map((note) => (
    <p key={note} className="chat-note">
      {note}
    </p>
  ));

function Agent({ agent, model, screen, openTerminal }: { agent: MenuAgent } & Pick<Props, "model" | "screen" | "openTerminal">) {
  const name = showHiddenChars(agent.name);
  const { models, state } = agent;
  return (
    <fieldset className="chat-choices">
      <legend>{name}</legend>
      {state === "signed_out" ? (
        <button type="button" className="btn min-h-11" aria-label={`Sign in to ${name}`} onClick={() => void screen.signIn(agent.agent).then((id) => id && openTerminal(id))}>
          Sign in
        </button>
      ) : null}
      {state === "checking" ? <p>Checking the sign-in…</p> : null}
      {state === "other_account" ? <p>Confirm the new account on the Agents page.</p> : null}
      {state === "ready" && models.is === "loading" ? <p role="status">Asking the CLI for models…</p> : null}
      {state === "ready" && models.is === "failed" ? <ProblemsList problems={models.problems} /> : null}
      {state === "ready" && models.is === "ready"
        ? models.value.map(({ id, name, efforts }) => {
            const chosen = model?.agent === agent.agent && model.model === id;
            const effort = efforts?.find((one) => one === model?.effort);
            return (
              <button type="button" key={id} className="chat-choice" aria-pressed={chosen} onClick={() => void screen.choose({ agent: agent.agent, model: id, effort })}>
                {showHiddenChars(name)}
              </button>
            );
          })
        : null}
    </fieldset>
  );
}

/** The model that counts from the next message, and the menu to change it. */
export function ChatModelMenu({ screen, menu, model, openTerminal }: Props) {
  const around = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const open = menu !== undefined;
  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !around.current?.contains(event.target)) screen.openMenu(false);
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
      <button
        ref={button}
        type="button"
        className="chat-model-button"
        aria-label={model ? `Model: ${modelText(model)}` : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => screen.openMenu(!open)}
      >
        {model ? modelText(model) : "Choose a model"}
      </button>
      {menu ? (
        <div
          ref={panel}
          className="chat-menu"
          role="dialog"
          aria-label="Model"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            close();
          }}
        >
          {menu.agents.is === "failed" ? <ProblemsList problems={menu.agents.problems} /> : null}
          {menu.agents.is === "ready" ? menu.agents.value.map((agent) => <Agent key={agent.agent} agent={agent} model={model} screen={screen} openTerminal={openTerminal} />) : null}
          {model && menu.efforts.length ? (
            <fieldset className="chat-choices chat-efforts">
              <legend>Effort</legend>
              {[undefined, ...menu.efforts].map((effort) => (
                <button type="button" key={effort ?? ""} className="chat-choice" aria-pressed={model.effort === effort} onClick={() => void screen.choose({ ...model, effort })}>
                  {effort ? showHiddenChars(effort) : "CLI default"}
                </button>
              ))}
            </fieldset>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {model ? (
              <button type="button" className="btn min-h-11" disabled={menu.saved} onClick={() => void screen.keepForNew()}>
                {menu.saved ? "Used for new conversations" : "Use for new conversations"}
              </button>
            ) : null}
            <button type="button" className="btn min-h-11" onClick={close}>
              Close
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
