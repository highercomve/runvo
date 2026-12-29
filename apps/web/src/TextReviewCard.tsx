import type { TextReview, TextReviewSummary } from "@runvo/api";
import type { Client } from "@runvo/client";
import { confirmPostingText } from "@runvo/core";
import { showHiddenChars, showReviewText } from "@runvo/screens";
import { useEffect, useRef, useState } from "react";

const button = "btn text-sm min-h-[44px]";
const names = { title: "Title", body: "Description", comment: "Comment" };

export function TextReviewCard({ client, item, focused, onResolved }: { client: Client; item: TextReviewSummary; focused: boolean; onResolved: (message: string) => void }) {
  const section = useRef<HTMLElement>(null);
  const [request, setRequest] = useState(focused ? { refresh: true } : undefined);
  const [view, setView] = useState<TextReview>();
  const [loadProblem, setLoadProblem] = useState<string>();
  const [notice, setNotice] = useState<{ text: string; changed: boolean }>();
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const [loaded, setLoaded] = useState<typeof request>();
  const summary = useRef(item);

  useEffect(() => {
    if (focused) {
      setRequest((previous) => previous ?? { refresh: true });
      section.current?.focus();
      section.current?.scrollIntoView({ block: "start" });
    }
  }, [focused]);

  useEffect(() => {
    const previous = summary.current;
    summary.current = item;
    if (!item.checking && (previous.checking || previous.checkRound !== item.checkRound || previous.reason !== item.reason)) {
      setRequest((current) => current && { refresh: false });
    }
  }, [item]);

  useEffect(() => {
    if (!request) return;
    let active = true;
    void client.call("trigger.text_review", { id: item.id, refresh: request.refresh }).then((result) => {
      if (!active) return;
      setView(result.ok ? result.value : undefined);
      setLoadProblem(result.ok ? undefined : (result.problems[0]?.text ?? "Could not load this event."));
      if (result.ok) setNotice((previous) => (previous?.changed ? previous : undefined));
      setLoaded(request);
    });
    return () => {
      active = false;
    };
  }, [client, item.id, request]);

  const loading = request !== loaded;
  const refresh = (refresh: boolean) => setRequest({ refresh });
  const decide = async (basis?: string) => {
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await client.call("trigger.decide_text", { id: item.id, basis });
      if (result.ok) {
        if (basis === undefined) setClosed(true);
        else setView(undefined);
        onResolved(basis === undefined ? "Event discarded." : "Event sent to start.");
        void client.call("inbox.list", {});
      } else {
        const problem = result.problems[0];
        setNotice({ text: problem?.text ?? "Could not answer this event.", changed: problem?.code === "changed_meanwhile" });
        refresh(false);
      }
    } finally {
      setBusy(false);
    }
  };

  if (closed) return null;
  return (
    <section ref={section} tabIndex={-1} className="card p-4 space-y-3 min-w-0" aria-label={item.event}>
      <h2 className="font-semibold break-all">{showHiddenChars(item.event)}</h2>
      <p className="text-sm break-all">
        {showHiddenChars(view?.pipeline ?? item.pipeline)}
        {view?.pipelineVersion !== undefined ? ` · Version ${view.pipelineVersion}` : null}
      </p>
      {!request ? (
        <>
          <p className="text-sm">{showHiddenChars(item.reason ?? confirmPostingText)}</p>
          <button
            className={button}
            type="button"
            onClick={() => {
              refresh(true);
              section.current?.focus();
            }}
          >
            Open event
          </button>
        </>
      ) : (
        <>
          {notice ? (
            <p role="status" className="text-sm">
              {showHiddenChars(notice.text)}
            </p>
          ) : null}
          {loading ? (
            <p role="status" className="text-sm">
              Loading event…
            </p>
          ) : view ? (
            <>
              <p className="text-sm break-all">{showHiddenChars(view.repository)}</p>
              {view.commit ? (
                <p className="text-sm break-all">
                  Commit <code>{view.commit}</code>
                </p>
              ) : null}
              {view.original ? (
                <a className="underline text-sm inline-flex items-center min-h-[44px]" href={view.original} target="_blank" rel="noreferrer">
                  Open original
                </a>
              ) : null}
              <p className="text-sm">{showHiddenChars(view.reason ?? confirmPostingText)}</p>
              {view.texts.map((text) => (
                <div key={text.name} className="space-y-1">
                  <h3 className="text-sm font-semibold">{names[text.name]}</h3>
                  <p className="text-sm break-all">
                    Written by {showHiddenChars(text.author)}. Last edited by {text.editor === null ? "nobody" : showHiddenChars(text.editor)}.
                  </p>
                  <pre className="text-sm whitespace-pre-wrap break-all">{showReviewText(text.value)}</pre>
                </div>
              ))}
            </>
          ) : item.checking ? (
            <p role="status" className="text-sm">
              Runvo is checking the repository.
            </p>
          ) : loadProblem ? (
            <p role="status" className="text-sm">
              {showHiddenChars(loadProblem)}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {!loading && view?.basis ? (
              <button className={`${button} btn-primary`} type="button" disabled={busy} onClick={() => void decide(view.basis)}>
                I wrote this. Start it
              </button>
            ) : (
              <button
                className={button}
                type="button"
                disabled={busy || loading || item.checking || view?.checking || (!view && !loadProblem)}
                onClick={() => {
                  setNotice(undefined);
                  refresh(true);
                }}
              >
                Try again
              </button>
            )}
            <button className={button} type="button" disabled={busy} onClick={() => void decide()}>
              Discard
            </button>
          </div>
        </>
      )}
    </section>
  );
}
