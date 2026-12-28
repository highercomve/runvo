import type { ProjectView, ToolLoginView } from "@runvo/api";
import type { Client } from "@runvo/client";
import { GH, type ProjectId } from "@runvo/core";
import { openTools, showHiddenChars } from "@runvo/screens";
import { useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { useScreen } from "./useScreen";

type Screen = ReturnType<typeof openTools>;

function LoginForm({ login, projects, screen, busy, close }: { login?: ToolLoginView; projects: ProjectView[]; screen: Screen; busy: boolean; close: () => void }) {
  const [name, setName] = useState(login?.name ?? "");
  const current = (ids?: ProjectId[]) => ids?.filter((id) => projects.some((project) => project.id === id)) ?? [];
  const [allowed, setAllowed] = useState<ProjectId[]>(current(login?.projects));
  const [defaults, setDefaults] = useState<ProjectId[]>(current(login?.defaults));
  const toggle = (ids: ProjectId[], id: ProjectId, on: boolean) => (on ? [...ids, id] : ids.filter((item) => item !== id));
  return (
    <form
      className="card p-4 space-y-4"
      onSubmit={async (event) => {
        event.preventDefault();
        const result = await screen.write("tool.save", { login: login?.id, name, projects: allowed, defaults });
        if (result.ok) close();
      }}
    >
      <label className="block space-y-1">
        <span>Login name</span>
        <input className="input block" required maxLength={64} pattern={String.raw`[a-zA-Z0-9][a-zA-Z0-9_\-]{0,63}`} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <fieldset className="space-y-2">
        <legend className="font-semibold">Project access</legend>
        {projects.map((project) => (
          <div key={project.id} className="flex flex-wrap gap-4 items-center min-h-[44px]">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={allowed.includes(project.id)}
                onChange={(event) => {
                  setAllowed(toggle(allowed, project.id, event.target.checked));
                  if (!event.target.checked) setDefaults(toggle(defaults, project.id, false));
                }}
              />
              Allow {showHiddenChars(project.name)}
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                aria-label={`Default for ${project.name}`}
                disabled={!allowed.includes(project.id)}
                checked={defaults.includes(project.id)}
                onChange={(event) => setDefaults(toggle(defaults, project.id, event.target.checked))}
              />
              Default for this project
            </label>
          </div>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="btn btn-primary min-h-[44px]" disabled={busy}>
          Save login
        </button>
        <button type="button" className="btn min-h-[44px]" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function ToolsPage({ client, onHome, onBack, onOpenTerminal }: { client: Client; onHome: () => void; onBack: () => void; onOpenTerminal: (terminal: string) => void }) {
  const { screen, state } = useScreen(() => openTools(client), [client]);
  const [editor, setEditor] = useState<ToolLoginView | "new">();
  const [confirm, setConfirm] = useState<{ login: ToolLoginView; action: "tool.switch_off" | "tool.delete" }>();
  const signIn = async (login: ToolLoginView, method: "device" | "token") => {
    const answer = await screen?.write("tool.sign_in", { login: login.id, method });
    if (answer?.ok) onOpenTerminal(answer.value.terminal);
  };
  const logins = state?.logins;
  const projects = state?.projects;
  const busy = state?.busy ?? false;

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <button type="button" className="btn" onClick={onBack}>
            Agents
          </button>
          <span>/ Tools</span>
        </>
      }
    >
      <div className="space-y-5">
        <h1 className="text-2xl font-bold">Tools</h1>
        <h2 className="text-lg font-semibold">gh · GitHub CLI</h2>
        <p>A step can do everything this login can do. Use a bot account or a narrow token to limit what it can do.</p>
        <p>
          After turning off or deleting a login, revoke its credential at GitHub.{" "}
          <a href={GH.revoke[0]} className="underline" target="_blank" rel="noreferrer">
            Authorized applications
          </a>
          {" · "}
          <a href={GH.revoke[1]} className="underline" target="_blank" rel="noreferrer">
            Personal access tokens
          </a>
        </p>
        {state?.problems.length ? <ProblemsList problems={state.problems} /> : null}
        {projects?.is === "failed" ? <ProblemsList problems={projects.problems} /> : null}
        {editor && screen && projects?.is === "ready" ? (
          <LoginForm
            key={editor === "new" ? "new" : editor.id}
            login={editor === "new" ? undefined : editor}
            projects={projects.value}
            screen={screen}
            busy={busy}
            close={() => setEditor(undefined)}
          />
        ) : (
          <button type="button" className="btn btn-primary min-h-[44px]" disabled={busy || projects?.is !== "ready"} onClick={() => setEditor("new")}>
            Add login
          </button>
        )}
        {confirm ? (
          <section role="alertdialog" aria-label="Confirm login removal" className="card p-4 space-y-2">
            <p>
              {confirm.action === "tool.delete" ? "Delete" : "Turn off"} {showHiddenChars(confirm.login.name)}? Steps using it will stop.
            </p>
            <button
              type="button"
              className="btn btn-danger min-h-[44px]"
              disabled={busy}
              onClick={async () => {
                const result = await screen?.write(confirm.action, { login: confirm.login.id });
                if (result?.ok) {
                  if (editor !== "new" && editor?.id === confirm.login.id) setEditor(undefined);
                  setConfirm(undefined);
                }
              }}
            >
              {confirm.action === "tool.delete" ? "Delete login" : "Turn off login"}
            </button>{" "}
            <button type="button" className="btn min-h-[44px]" onClick={() => setConfirm(undefined)}>
              Cancel
            </button>
          </section>
        ) : null}
        {logins?.is === "failed" ? (
          <ProblemsList problems={logins.problems} />
        ) : logins?.is === "ready" ? (
          logins.value.map((login) => (
            <section key={login.id} aria-label={login.name} className="card p-4 space-y-3">
              <h3 className="font-semibold">{showHiddenChars(login.name)}</h3>
              <p>
                {login.account ? showHiddenChars(login.account) : "No account"} · {login.checking ? "Checking…" : login.ready ? "Ready" : "Signed out"}
              </p>
              {login.problem ? <p role="status">{showHiddenChars(login.problem)}</p> : null}
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn min-h-[44px]" disabled={busy || login.checking} onClick={() => void signIn(login, "device")}>
                  {login.ready ? "Sign in again" : "Sign in"}
                </button>
                <button type="button" className="btn min-h-[44px]" disabled={busy || login.checking} onClick={() => void signIn(login, "token")}>
                  Paste a token
                </button>
                <button type="button" className="btn min-h-[44px]" disabled={busy || login.checking || !login.ready} onClick={() => void screen?.write("tool.test", { login: login.id })}>
                  Test login
                </button>
                <button type="button" className="btn min-h-[44px]" disabled={busy || projects?.is !== "ready"} onClick={() => setEditor(login)}>
                  Edit access
                </button>
                <button type="button" className="btn min-h-[44px]" disabled={busy} onClick={() => setConfirm({ login, action: "tool.switch_off" })}>
                  Turn off
                </button>
                <button type="button" className="btn min-h-[44px]" disabled={busy} onClick={() => setConfirm({ login, action: "tool.delete" })}>
                  Delete
                </button>
              </div>
              {login.otherAccount ? (
                <div className="space-y-2">
                  <p>Signed in as {showHiddenChars(login.otherAccount.account)}. Use this account for future steps?</p>
                  {[true, false].map((accept) => (
                    <button
                      key={String(accept)}
                      type="button"
                      className="btn min-h-[44px]"
                      disabled={busy}
                      onClick={() => {
                        if (login.otherAccount) void screen?.write("tool.accept", { login: login.id, candidate: login.otherAccount.candidate, accept });
                      }}
                    >
                      {accept ? "Use this account" : "Keep old account"}
                    </button>
                  ))}
                </div>
              ) : null}
            </section>
          ))
        ) : (
          <p>Loading logins…</p>
        )}
      </div>
    </PageShell>
  );
}
