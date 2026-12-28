import type * as api from "@runvo/api";
import type { Client } from "@runvo/client";
import { openAgents, showHiddenChars } from "@runvo/screens";
import { useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { useScreen } from "./useScreen";

const STATE_INFO: Record<api.AgentView["state"], { label: string; bg: string; color: string; border: string }> = {
  ready: { label: "Ready", bg: "var(--good-soft)", color: "var(--good)", border: "var(--good)" },
  signed_out: { label: "Signed out", bg: "var(--quiet-soft)", color: "var(--quiet)", border: "var(--line)" },
  quota: { label: "Quota used up", bg: "var(--asks-soft)", color: "var(--asks-ink)", border: "var(--asks)" },
  checking: { label: "Checking", bg: "var(--busy-soft)", color: "var(--busy)", border: "var(--busy)" },
  other_account: { label: "Other account", bg: "var(--asks-soft)", color: "var(--asks-ink)", border: "var(--asks)" },
};

export function AgentsPage({
  client,
  onHome,
  onOpenTerminal,
  onOpenSkills,
  onOpenTools,
  onOpenMemories,
  onOpenSavedAgents,
}: {
  client: Client;
  onHome: () => void;
  onOpenTools?: () => void;
  onOpenSkills: () => void;
  onOpenMemories?: () => void;
  onOpenSavedAgents?: () => void;
  onOpenTerminal: (terminalId: string) => void;
}) {
  const { screen, state } = useScreen(() => openAgents(client), [client]);
  const [confirmSignOut, setConfirmSignOut] = useState<api.AgentView | undefined>();

  const agents = state?.agents;

  const startSignIn = async (agent: api.AgentView) => {
    if (!screen) return;
    const result = await screen.signIn(agent.agent, agent.login);
    if (result.ok) onOpenTerminal(result.value.terminal);
  };

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <span className="font-semibold" style={{ color: "var(--ink)" }}>
            Agents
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
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Agents</h1>
            <p className="text-sm mt-0.5" style={{ color: "var(--muted)" }}>
              Sign in to each CLI with your own subscription. Models come straight from each CLI.
            </p>
          </div>
          {onOpenSavedAgents ? (
            <button type="button" className="btn min-h-[44px]" onClick={onOpenSavedAgents}>
              Saved agents
            </button>
          ) : null}
          {onOpenTools ? (
            <button type="button" className="btn min-h-[44px]" onClick={onOpenTools}>
              Tools
            </button>
          ) : null}
          {onOpenMemories ? (
            <button type="button" className="btn min-h-[44px]" onClick={onOpenMemories}>
              Memories
            </button>
          ) : null}
          <button type="button" className="btn min-h-[44px]" onClick={onOpenSkills}>
            Skills
          </button>
        </div>

        {state?.problems && state.problems.length > 0 ? <ProblemsList problems={state.problems} /> : null}

        {confirmSignOut ? (
          <div role="alertdialog" aria-label="Confirm sign out" className="rounded-lg border p-4 space-y-3" style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)" }}>
            <p className="text-sm font-semibold" style={{ color: "var(--bad)" }}>
              Sign out of {showHiddenChars(confirmSignOut.name)}
              {confirmSignOut.account ? ` (${showHiddenChars(confirmSignOut.account)})` : ""}?
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn btn-danger min-h-[44px]"
                onClick={() => {
                  const target = confirmSignOut;
                  setConfirmSignOut(undefined);
                  void screen?.signOut(target.login);
                }}
              >
                Yes, sign out
              </button>
              <button type="button" className="btn min-h-[44px]" onClick={() => setConfirmSignOut(undefined)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {!agents || agents.is === "loading" ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading agents...
          </p>
        ) : agents.is === "failed" ? (
          <ProblemsList problems={agents.problems} title="Could not load agents" />
        ) : agents.value.length === 0 ? (
          <div className="card p-6 text-center space-y-1">
            <p className="font-semibold">No agents available</p>
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              This server did not report any agent CLIs yet.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {agents.value.map((agent) => {
              const info = STATE_INFO[agent.state];
              const { candidate } = agent;
              const busy = state.busyLogin === agent.login;
              const modelState = state.models[agent.login];
              return (
                <section key={agent.login} className="card p-4 space-y-4" aria-label={agent.name}>
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-lg font-bold break-words">{showHiddenChars(agent.name)}</h2>
                        <span
                          className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold border"
                          style={{ backgroundColor: info.bg, color: info.color, borderColor: info.border }}
                        >
                          {info.label}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm" style={{ color: "var(--muted)" }}>
                        <span>{agent.account ? showHiddenChars(agent.account) : agent.state === "ready" ? "Account not known" : "No account"}</span>
                        <span>
                          {agent.working} of {agent.slots} working
                        </span>
                        {agent.until !== undefined ? <span>Until {new Date(agent.until).toLocaleString()}</span> : null}
                      </div>
                      {agent.problem ? (
                        <p className="text-sm font-medium" style={{ color: "var(--bad)" }}>
                          {showHiddenChars(agent.problem)}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap gap-2 shrink-0">
                      <button type="button" className={agent.state === "signed_out" ? "btn btn-primary min-h-[44px]" : "btn min-h-[44px]"} disabled={busy} onClick={() => void startSignIn(agent)}>
                        Sign in
                      </button>
                      {agent.state !== "signed_out" ? (
                        <button type="button" className="btn btn-danger min-h-[44px]" disabled={busy} onClick={() => setConfirmSignOut(agent)}>
                          Sign out
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {agent.state === "other_account" && candidate ? (
                    <div className="rounded-lg border p-3.5 space-y-2.5" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
                      <p className="text-sm font-semibold">Signed in as a different account{agent.newAccount ? `: ${showHiddenChars(agent.newAccount)}` : ""}. Use this account?</p>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className="btn btn-primary min-h-[44px]" disabled={busy} onClick={() => void screen?.accept(agent.login, candidate, true)}>
                          Use this account
                        </button>
                        <button type="button" className="btn min-h-[44px]" disabled={busy} onClick={() => void screen?.accept(agent.login, candidate, false)}>
                          Keep old account
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {agent.state === "ready" ? (
                    <div className="space-y-2 pt-2 border-t" style={{ borderColor: "var(--line)" }}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-sm font-semibold">Models</div>
                        <button type="button" className="btn text-xs min-h-[44px] sm:min-h-[34px]" disabled={modelState?.is === "loading"} onClick={() => void screen?.loadModels(agent.login, true)}>
                          Ask again
                        </button>
                      </div>
                      {!modelState || modelState.is === "loading" ? (
                        <p className="text-xs" style={{ color: "var(--muted)" }}>
                          Asking CLI for models...
                        </p>
                      ) : modelState.is === "failed" ? (
                        <ProblemsList problems={modelState.problems} title="Could not load models" />
                      ) : modelState.value.models.length === 0 ? (
                        <p className="text-xs" style={{ color: "var(--muted)" }}>
                          No models reported by this CLI.
                        </p>
                      ) : (
                        <div className="space-y-2">
                          <p className="text-xs" style={{ color: "var(--muted)" }}>
                            Checked {new Date(modelState.value.at).toLocaleString()}
                          </p>
                          <ul className="space-y-1.5 list-none p-0">
                            {modelState.value.models.map((model) => (
                              <li key={model.id} className="rounded-lg border px-3 py-2 text-sm" style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}>
                                <div className="flex flex-wrap items-baseline justify-between gap-2">
                                  <span className="font-semibold">{showHiddenChars(model.name)}</span>
                                  <span className="font-mono text-xs" style={{ color: "var(--muted)" }}>
                                    {showHiddenChars(model.id)}
                                  </span>
                                </div>
                                {model.description ? (
                                  <p className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
                                    {showHiddenChars(model.description)}
                                  </p>
                                ) : null}
                                {model.efforts && model.efforts.length > 0 ? (
                                  <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
                                    Efforts: {model.efforts.map(showHiddenChars).join(", ")}
                                  </p>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </PageShell>
  );
}
