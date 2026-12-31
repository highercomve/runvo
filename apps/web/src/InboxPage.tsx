import type { IgnoredAsk, PipelineProposal } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openInbox, openRecoveredMessages, showHiddenChars } from "@runvo/screens";
import { useCallback, useEffect, useRef, useState } from "react";
import { AskCard } from "./AskCard";
import { PageShell, ProblemsList } from "./components";
import { MemorySuggestions } from "./MemorySuggestions";
import { Notifications } from "./Notifications";
import { PipelineProposals } from "./PipelineProposals";
import { SecretCard } from "./SecretCard";
import { TextReviewCard } from "./TextReviewCard";
import { useScreen, useWatch } from "./useScreen";

export function InboxPage({
  client,
  device,
  onHome,
  onOpenRun,
  onOpenAgents,
  onOpenTools,
  focus,
  group,
  proposal,
  event,
}: {
  client: Client;
  device: Device;
  onHome: () => void;
  onOpenRun: (id: c.RunId, step?: c.StepName) => void;
  onOpenTools?: () => void;
  onOpenAgents: () => void;
  focus?: c.AskId;
  group?: c.AskId;
  event?: string;
  proposal?: PipelineProposal["id"];
}) {
  const { screen: inbox, state } = useScreen(
    () => openInbox(client, device, undefined, focus, group),
    [client, device, focus, group],
  );
  const secrets = useWatch(() => client.watch("chat.secret_inbox", {}), [client]);
  const secretCards = secrets.is === "ready" && Array.isArray(secrets.value) ? secrets.value : [];
  const [resolved, setResolved] = useState<string | undefined>();
  const { screen: messages, state: recovery } = useScreen(
    () => openRecoveredMessages(client),
    [client],
  );
  const held = recovery?.page;
  const recovered = held?.is === "ready" ? held.value.items : [];

  const [pending, setPending] = useState<number>();
  const countProposals = useCallback((count: number | undefined) => setPending(count), []);
  const suggested = useWatch(
    () => client.watch("knowledge.search", { state: "suggested" }),
    [client],
  );
  const memories = suggested.is === "ready" ? suggested.value : undefined;

  const reviews = useWatch(() => client.watch("inbox.list", {}), [client]);
  const events = reviews.is === "ready" ? (reviews.value.textReviews ?? []) : [];

  const overflow = reviews.is === "ready" ? (reviews.value.outsideOverflow ?? 0) : 0;

  const asks = state?.asks;
  const ready = asks?.is === "ready";
  const open = ready ? asks.value : [];
  const eligible = open.filter((ask) => ask.canIgnore).map((ask) => ask.id);
  const [showIgnored, setShowIgnored] = useState(false);
  useEffect(() => {
    const readHash = () => setShowIgnored(window.location.hash === "#ignored");
    readHash();
    window.addEventListener("hashchange", readHash);
    return () => window.removeEventListener("hashchange", readHash);
  }, []);
  const ignored = useWatch(
    () => (showIgnored ? client.watch("inbox.list", { ignored: true }) : undefined),
    [client, showIgnored],
  );
  const [undo, setUndo] = useState<IgnoredAsk[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const [changeProblems, setChangeProblems] = useState<c.Problem[]>([]);
  const changing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [focusAfter, setFocusAfter] = useState<{
    removed: c.AskId[];
    candidates: c.AskId[];
    ignored: boolean;
  }>();
  useEffect(() => {
    if (!focusAfter) return;
    const current = focusAfter.ignored
      ? ignored.is === "ready"
        ? ignored.value.items
        : undefined
      : asks?.is === "ready"
        ? asks.value
        : undefined;
    if (!current) return;
    const next =
      focusAfter.candidates.find((id) => current.some((ask) => ask.id === id)) ??
      current.find(({ id }) => !focusAfter.removed.includes(id))?.id;
    const element = next
      ? document.getElementById(`ask-${next}`)
      : ((focusAfter.ignored ? null : document.getElementById("inbox-undo")) ??
        document.getElementById("inbox-ignored-link"));
    element?.focus();
    setFocusAfter(undefined);
  }, [asks, ignored, focusAfter]);

  async function changeInbox(
    change: { ignore: c.AskId[] } | { moveBack: IgnoredAsk[]; fromIgnored?: true },
  ) {
    if (!inbox || changing.current) return;
    changing.current = true;
    setBusy(true);
    setChangeProblems([]);
    setAnnouncement("");
    const fromIgnored = "moveBack" in change && change.fromIgnored;
    const ids = "ignore" in change ? change.ignore : change.moveBack.map(({ id }) => id);
    const current = fromIgnored && ignored.is === "ready" ? ignored.value.items : open;
    const first = current.findIndex(({ id }) => ids.includes(id));
    const candidates = [...current.slice(first + 1), ...current.slice(0, first)]
      .filter(({ id }) => !ids.includes(id))
      .map(({ id }) => id);
    try {
      if ("moveBack" in change) {
        const result = await inbox.moveBack(change.moveBack);
        if (!result.ok) return setChangeProblems(result.problems);
        const moved = result.value;
        const count = moved.length;
        setAnnouncement(
          count === 0
            ? "These entries have already changed."
            : count === 1
              ? "Moved one entry back to the Inbox."
              : `Moved ${count} entries back to the Inbox.`,
        );
        if (fromIgnored) {
          setUndo((previous) => previous.filter(({ id }) => !moved.includes(id)));
          if (count) setFocusAfter({ removed: moved, candidates, ignored: true });
        } else {
          setUndo([]);
          document.getElementById("inbox-title")?.focus();
        }
      } else {
        const result = await inbox.ignore(ids);
        if (!result.ok) return setChangeProblems(result.problems);
        if (result.value.length) setUndo(result.value);
        const count = result.value.length;
        setAnnouncement(
          count === 0
            ? "These entries have already changed."
            : count === 1
              ? "Ignored one unclear entry."
              : `Ignored ${count} unclear entries.`,
        );
        if (count)
          setFocusAfter({ removed: result.value.map(({ id }) => id), candidates, ignored: false });
      }
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }
  const target = focus ?? (group && asks?.is === "ready" ? asks.value[0]?.id : undefined);
  useEffect(() => {
    if (!target || (showIgnored ? ignored.is !== "ready" : !ready)) return;
    const item = document.getElementById(`ask-${target}`);
    item?.focus();
    item?.scrollIntoView({ block: "start" });
  }, [target, ready, showIgnored, ignored.is]);

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <span className="font-semibold" style={{ color: "var(--ink)" }}>
            Inbox
          </span>
        </>
      }
      right={
        <button type="button" className="btn text-sm min-h-[44px]" onClick={onHome}>
          Projects
        </button>
      }
    >
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 id="inbox-title" tabIndex={-1} className="text-2xl font-bold tracking-tight">
              Inbox
            </h1>
            <p className="text-sm mt-0.5" style={{ color: "var(--muted)" }}>
              Questions, permissions, approvals, and limits waiting for you.
            </p>
          </div>
          {asks?.is === "ready" && pending !== undefined ? (
            <span className="text-sm font-semibold" style={{ color: "var(--muted)" }}>
              {(state?.openCount ?? asks.value.length) +
                pending +
                (memories?.items.length ?? 0) +
                recovered.length +
                events.length}
              {memories?.next || recovery?.cursor || (held?.is === "ready" && held.value.next)
                ? "+"
                : ""}{" "}
              open
            </span>
          ) : null}
        </div>

        <Notifications client={client} device={device} />
        <PipelineProposals client={client} focus={proposal} openCount={countProposals} />
        <MemorySuggestions client={client} onRun={onOpenRun} />
        {held?.is === "failed" ? (
          <ProblemsList problems={held.problems} title="Could not load recovered messages" />
        ) : null}
        {held?.is === "ready" && (recovered.length > 0 || recovery?.cursor) ? (
          <section className="card p-5 space-y-3" aria-label="Recovered messages">
            <h2 className="font-semibold">Recovered messages</h2>
            <ProblemsList problems={recovery?.problems ?? []} />
            <ul className="space-y-3">
              {recovered.map((item) => (
                <li key={item.id} className="space-y-2">
                  {item.event && (
                    <h3 className="text-sm font-semibold">{showHiddenChars(item.event)}</h3>
                  )}
                  <p className="text-sm">
                    {item.recoveredAt === undefined
                      ? showHiddenChars(item.about)
                      : `This is from ${new Date(item.recoveredAt).toLocaleString()}, while Runvo was away. Start it?`}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {item.canStart && (
                      <button
                        className="btn btn-primary min-h-[44px]"
                        type="button"
                        disabled={recovery?.busy}
                        onClick={() => void messages?.release(item.id, true)}
                      >
                        Start it
                      </button>
                    )}
                    <button
                      className="btn min-h-[44px]"
                      type="button"
                      disabled={recovery?.busy}
                      onClick={() => void messages?.release(item.id, false)}
                    >
                      Discard
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex gap-2">
              {recovery?.cursor && (
                <button className="btn" type="button" onClick={() => messages?.newest()}>
                  Back to newest
                </button>
              )}
              {held.value.next && (
                <button className="btn" type="button" onClick={() => messages?.more()}>
                  More recovered messages
                </button>
              )}
            </div>
          </section>
        ) : null}

        {overflow > 0 ? (
          <p className="text-sm">
            {overflow} more outside {overflow === 1 ? "event is" : "events are"} held.
          </p>
        ) : null}

        {events.map((item) => (
          <TextReviewCard
            key={item.id}
            client={client}
            item={item}
            focused={item.id === event}
            onResolved={setResolved}
          />
        ))}

        {resolved ? (
          <p role="status" className="text-sm font-semibold" style={{ color: "var(--good)" }}>
            {showHiddenChars(resolved)}
          </p>
        ) : null}

        {secretCards.map((card) => (
          <SecretCard key={card.id} client={client} card={card} />
        ))}
        {state?.notice ? (
          <div
            role="status"
            className="rounded-lg border px-4 py-3 text-sm font-medium"
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
            {showHiddenChars(state.notice)}
          </div>
        ) : null}

        {state?.problems && state.problems.length > 0 ? (
          <ProblemsList problems={state.problems} />
        ) : null}

        <div className="flex flex-wrap items-center gap-x-3">
          <p role="status" className="text-sm font-medium">
            {announcement}
          </p>
          {undo.length > 0 && (
            <button
              id="inbox-undo"
              type="button"
              className="btn text-sm min-h-[44px]"
              aria-disabled={busy}
              onClick={() => void changeInbox({ moveBack: undo })}
            >
              Undo
            </button>
          )}
        </div>
        <ProblemsList problems={changeProblems} />
        {eligible.length >= 2 && (
          <button
            type="button"
            className="btn text-sm min-h-[44px]"
            aria-disabled={busy}
            onClick={() => void changeInbox({ ignore: eligible })}
          >
            Ignore all unclear ({eligible.length})
          </button>
        )}

        {!asks || asks.is === "loading" ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading inbox...
          </p>
        ) : asks.is === "failed" ? (
          <ProblemsList problems={asks.problems} title="Could not load inbox" />
        ) : asks.value.length === 0 &&
          (events.length ||
            overflow ||
            memories?.items.length ||
            pending !== 0 ||
            recovered.length > 0 ||
            secretCards.some(({ state }) => state === "open")) ? null : asks.value.length === 0 ? (
          <div data-testid="inbox-empty" className="card p-6 text-center space-y-1">
            <p className="font-semibold">All clear</p>
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              No questions or approvals are waiting right now.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {asks.value.map((ask) => (
              <AskCard
                key={ask.id}
                client={client}
                device={device}
                ask={ask}
                onOpenRun={onOpenRun}
                onOpenAgents={onOpenAgents}
                onOpenTools={onOpenTools}
                changingInbox={busy}
                onIgnore={ask.canIgnore ? () => void changeInbox({ ignore: [ask.id] }) : undefined}
                onResolved={(summary) => {
                  setResolved(summary);
                  void client.call("inbox.list", {
                    ...(focus && { focus }),
                    ...(group && { group }),
                  });
                }}
              />
            ))}
          </div>
        )}
        <div id="ignored" className="space-y-4">
          <a
            id="inbox-ignored-link"
            href={showIgnored ? "#inbox-ignored-link" : "#ignored"}
            aria-expanded={showIgnored}
            className="inline-flex items-center min-h-[44px] text-sm underline"
            style={{ color: "var(--muted)" }}
          >
            Ignored
          </a>
          {showIgnored &&
            (ignored.is === "loading" ? (
              <p className="text-sm">Loading ignored entries...</p>
            ) : ignored.is === "failed" ? (
              <ProblemsList problems={ignored.problems} title="Could not load ignored entries" />
            ) : ignored.value.items.length === 0 ? (
              <p className="text-sm">No ignored entries.</p>
            ) : (
              ignored.value.items.map((ask) => (
                <AskCard
                  key={ask.id}
                  client={client}
                  device={device}
                  ask={ask}
                  onOpenRun={onOpenRun}
                  changingInbox={busy}
                  onMoveBack={() => {
                    if (ask.ignored)
                      void changeInbox({
                        moveBack: [{ id: ask.id, token: ask.ignored.token }],
                        fromIgnored: true,
                      });
                  }}
                />
              ))
            ))}
        </div>
      </div>
    </PageShell>
  );
}
