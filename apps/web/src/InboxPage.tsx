import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openInbox, showHiddenChars } from "@runvo/screens";
import { useState } from "react";
import { AskCard } from "./AskCard";
import { PageShell, ProblemsList } from "./components";
import { useScreen } from "./useScreen";

export function InboxPage({ client, device, onHome, onOpenRun, onOpenAgents }: { client: Client; device: Device; onHome: () => void; onOpenRun: (id: c.RunId) => void; onOpenAgents: () => void }) {
  const { state } = useScreen(() => openInbox(client, device), [client, device]);
  const [resolved, setResolved] = useState<string | undefined>();

  const asks = state?.asks;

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
          {asks?.is === "ready" ? (
            <span className="text-sm font-semibold" style={{ color: "var(--muted)" }}>
              {asks.value.length} open
            </span>
          ) : null}
        </div>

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
        ) : asks.value.length === 0 ? (
          <div className="card p-6 text-center space-y-1">
            <p className="font-semibold">All clear</p>
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Nothing is waiting for your answer right now.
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
                onResolved={(summary) => {
                  setResolved(summary);
                  void client.call("inbox.list", {});
                }}
              />
            ))}
          </div>
        )}
      </div>
    </PageShell>
  );
}
