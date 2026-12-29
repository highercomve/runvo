import type { PipelineProposal } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openInbox, showHiddenChars } from "@runvo/screens";
import { useCallback, useEffect, useState } from "react";
import { AskCard } from "./AskCard";
import { PageShell, ProblemsList } from "./components";
import { MemorySuggestions } from "./MemorySuggestions";
import { Notifications } from "./Notifications";
import { PipelineProposals } from "./PipelineProposals";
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
  const { state } = useScreen(() => openInbox(client, device, undefined, focus, group), [client, device, focus, group]);
  const [resolved, setResolved] = useState<string | undefined>();

  const [pending, setPending] = useState<number>();
  const countProposals = useCallback((count: number | undefined) => setPending(count), []);
  const suggested = useWatch(() => client.watch("knowledge.search", { state: "suggested" }), [client]);
  const memories = suggested.is === "ready" ? suggested.value : undefined;

  const reviews = useWatch(() => client.watch("inbox.list", {}), [client]);
  const events = reviews.is === "ready" ? (reviews.value.textReviews ?? []) : [];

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
              {asks.value.length + pending + (memories?.items.length ?? 0) + events.length}
              {memories?.next ? "+" : ""} open
            </span>
          ) : null}
        </div>

        <Notifications client={client} device={device} />
        <PipelineProposals client={client} focus={proposal} openCount={countProposals} />
        <MemorySuggestions client={client} onRun={onOpenRun} />

        {events.map((item) => (
          <TextReviewCard key={item.id} client={client} item={item} focused={item.id === event} onResolved={setResolved} />
        ))}

        {resolved ? (
          <p role="status" className="text-sm font-semibold" style={{ color: "var(--good)" }}>
            {showHiddenChars(resolved)}
          </p>
        ) : null}

        {state?.notice ? (
          <div role="status" className="rounded-lg border px-4 py-3 text-sm font-medium" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
            {showHiddenChars(state.notice)}
          </div>
        ) : null}

        {state?.problems && state.problems.length > 0 ? <ProblemsList problems={state.problems} /> : null}

        {!asks || asks.is === "loading" ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading inbox...
          </p>
        ) : asks.is === "failed" ? (
          <ProblemsList problems={asks.problems} title="Could not load inbox" />
        ) : asks.value.length === 0 && (events.length || memories?.items.length || pending !== 0) ? null : asks.value.length === 0 ? (
          <div className="card p-6 text-center space-y-1">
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
                  void client.call("inbox.list", { ...(focus && { focus }), ...(group && { group }) });
                }}
              />
            ))}
          </div>
        )}
      </div>
    </PageShell>
  );
}
