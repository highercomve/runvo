import type { SecretCard as Card, Operations } from "@runvo/api";
import type { Client } from "@runvo/client";
import { type ConversationId, id } from "@runvo/core";
import { agentName, showHiddenChars } from "@runvo/screens";
import { useEffect, useId, useRef, useState } from "react";
import { useWatch } from "./useScreen";

type OwnerDraft = {
  value?: string;
  name?: string;
  conversation(): Promise<ConversationId | undefined>;
  close(): void;
};

type Destination = Extract<
  Operations["chat.secret_answer"]["in"],
  { decision: "give" }
>["destination"];

export function SecretCard({
  client,
  card,
  draft,
}: {
  client: Client;
  card?: Card;
  draft?: OwnerDraft;
}) {
  const heading = useId();
  const draftValue = draft?.value?.replace(/\r?\n/g, "\\n");
  const [mode, setMode] = useState(card?.request.destination.mode ?? "once");
  const initial = card?.request.destination;
  const [project, setProject] = useState(initial?.mode === "save" ? initial.project : "");
  const [name, setName] = useState(initial?.mode === "save" ? initial.name : (draft?.name ?? ""));
  const [visible, setVisible] = useState<Record<number, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");
  const [problem, setProblem] = useState("");
  const [allowInsecure, setAllowInsecure] = useState(false);
  const fields = useRef<(HTMLInputElement | null)[]>([]);
  const multiline = useRef(new Map<number, { shown: string; raw: string }>());
  const title = useRef<HTMLHeadingElement>(null);
  const owner = !!draft;
  useEffect(() => {
    if (owner) title.current?.focus();
  }, [owner]);
  const note = useRef<HTMLInputElement>(null);
  const projects = useWatch(
    () => (mode === "save" ? client.watch("project.list", {}) : undefined),
    [client, mode],
  );
  const saved = useWatch(
    () => (mode === "save" ? client.watch("secret.list", {}) : undefined),
    [client, mode],
  );
  const projectList = projects?.is === "ready" ? projects.value : [];
  const replacement =
    saved?.is === "ready"
      ? saved.value.find((secret) => secret.project === project && secret.name === name)
      : undefined;
  const insecure =
    location.protocol === "http:" &&
    !/^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(location.hostname);
  const [expired, setExpired] = useState(false);
  const expiresIn = card?.expiresIn;
  useEffect(() => {
    if (expiresIn === undefined) return;
    const timer = setTimeout(() => setExpired(true), expiresIn);
    return () => clearTimeout(timer);
  }, [expiresIn]);
  const state = card?.state === "open" && expired ? "expired" : (card?.state ?? "open");
  const inputs = card?.request.fields ?? [
    { label: "Value", name: "value", secret: true, optional: false },
  ];
  const summary =
    (state === "open" && done) ||
    {
      pending: `You gave ${card?.name}, ready for the agent.`,
      once: `You gave ${card?.name}, used once`,
      saved: `You gave ${card?.name}, saved in Runvo`,
      declined: "You declined",
      expired: "Secret request expired. Ask again.",
      again: "Ask again.",
      open: "",
    }[state];

  async function submit(decision: "give" | "no") {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      if (decision === "no" && draft) return draft.close();
      const picked = id<"project">().safeParse(project).data;
      const destination: Destination | undefined =
        mode === "once" ? { mode } : picked && { mode, project: picked, name };
      const values = fields.current.slice(0, inputs.length).map((field, i) => {
        const shown = field?.value ?? "";
        const pasted = multiline.current.get(i);
        if (pasted?.shown === shown) return pasted.raw;
        return i === 0 && draft?.value !== undefined && shown === draftValue ? draft.value : shown;
      });
      const replaces = replacement && `${replacement.id}/${replacement.version}`;
      const answer =
        decision === "no" && card
          ? await client.call("chat.secret_answer", { id: card.id, decision })
          : destination && card
            ? await client.call("chat.secret_answer", {
                id: card.id,
                decision: "give",
                values,
                destination,
                replaces,
              })
            : destination &&
              draft &&
              (await draft.conversation().then(
                (conversation) =>
                  conversation &&
                  client.call("chat.secret_give", {
                    conversation,
                    destination,
                    name,
                    note: note.current?.value ?? "",
                    value: values[0] ?? "",
                    replaces,
                  }),
              ));
      if (!answer || !answer.ok) {
        setProblem(
          answer
            ? (answer.problems[0]?.text ?? "The request couldn't be completed.")
            : "Choose a project or try opening Chat again.",
        );
        return;
      }
      for (const field of fields.current) if (field) field.value = "";
      multiline.current.clear();
      setDone(
        decision === "no"
          ? "You declined"
          : draft
            ? destination?.mode === "save"
              ? `You gave ${name}, saved in Runvo`
              : `You gave ${name}, ready for the next message.`
            : "Secret answer sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (summary)
    return (
      <div className="min-w-0 wrap-anywhere text-sm" role="status">
        {showHiddenChars(summary)}
        {draft && (
          <button type="button" className="btn ml-2 min-h-11" onClick={draft.close}>
            Close
          </button>
        )}
      </div>
    );
  return (
    <section className="card min-w-0 space-y-3 p-4" aria-labelledby={heading}>
      <h3 ref={title} id={heading} tabIndex={owner ? -1 : undefined} className="font-semibold">
        {draft ? "Give a secret" : "Secret request"}
      </h3>
      {card && (
        <div className="space-y-1 border-s-2 ps-3 wrap-anywhere">
          <p className="text-sm font-semibold">
            {card.inbox ? "Program" : "Main agent"} ·{" "}
            {showHiddenChars(card.inbox ? card.requester : agentName(card.requester))}
          </p>
          <p className="whitespace-pre-wrap [unicode-bidi:plaintext]">
            {showHiddenChars(card.request.purpose)}
          </p>
          {card.request.link && (
            <a
              className="chat-link block wrap-anywhere"
              href={card.request.link}
              target="_blank"
              rel="noreferrer noopener"
            >
              {showHiddenChars(card.request.link)}
            </a>
          )}
        </div>
      )}
      {!card?.inbox && (
        <label className="grid gap-1">
          Where it goes
          <select
            className="input w-full"
            value={mode}
            onChange={(event) => setMode(event.target.value === "save" ? "save" : "once")}
          >
            <option value="once">Use once here</option>
            <option value="save">Save in Runvo</option>
          </select>
        </label>
      )}
      {(draft || (mode === "save" && !card?.inbox)) && (
        <label className="grid gap-1">
          Secret name
          <input
            className="input w-full"
            form={`${heading}-form`}
            required
            pattern="[A-Z][A-Z0-9_]*"
            maxLength={80}
            value={name}
            spellCheck={false}
            autoCapitalize="off"
            onChange={(event) => setName(event.target.value)}
          />
        </label>
      )}
      {mode === "save" && (
        <label className="grid gap-1">
          Project
          <select
            className="input w-full"
            form={`${heading}-form`}
            required
            disabled={!!card?.inbox}
            value={project}
            onChange={(event) => setProject(event.target.value)}
          >
            <option value="">Choose a project</option>
            {projectList.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      <p className="wrap-anywhere">
        {mode === "once"
          ? "The agent can use it in this conversation until its turn ends."
          : `Saved in Runvo as ${showHiddenChars(name || "the selected name")}. The agent never sees it.`}
      </p>
      {replacement && <p role="status">This replaces the existing secret in this project.</p>}
      {mode === "once" && (
        <p className="text-sm">
          If the agent prints the value, the agent and its provider can see it.
        </p>
      )}
      {draft && (
        <label className="grid gap-1">
          Note for the agent
          <input ref={note} className="input w-full" maxLength={600} autoComplete="off" />
        </label>
      )}
      {insecure && !allowInsecure && (
        <div className="space-y-2" role="alert">
          <p>This server uses HTTP. Someone on the network could read what you type and send.</p>
          <button className="btn min-h-11" type="button" onClick={() => setAllowInsecure(true)}>
            Continue over HTTP
          </button>
        </div>
      )}
      <form
        id={`${heading}-form`}
        className="space-y-3"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          void submit("give");
        }}
      >
        {(!insecure || allowInsecure) &&
          inputs.map(({ label, name, optional, secret }, i) => (
            <div key={name} className="flex min-w-0 flex-wrap items-end gap-2">
              <label className="grid min-w-0 flex-1 gap-1 wrap-anywhere">
                {showHiddenChars(label)}
                {optional ? " (optional)" : ""}
                <input
                  ref={(field) => {
                    fields.current[i] = field;
                  }}
                  type={visible[i] || !secret ? "text" : "password"}
                  className="input min-w-0 w-full"
                  required={!optional}
                  maxLength={4096}
                  autoComplete={secret ? "new-password" : "username"}
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  defaultValue={i === 0 ? draftValue : undefined}
                  onChange={() => multiline.current.delete(i)}
                  onPaste={(event) => {
                    const text = event.clipboardData.getData("text/plain");
                    if (!/\r|\n/.test(text) || text.length > 4096) return;
                    event.preventDefault();
                    const field = event.currentTarget;
                    const shown = text.replace(/\r\n|\r|\n/g, "\\n");
                    field.value = shown;
                    multiline.current.set(i, { shown, raw: text });
                  }}
                />
              </label>
              {secret ? (
                <button
                  type="button"
                  className="btn min-h-11"
                  aria-pressed={!!visible[i]}
                  aria-label={`${visible[i] ? "Hide" : "Show"} ${label}`}
                  onClick={() => setVisible({ ...visible, [i]: !visible[i] })}
                >
                  {visible[i] ? "Hide" : "Show"}
                </button>
              ) : null}
            </div>
          ))}
        {problem && <p role="alert">{problem}</p>}
        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            className="btn btn-primary min-h-11"
            disabled={
              busy ||
              (insecure && !allowInsecure) ||
              (mode === "save" && (!project || saved?.is !== "ready"))
            }
          >
            Give it
          </button>
          <button
            type="button"
            className="btn min-h-11"
            disabled={busy}
            onClick={() => void submit("no")}
          >
            No
          </button>
        </div>
      </form>
    </section>
  );
}
