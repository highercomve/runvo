import type { ChatCard as Card } from "@runvo/api";
import type { Client } from "@runvo/client";
import { useLayoutEffect, useRef, useState } from "react";

const stateText = {
  open: "",
  doing: "Working…",
  done: "Done.",
  declined: "Declined.",
  expired: "Closed.",
  failed: "Could not finish.",
};

export function ChatCard({ card, client }: { card: Card; client: Client }) {
  const [answers, setAnswers] = useState<string[][]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [own, setOwn] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const question = card.question?.questions[answers.length];
  const open = card.state === "open";
  const text = own.trim();
  const chosen = question?.multiple
    ? [...selected, ...(text ? [text] : [])]
    : text
      ? [text]
      : selected;
  const form = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    if (answers.length) form.current?.focus();
  }, [answers.length]);
  const send = async (work: () => ReturnType<typeof client.call<"chat.answer_owner">>) => {
    setBusy(true);
    setError("");
    try {
      const result = await work();
      if (!result.ok) setError(result.problems[0]?.text ?? "The answer could not be saved.");
    } finally {
      setBusy(false);
    }
  };

  const next = () => {
    if (!chosen.length || !card.question || busy) return;
    const all = [...answers, chosen];
    if (all.length === card.question.questions.length)
      void send(() => client.call("chat.answer_owner", { id: card.id, answers: all }));
    else {
      setAnswers(all);
      setSelected([]);
      setOwn("");
    }
  };

  const choose = (label: string) => {
    setSelected(
      question?.multiple
        ? selected.includes(label)
          ? selected.filter((one) => one !== label)
          : [...selected, label]
        : [label],
    );
    if (!question?.multiple) setOwn("");
  };

  const decide = (approve: boolean) =>
    void send(() =>
      client.call("chat.decide_proposal", { id: card.id, basis: card.basis, approve }),
    );
  return (
    <section
      className="card min-w-0 space-y-3 p-4"
      aria-label={card.question ? "Question from the main agent" : "Proposed change"}
    >
      {card.shown ? (
        <div className={card.previous ? "grid gap-3 md:grid-cols-2" : ""}>
          {card.previous ? (
            <div className="min-w-0">
              <h3 className="font-semibold">Current YAML</h3>
              <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm">
                {card.previous}
              </pre>
            </div>
          ) : null}
          <div className="min-w-0">
            <h3 className="font-semibold">
              {card.previous ? "Proposed YAML" : "Change requested"}
            </h3>
            <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm">{card.shown}</pre>
          </div>
        </div>
      ) : null}
      {open && card.shown ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-primary min-h-11"
            disabled={busy || !!card.blocked}
            onClick={() => decide(true)}
          >
            Do it
          </button>
          <button
            type="button"
            className="btn min-h-11"
            disabled={busy}
            onClick={() => decide(false)}
          >
            No
          </button>
          {card.blocked ? <span className="self-center text-sm">{card.blocked}</span> : null}
        </div>
      ) : null}
      {open && question ? (
        <form
          ref={form}
          tabIndex={-1}
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            next();
          }}
          onKeyDown={(event) => {
            if (
              event.target instanceof HTMLInputElement ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey
            )
              return;
            const choice = /^[1-4]$/.test(event.key)
              ? question.choices[Number(event.key) - 1]
              : undefined;
            if (choice) {
              event.preventDefault();
              choose(choice.label);
              form.current?.focus();
            }
            if (event.key === "Enter" && event.target === form.current) {
              event.preventDefault();
              next();
            }
          }}
        >
          <fieldset key={answers.length} className="space-y-2" disabled={busy}>
            <legend className="font-semibold">{question.question}</legend>
            {question.choices.map(({ label, explanation, recommended }, index) => (
              <button
                type="button"
                key={label}
                className={`btn chat-pick min-h-11 w-full ${selected.includes(label) ? "btn-primary" : ""}`}
                aria-pressed={selected.includes(label)}
                onClick={() => choose(label)}
              >
                <span className="block font-semibold">
                  {index + 1}. {label}
                  {recommended ? " · Recommended" : ""}
                </span>
                <span className="block text-sm font-normal">{explanation}</span>
              </button>
            ))}
            <label className="block text-sm">
              Your own answer
              <input
                className="input block min-h-11 w-full"
                value={own}
                maxLength={2000}
                onChange={(event) => setOwn(event.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary min-h-11" disabled={!chosen.length}>
              {answers.length + 1 === card.question?.questions.length
                ? "Send answers"
                : "Next question"}
            </button>
          </fieldset>
        </form>
      ) : null}
      {!open && card.question ? (
        <p className="font-semibold">
          {card.question.questions.map(({ question }) => question).join(" ")}
        </p>
      ) : null}
      {card.result || !open ? (
        <p role="status" className="text-sm [overflow-wrap:anywhere]">
          {card.result ?? stateText[card.state]}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm">
          {error}
        </p>
      ) : null}
    </section>
  );
}
