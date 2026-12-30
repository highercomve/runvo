import type { PipelineProposal } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openInbox, openRecoveredMessages, showHiddenChars } from "@runvo/screens";
import { useCallback, useEffect, useState } from "react";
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
  onOpenRun: (id: c.RunId) => void;
  onOpenTools?: () => void;
  onOpenAgents: () => void;
  focus?: c.AskId;
  group?: c.AskId;
  event?: string;
  proposal?: PipelineProposal["id"];
}) {
  const { state } = useScreen(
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
  const target = focus ?? (group && asks?.is === "ready" ? asks.value[0]?.id : undefined);
  useEffect(() => {
    if (!target || !ready) return;
    const item = document.getElementById(`ask-${target}`);
    item?.focus();
    item?.scrollIntoView({ block: "start" });
  }, [target, ready]);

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
            <h1 className="text-2xl font-bold tracking-tight">Inbox</h1>
            <p className="text-sm mt-0.5" style={{ color: "var(--muted)" }}>
              Questions, permissions, approvals, and limits waiting for you.
            </p>
          </div>
          {asks?.is === "ready" && pending !== undefined ? (
            <span className="text-sm font-semibold" style={{ color: "var(--muted)" }}>
              {asks.value.length +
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
      </div>
    </PageShell>
  );
}
