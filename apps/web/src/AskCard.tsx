import type * as api from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, isStaleAskError, showHiddenChars, workLimitButtons } from "@runvo/screens";
import { useState } from "react";

const draftKey = (id: c.AskId) => `runvo.inbox.draft.${id}`;

const KIND_LABELS: Record<api.Ask["kind"], string> = {
  question: "Question",
  permission: "Permission",
  approval: "Approval",
  work_limit: "Work limit",
  finish: "Finish",
  knowledge: "Knowledge",
  start: "Start",
  quota_switch: "Usage limit",
  model_pick: "Waiting for a model",
  tool_busy: "Waiting for a tool login",
  sign_in: "Sign in",
  unclear: "Unclear",
};

export function AskCard({
  client,
  device,
  ask,
  onOpenRun,
  onOpenAgents,
  onOpenTools,
  onResolved,
  onIgnore,
  onMoveBack,
  changingInbox,
}: {
  client: Client;
  device: Device;
  ask: api.Ask;
  onOpenRun?: (runId: c.RunId, step?: c.StepName) => void;
  onOpenTools?: () => void;
  onOpenAgents?: () => void;
  onResolved?: (summary: string) => void;
  onIgnore?: () => void;
  onMoveBack?: () => void;
  changingInbox?: boolean;
}) {
  const [draft, setDraft] = useState(() => device.remember.get(draftKey(ask.id)) ?? "");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [staleNotice, setStaleNotice] = useState<string | undefined>();
  const [whole, setWhole] = useState<
    { message: string; shown: { name: string; value: string }[] } | undefined
  >();

  const updateDraft = (value: string) => {
    setDraft(value);
    device.remember.set(draftKey(ask.id), value);
  };

  const clearDraft = () => {
    setDraft("");
    device.remember.set(draftKey(ask.id), "");
  };

  const handleResult = (result: c.Result<null>, summary: string, shouldClearDraft: boolean) => {
    if (result.ok) {
      if (shouldClearDraft) clearDraft();
      onResolved?.(summary);
      return;
    }
    if (isStaleAskError(result.problems)) {
      setStaleNotice(
        "This was already answered elsewhere or is no longer waiting. Showing the newest state.",
      );
      void client.call("inbox.list", {});
    }
    setError(result.problems[0]?.text ?? "Could not send your answer.");
  };

  const sendAction = async (
    work: () => Promise<c.Result<null>>,
    summary: string,
    shouldClearDraft = false,
  ) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setStaleNotice(undefined);
    try {
      const result = await work();
      handleResult(result, summary, shouldClearDraft);
    } finally {
      setBusy(false);
    }
  };

  const loadWhole = async () => {
    const result = await client.call("inbox.get", { id: ask.id });
    if (result.ok) setWhole(result.value);
    else setError(result.problems[0]?.text ?? "Could not load the full text.");
  };

  const inputId = `ask-input-${ask.id}`;
  const commentId = `ask-comment-${ask.id}`;
  const full = whole ?? ask.whole;
  const text = full?.message ?? ask.text;
  const messageText = onIgnore ? `${text} Ignore leaves the step as it is.` : text;
  const inboxActions = !!(onIgnore || onMoveBack);
  const kindLabel =
    ask.kind === "work_limit" && ask.choices ? "Usage limit" : KIND_LABELS[ask.kind];
  const work = workLimitButtons(ask);
  const unclear = ask.kind === "unclear" && !!onOpenRun;
  const title = unclear ? (ask.runName ?? ask.title) : ask.title;
  const subtitle = unclear ? ask.step : ask.runName;
  const waitNotice =
    ask.kind === "quota_switch"
      ? ask.waitLeavesUnclear
        ? "The step is unclear and still needs your decision after the reset."
        : "Waiting for the reset."
      : "Stopped.";

  return (
    <section
      id={`ask-${ask.id}`}
      tabIndex={-1}
      className="card p-4 space-y-3"
      aria-label={`${kindLabel}: ${title}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold border"
              style={{
                backgroundColor: "var(--asks-soft)",
                color: "var(--asks-ink)",
                borderColor: "var(--asks)",
              }}
            >
              {kindLabel}
            </span>
          </div>
          <h3 className="text-base font-semibold break-words">{showHiddenChars(title)}</h3>
          {subtitle && onOpenRun ? (
            <p className="text-sm break-words" style={{ color: "var(--muted)" }}>
              {showHiddenChars(subtitle)}
            </p>
          ) : null}
        </div>
        <div className={inboxActions ? "flex flex-wrap gap-2" : "contents"}>
          {ask.run && onOpenRun ? (
            <button
              type="button"
              className={`btn text-xs min-h-[44px] shrink-0${inboxActions ? "" : " sm:min-h-[34px]"}`}
              onClick={() => ask.run && onOpenRun(ask.run, unclear ? ask.step : undefined)}
            >
              Open run
            </button>
          ) : null}
          {onIgnore && (
            <button
              type="button"
              className="btn text-xs min-h-[44px]"
              aria-disabled={changingInbox}
              onClick={onIgnore}
            >
              Ignore
            </button>
          )}
          {onMoveBack && (
            <button
              type="button"
              className="btn text-xs min-h-[44px]"
              aria-disabled={changingInbox}
              onClick={onMoveBack}
            >
              Move back
            </button>
          )}
        </div>
      </div>

      {ask.ignored?.startedAgain && onMoveBack ? (
        <p className="text-sm">
          Started again.{" "}
          <a
            className="underline"
            href={`/runs/${ask.ignored.startedAgain}`}
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey ||
                event.altKey ||
                !onOpenRun ||
                !ask.ignored?.startedAgain
              )
                return;
              event.preventDefault();
              onOpenRun(ask.ignored.startedAgain);
            }}
          >
            Open new run
          </a>
        </p>
      ) : null}
      {messageText ? (
        <p className="text-sm whitespace-pre-wrap break-words">{showHiddenChars(messageText)}</p>
      ) : null}

      {full?.shown.map((item) => (
        <div
          key={item.name}
          className="rounded border p-2 text-sm"
          style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}
        >
          <span className="font-medium">{showHiddenChars(item.name)}</span>
          <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-xs">
            {showHiddenChars(item.value)}
          </pre>
        </div>
      ))}

      {ask.kind === "approval" && !full ? (
        <button
          type="button"
          className="btn text-xs min-h-[44px] sm:min-h-[34px]"
          onClick={() => void loadWhole()}
        >
          Show full text
        </button>
      ) : null}

      {ask.until !== undefined ? (
        <p className="text-xs" style={{ color: "var(--muted)" }}>
          Expires {new Date(ask.until).toLocaleString()}
        </p>
      ) : null}

      {staleNotice ? (
        <div
          role="status"
          className="rounded-lg border px-3 py-2 text-sm font-medium"
          style={{
            backgroundColor: "var(--asks-soft)",
            borderColor: "var(--asks)",
            color: "var(--asks-ink)",
          }}
        >
          {staleNotice}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm font-medium" style={{ color: "var(--bad)" }}>
          {showHiddenChars(error)}
        </p>
      ) : null}

      {ask.kind === "question" ? (
        <div className="space-y-3">
          {ask.choices && ask.choices.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {ask.choices.map((choice) => (
                <button
                  key={choice}
                  type="button"
                  className="btn min-h-[44px]"
                  disabled={busy}
                  onClick={() =>
                    void sendAction(
                      () => client.call("inbox.answer", { id: ask.id, text: choice }),
                      `Answered: ${choice}.`,
                      true,
                    )
                  }
                >
                  {showHiddenChars(choice)}
                </button>
              ))}
            </div>
          ) : null}
          <div className="space-y-1.5">
            <label htmlFor={inputId} className="block text-sm font-medium">
              Your answer
            </label>
            <textarea
              id={inputId}
              className="textarea w-full"
              rows={2}
              placeholder="Write your answer..."
              value={draft}
              onChange={(e) => updateDraft(e.target.value)}
              disabled={busy}
            />
          </div>
          <button
            type="button"
            className="btn btn-primary min-h-[44px]"
            disabled={busy || !draft.trim()}
            onClick={() =>
              void sendAction(
                () => client.call("inbox.answer", { id: ask.id, text: draft.trim() }),
                "Answer sent.",
                true,
              )
            }
          >
            Send answer
          </button>
        </div>
      ) : ask.kind === "permission" ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-primary min-h-[44px]"
            disabled={busy}
            onClick={() =>
              void sendAction(
                () => client.call("inbox.permit", { id: ask.id, allow: true, basis: ask.basis }),
                "Permission allowed.",
              )
            }
          >
            Allow
          </button>
          <button
            type="button"
            className="btn btn-danger min-h-[44px]"
            disabled={busy}
            onClick={() =>
              void sendAction(
                () => client.call("inbox.permit", { id: ask.id, allow: false, basis: ask.basis }),
                "Permission refused.",
              )
            }
          >
            Refuse
          </button>
        </div>
      ) : ask.kind === "work_limit" || ask.kind === "quota_switch" ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-primary min-h-[44px] max-w-full break-words"
            disabled={busy}
            onClick={() =>
              void sendAction(
                () => client.call("inbox.allow_more_work", { id: ask.id, goOn: true }),
                work.accepted,
              )
            }
          >
            {work.goOn}
          </button>
          <button
            type="button"
            className="btn btn-danger min-h-[44px]"
            disabled={busy}
            onClick={() =>
              void sendAction(
                () => client.call("inbox.allow_more_work", { id: ask.id, goOn: false }),
                waitNotice,
              )
            }
          >
            {work.stop}
          </button>
        </div>
      ) : ask.kind === "finish" ? (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor={inputId} className="block text-sm font-medium">
              Write again to the agent
            </label>
            <textarea
              id={inputId}
              className="textarea w-full"
              rows={2}
              placeholder="Write another message..."
              value={draft}
              onChange={(e) => updateDraft(e.target.value)}
              disabled={busy}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-primary min-h-[44px]"
              disabled={busy || !draft.trim()}
              onClick={() =>
                void sendAction(
                  () => client.call("inbox.answer", { id: ask.id, text: draft.trim() }),
                  "Message sent.",
                  true,
                )
              }
            >
              Write again
            </button>
            <button
              type="button"
              className="btn min-h-[44px]"
              disabled={busy}
              onClick={() =>
                void sendAction(
                  () => client.call("inbox.finish", { id: ask.id }),
                  "Step finished.",
                  true,
                )
              }
            >
              Finish
            </button>
          </div>
        </div>
      ) : ask.kind === "approval" ? (
        <div className="space-y-3">
          <div className="space-y-1">
            <label htmlFor={commentId} className="block text-sm font-medium">
              Comment (optional)
            </label>
            <textarea
              id={commentId}
              className="textarea w-full"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              disabled={busy}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-primary min-h-[44px]"
              disabled={busy}
              onClick={() =>
                void sendAction(
                  () =>
                    client.call("inbox.approve", {
                      id: ask.id,
                      approve: true,
                      basis: ask.basis,
                      ...(comment.trim() ? { comment: comment.trim() } : {}),
                    }),
                  "Approved.",
                )
              }
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn-danger min-h-[44px]"
              disabled={busy}
              onClick={() =>
                void sendAction(
                  () =>
                    client.call("inbox.approve", {
                      id: ask.id,
                      approve: false,
                      basis: ask.basis,
                      ...(comment.trim() ? { comment: comment.trim() } : {}),
                    }),
                  "Rejected.",
                )
              }
            >
              Reject
            </button>
          </div>
        </div>
      ) : ask.kind === "sign_in" && onOpenAgents ? (
        <button
          type="button"
          className="btn btn-primary min-h-[44px]"
          onClick={ask.tool && onOpenTools ? onOpenTools : onOpenAgents}
        >
          {ask.tool && onOpenTools ? "Open Tools" : "Open Agents"}
        </button>
      ) : null}
    </section>
  );
}
