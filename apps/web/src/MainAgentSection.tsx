import type { Client } from "@runvo/client";
import { agentName, openMainAgent, showHiddenChars } from "@runvo/screens";
import { useState } from "react";
import { ProblemsList } from "./components";
import { useScreen } from "./useScreen";

export function MainAgentSection({
  client,
  openTerminal,
}: {
  client: Client;
  openTerminal(id: string): void;
}) {
  const { screen, state } = useScreen(() => openMainAgent(client), [client]);
  const [confirm, setConfirm] = useState(false);
  if (!screen || !state) return null;
  const { agent, settings, models, model, effort, efforts, problems, busy, canSave } = state;
  return (
    <section className="card p-4 space-y-3" aria-labelledby="main-agent-heading">
      <h2 id="main-agent-heading" className="text-lg font-semibold">
        Main agent
      </h2>
      <p className="text-sm text-[var(--muted)]">
        Chat has sign-ins of its own, so it and pipeline steps never wait for each other.
      </p>
      {settings.is === "failed" ? <ProblemsList problems={settings.problems} /> : null}
      {settings.is === "ready" ? (
        <>
          <ul className="space-y-1 text-sm" aria-label="Chat connections">
            {settings.value.agents.map((item) => (
              <li key={item.agent} className="flex items-center flex-wrap gap-2">
                <strong>{agentName(item.agent)}</strong>
                {item.state === "ready" || item.state === "quota" ? (
                  <span>Connected{item.account ? ` · ${showHiddenChars(item.account)}` : ""}</span>
                ) : null}
                {item.state === "signed_out" ? (
                  <button
                    className="btn min-h-11"
                    type="button"
                    onClick={() => {
                      screen.choose(item.agent);
                      void screen.signIn().then((id) => {
                        if (id) openTerminal(id);
                      });
                    }}
                  >
                    Connect
                  </button>
                ) : null}
                {item.state === "checking" ? <span>Checking sign-in…</span> : null}
                {item.state === "other_account" ? (
                  <button
                    className="btn min-h-11"
                    type="button"
                    onClick={() => screen.choose(item.agent)}
                  >
                    Review account
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          <h3 className="font-semibold">For new conversations</h3>
          <label className="grid gap-1 max-w-sm text-sm font-semibold">
            Agent
            <select
              className="input min-h-11"
              aria-label="Agent"
              value={agent?.agent ?? ""}
              onChange={(event) => {
                setConfirm(false);
                screen.choose(event.target.value);
              }}
            >
              <option value="">Choose an agent</option>
              {settings.value.agents.map(({ agent }) => (
                <option key={agent} value={agent}>
                  {agentName(agent)}
                </option>
              ))}
            </select>
          </label>
          {settings.value.problem && agent?.state === "ready" ? (
            <p role="status">{showHiddenChars(settings.value.problem)}</p>
          ) : null}
          {settings.value.choice ? (
            <p className="text-sm">
              New conversations use {agentName(settings.value.choice.agent)} ·{" "}
              {showHiddenChars(settings.value.model?.name ?? settings.value.choice.model)}
            </p>
          ) : null}
        </>
      ) : null}
      {agent?.state === "checking" ? <p role="status">Checking the sign-in…</p> : null}
      {agent?.state === "other_account" ? (
        <div className="space-y-2">
          <p>Use {showHiddenChars(agent.newAccount ?? "this account")} for Chat?</p>
          <div className="flex flex-wrap gap-2">
            <button
              className="btn min-h-11"
              type="button"
              disabled={busy}
              onClick={() => void screen.accept(true)}
            >
              Use this account
            </button>
            <button
              className="btn min-h-11"
              type="button"
              disabled={busy}
              onClick={() => void screen.accept(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      {agent?.problem ? <p role="status">{showHiddenChars(agent.problem)}</p> : null}
      {agent?.state === "ready" ? (
        <div className="space-y-3">
          {agent.account ? (
            <p className="text-sm">Signed in as {showHiddenChars(agent.account)}</p>
          ) : null}
          {models?.is === "loading" ? <p role="status">Asking the CLI for models…</p> : null}
          {models?.is === "failed" ? <ProblemsList problems={models.problems} /> : null}
          {models?.is === "ready" ? (
            <div className="flex flex-wrap gap-3">
              <label className="grid gap-1 min-w-0 text-sm font-semibold">
                Model
                <select
                  className="input min-h-11 max-w-full"
                  aria-label="Model"
                  value={model}
                  onChange={(event) => screen.model(event.target.value)}
                >
                  <option value="">Choose a model</option>
                  {models.value.models.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {showHiddenChars(name)}
                    </option>
                  ))}
                </select>
              </label>
              {efforts.length ? (
                <label className="grid gap-1 text-sm font-semibold">
                  Effort
                  <select
                    className="input min-h-11"
                    aria-label="Effort"
                    value={effort}
                    onChange={(event) => screen.effort(event.target.value)}
                  >
                    <option value="">CLI default</option>
                    {efforts.map((level) => (
                      <option key={level} value={level}>
                        {showHiddenChars(level)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              className="btn btn-primary min-h-11"
              type="button"
              disabled={busy || !canSave}
              onClick={() => void screen.save()}
            >
              Save default
            </button>
            <button
              className="btn min-h-11"
              type="button"
              disabled={models?.is === "loading"}
              onClick={screen.refresh}
            >
              Refresh models
            </button>
            <button className="btn min-h-11" type="button" onClick={() => setConfirm(true)}>
              Sign out of Chat
            </button>
          </div>
          {confirm ? (
            <div role="alertdialog" aria-label="Sign out of Chat" className="space-y-2">
              <p>Sign out of the main agent and stop its conversations?</p>
              <div className="flex flex-wrap gap-2">
                <button
                  className="btn btn-danger min-h-11"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setConfirm(false);
                    void screen.signOut();
                  }}
                >
                  Sign out
                </button>
                <button className="btn min-h-11" type="button" onClick={() => setConfirm(false)}>
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {problems.length ? <ProblemsList problems={problems} /> : null}
    </section>
  );
}
