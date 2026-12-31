import type { ProjectView, ToolLoginView } from "@runvo/api";
import type { Client } from "@runvo/client";
import {
  builtInTool,
  GH,
  isBuiltInTool,
  type ProjectId,
  type SavedTool,
  TOOLS,
  type ToolName,
  toolLabel,
} from "@runvo/core";
import { openTools, showHiddenChars } from "@runvo/screens";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Badge, PageShell, ProblemsList } from "./components";
import { ToolDefinitionForm } from "./ToolDefinitionForm";
import { useScreen } from "./useScreen";

type Screen = ReturnType<typeof openTools>;

function LoginForm({
  tool,
  login,
  projects,
  screen,
  busy,
  close,
}: {
  tool: ToolName;
  login?: ToolLoginView;
  projects: ProjectView[];
  screen: Screen;
  busy: boolean;
  close: () => void;
}) {
  const [host, setHost] = useState(login?.host ?? TOOLS.glab.host);
  const [name, setName] = useState(login?.name ?? "");
  const current = (ids?: ProjectId[]) =>
    ids?.filter((id) => projects.some((project) => project.id === id)) ?? [];
  const [allowed, setAllowed] = useState<ProjectId[]>(current(login?.projects));
  const [defaults, setDefaults] = useState<ProjectId[]>(current(login?.defaults));
  const toggle = (ids: ProjectId[], id: ProjectId, on: boolean) =>
    on ? [...ids, id] : ids.filter((item) => item !== id);
  return (
    <form
      className="card p-4 space-y-4"
      onSubmit={async (event) => {
        event.preventDefault();
        const result = await screen.write("tool.save", {
          login: login?.id,
          ...(login ? {} : { tool, ...(tool === "glab" && { host }) }),
          name,
          projects: allowed,
          defaults,
        });
        if (result.ok) close();
      }}
    >
      <label className="block space-y-1">
        <span className="text-sm font-semibold">Login name</span>
        <input
          className="input block"
          required
          maxLength={64}
          pattern={String.raw`[a-zA-Z0-9][a-zA-Z0-9_\-]{0,63}`}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {tool === "glab" && !login ? (
        <label className="block space-y-1">
          <span className="text-sm font-semibold">GitLab host</span>
          <input
            className="input block"
            required
            maxLength={259}
            value={host}
            onChange={(event) => setHost(event.target.value)}
          />
        </label>
      ) : null}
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
                onChange={(event) =>
                  setDefaults(toggle(defaults, project.id, event.target.checked))
                }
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

export function ToolsPage({
  client,
  onHome,
  onBack,
  onOpenTerminal,
  pending,
}: {
  client: Client;
  onHome: () => void;
  onBack: () => void;
  onOpenTerminal: (terminal: string, tool: ToolName) => void;
  pending?: { tool: ToolName; ticket: import("@runvo/core").ExecutionId };
}) {
  const { screen, state } = useScreen(() => openTools(client), [client]);
  const [definitionForm, setDefinitionForm] = useState<SavedTool | "new">();
  const [checked, setChecked] = useState<{
    tool: SavedTool;
    ticket: NonNullable<typeof pending>["ticket"];
  }>();
  const [checkProblem, setCheckProblem] = useState("");
  const ticket = pending?.ticket;
  const pendingTool = pending?.tool;
  useEffect(() => {
    if (!ticket || !pendingTool) return;
    let active = true;
    void client
      .call("tool.definitions", { pending: { tool: pendingTool, ticket } })
      .then((result) => {
        if (!active) return;
        if (result.ok && result.value[0]) setChecked({ tool: result.value[0], ticket });
        else setCheckProblem("This image check expired. Check the image again.");
      });
    return () => {
      active = false;
    };
  }, [client, ticket, pendingTool]);
  const [removeTool, setRemoveTool] = useState<string>();
  const [editor, setEditor] = useState<ToolLoginView | { tool: ToolName }>();
  const [confirm, setConfirm] = useState<{
    login: ToolLoginView;
    action: "tool.switch_off" | "tool.delete";
  }>();
  const signIn = async (login: ToolLoginView, method: "device" | "token") => {
    const answer = await screen?.write("tool.sign_in", { login: login.id, method });
    if (answer?.ok) onOpenTerminal(answer.value.terminal, login.tool);
  };
  const logins = state?.logins;
  const projects = state?.projects;
  const definitions = state?.definitions;
  const defined = definitions?.is === "ready" ? definitions.value : [];
  const busy = state?.busy ?? false;
  const namesOf = (ids: ProjectId[]) =>
    (projects?.is === "ready"
      ? projects.value.filter(({ id }) => ids.includes(id)).map(({ name }) => showHiddenChars(name))
      : []
    ).join(", ") || "a deleted project";

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" onClick={onBack} className="cursor-pointer hover:underline">
            Agents
          </button>
          <span>/</span>
          <span className="font-semibold" style={{ color: "var(--ink)" }}>
            Tools
          </span>
        </>
      }
    >
      <div className="space-y-5">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Tools</h1>
          <p className="text-sm mt-0.5" style={{ color: "var(--muted)" }}>
            Programs that steps may use with your sign-in.
          </p>
        </div>
        <p className="text-sm">
          A step can do everything its login can do. Use a bot account or a narrow token to limit
          what it can do.
        </p>
        <p className="text-sm">
          A custom tool image runs programs supplied by somebody else. Runvo keeps the whole login
          folder and can't recognise what a custom tool writes. Project footers and shared-account
          rules apply to gh and glab.
        </p>
        <p className="text-sm">
          For a tool that only needs a key, use a{" "}
          <Link className="underline" to="/connections-and-secrets">
            secret
          </Link>
          .
        </p>
        {checkProblem && <p role="alert">{checkProblem}</p>}
        {checked && screen ? (
          <ToolDefinitionForm
            key={checked.ticket}
            current={checked.tool}
            initialCheck={{
              ticket: checked.ticket,
              digest: checked.tool.digest,
              previous: defined.find(({ id }) => id === checked.tool.id)?.digest,
            }}
            screen={screen}
            busy={busy}
            close={() => setChecked(undefined)}
          />
        ) : definitionForm && screen ? (
          <ToolDefinitionForm
            key={definitionForm === "new" ? "new" : `tool:${definitionForm.id}`}
            current={definitionForm === "new" ? undefined : definitionForm}
            screen={screen}
            busy={busy}
            close={() => setDefinitionForm(undefined)}
          />
        ) : (
          <button
            type="button"
            className="btn btn-primary min-h-[44px]"
            disabled={busy}
            onClick={() => setDefinitionForm("new")}
          >
            Add a tool
          </button>
        )}
        {definitions?.is === "failed" ? <ProblemsList problems={definitions.problems} /> : null}
        {state?.problems.length ? <ProblemsList problems={state.problems} /> : null}
        {projects?.is === "failed" ? <ProblemsList problems={projects.problems} /> : null}
        {projects?.is === "ready" &&
          projects.value
            .filter(({ footerHint }) => footerHint)
            .map(({ id, name }) => (
              <div key={id} className="card p-4 flex flex-wrap gap-3 items-center">
                <Link
                  className="underline"
                  to="/projects/$projectId"
                  params={{ projectId: id }}
                  hash="footer"
                  onClick={() => void screen?.write("project.footer.dismiss", { project: id })}
                >
                  Set up a Runvo footer for {showHiddenChars(name)}
                </Link>
                <button
                  type="button"
                  className="btn min-h-[44px]"
                  disabled={busy}
                  onClick={() => void screen?.write("project.footer.dismiss", { project: id })}
                >
                  Dismiss
                </button>
              </div>
            ))}
        {confirm ? (
          <section
            role="alertdialog"
            aria-label="Confirm login removal"
            className="card p-4 space-y-2"
          >
            <p>
              {confirm.action === "tool.delete" ? "Delete" : "Turn off"}{" "}
              {toolLabel(confirm.login.tool)} login {showHiddenChars(confirm.login.name)}
              {confirm.login.host && ` on ${showHiddenChars(confirm.login.host)}`}? Steps using it
              will stop.
            </p>
            <button
              type="button"
              className="btn btn-danger min-h-[44px]"
              disabled={busy}
              onClick={async () => {
                const result = await screen?.write(confirm.action, { login: confirm.login.id });
                if (result?.ok) {
                  if (editor && "id" in editor && editor.id === confirm.login.id)
                    setEditor(undefined);
                  setConfirm(undefined);
                }
              }}
            >
              {confirm.action === "tool.delete" ? "Delete login" : "Turn off login"}
            </button>{" "}
            <button
              type="button"
              className="btn min-h-[44px]"
              onClick={() => setConfirm(undefined)}
            >
              Cancel
            </button>
          </section>
        ) : null}
        {logins?.is === "failed" ? <ProblemsList problems={logins.problems} /> : null}
        {[...builtInTool.options, ...defined.map(({ id }) => id)].map((tool) => {
          const definition = defined.find(({ id }) => id === tool);
          const loginAllowed = !definition || (definition.enabled && !!definition.login);
          return (
            <section key={tool} aria-label={tool} className="space-y-3">
              <h2 className="text-lg font-bold tracking-tight">
                {isBuiltInTool(tool) ? `${tool}, the ${toolLabel(tool)} CLI` : tool}
              </h2>
              {definition ? (
                <div className="card p-4 space-y-3 min-w-0">
                  <Badge tone={definition.enabled ? "good" : "quiet"}>
                    {definition.enabled ? "Ready" : "Switched off"}
                  </Badge>
                  <p className="text-sm break-all">{definition.image}</p>
                  <p className="text-sm break-all">
                    Approved digest <code>{definition.digest}</code>
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="btn min-h-[44px]"
                      disabled={busy}
                      onClick={() => setDefinitionForm(definition)}
                    >
                      Edit or check for a new image
                    </button>
                    <button
                      type="button"
                      className="btn min-h-[44px]"
                      disabled={busy}
                      onClick={() =>
                        void screen?.write("tool.enable", { tool, enabled: !definition.enabled })
                      }
                    >
                      {definition.enabled ? "Switch off tool" : "Switch on tool"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger min-h-[44px]"
                      disabled={busy}
                      onClick={() => setRemoveTool(tool)}
                    >
                      Delete tool
                    </button>
                  </div>
                  {removeTool === tool ? (
                    <div role="alertdialog" aria-label={`Delete ${tool}`} className="space-y-2">
                      <p>Delete {tool} and its logins?</p>
                      <button
                        type="button"
                        className="btn btn-danger min-h-[44px]"
                        disabled={busy}
                        onClick={async () => {
                          const result = await screen?.write("tool.remove", { tool });
                          if (result?.ok) {
                            setRemoveTool(undefined);
                            setDefinitionForm(undefined);
                          }
                        }}
                      >
                        Confirm delete tool
                      </button>{" "}
                      <button
                        type="button"
                        className="btn min-h-[44px]"
                        onClick={() => setRemoveTool(undefined)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {tool === "gh" ? (
                <p className="text-sm" style={{ color: "var(--muted)" }}>
                  After turning off or deleting a login, also revoke it at GitHub.{" "}
                  <a href={GH.revoke[0]} className="underline" target="_blank" rel="noreferrer">
                    Authorized applications
                  </a>
                  {" · "}
                  <a href={GH.revoke[1]} className="underline" target="_blank" rel="noreferrer">
                    Personal access tokens
                  </a>
                </p>
              ) : null}
              {editor?.tool === tool && screen && projects?.is === "ready" ? (
                <LoginForm
                  key={"id" in editor ? editor.id : tool}
                  tool={tool}
                  login={"id" in editor ? editor : undefined}
                  projects={projects.value}
                  screen={screen}
                  busy={busy}
                  close={() => setEditor(undefined)}
                />
              ) : loginAllowed ? (
                <button
                  type="button"
                  className="btn min-h-[44px]"
                  disabled={busy || projects?.is !== "ready"}
                  onClick={() => setEditor({ tool })}
                >
                  Add {tool} login
                </button>
              ) : null}
              {logins?.is === "ready" ? (
                logins.value
                  .filter((login) => login.tool === tool)
                  .map((login) => (
                    <section key={login.id} aria-label={login.name} className="card p-4 space-y-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-lg font-bold break-words">
                            {showHiddenChars(login.name)}
                          </h3>
                          <Badge tone={login.checking ? "busy" : login.ready ? "good" : "quiet"}>
                            {login.checking ? "Checking" : login.ready ? "Ready" : "Signed out"}
                          </Badge>
                        </div>
                        <div
                          className="facts flex flex-wrap items-center text-sm"
                          style={{ color: "var(--muted)" }}
                        >
                          {login.host ? <span>{login.host}</span> : null}
                          <span>
                            {login.account ? showHiddenChars(login.account) : "No account"}
                          </span>
                          <span>
                            {login.projects.length === 0
                              ? "no project may use it"
                              : `for ${namesOf(login.projects)}`}
                          </span>
                        </div>
                      </div>
                      {login.problem ? (
                        <p
                          role="status"
                          className="text-sm font-medium"
                          style={{ color: "var(--bad)" }}
                        >
                          {showHiddenChars(login.problem)}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap gap-2">
                        {tool !== "glab" ? (
                          <button
                            type="button"
                            className={`btn min-h-[44px] ${login.ready ? "" : "btn-primary"}`}
                            disabled={busy || login.checking || !loginAllowed}
                            onClick={() => void signIn(login, "device")}
                          >
                            {login.ready ? "Sign in again" : "Sign in"}
                          </button>
                        ) : null}
                        {isBuiltInTool(tool) ? (
                          <button
                            type="button"
                            className="btn min-h-[44px]"
                            disabled={busy || login.checking}
                            onClick={() => void signIn(login, "token")}
                          >
                            Paste a token
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn min-h-[44px]"
                          disabled={busy || login.checking || !login.ready || !loginAllowed}
                          onClick={() => void screen?.write("tool.test", { login: login.id })}
                        >
                          Test login
                        </button>
                        <button
                          type="button"
                          className="btn min-h-[44px]"
                          disabled={busy || projects?.is !== "ready"}
                          onClick={() => setEditor(login)}
                        >
                          Edit access
                        </button>
                        <button
                          type="button"
                          className="btn min-h-[44px]"
                          disabled={busy}
                          onClick={() => setConfirm({ login, action: "tool.switch_off" })}
                        >
                          Turn off
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger min-h-[44px]"
                          disabled={busy}
                          onClick={() => setConfirm({ login, action: "tool.delete" })}
                        >
                          Delete
                        </button>
                      </div>
                      {login.host ? (
                        <p className="text-sm" style={{ color: "var(--muted)" }}>
                          After turning off or deleting this login, revoke its token at{" "}
                          <a
                            href={`https://${login.host}/-/user_settings/personal_access_tokens`}
                            className="underline"
                            target="_blank"
                            rel="noreferrer"
                          >
                            {login.host}
                          </a>
                          .
                        </p>
                      ) : null}
                      {login.otherAccount ? (
                        <div
                          className="rounded-lg border p-3.5 space-y-2.5"
                          style={{
                            backgroundColor: "var(--asks-soft)",
                            borderColor: "var(--asks)",
                            color: "var(--asks-ink)",
                          }}
                        >
                          <p className="text-sm font-semibold">
                            Signed in as {showHiddenChars(login.otherAccount.account)}. Use this
                            account for future steps?
                          </p>
                          {[true, false].map((accept) => (
                            <button
                              key={String(accept)}
                              type="button"
                              className="btn min-h-[44px]"
                              disabled={busy}
                              onClick={() => {
                                if (login.otherAccount)
                                  void screen?.write("tool.accept", {
                                    login: login.id,
                                    candidate: login.otherAccount.candidate,
                                    accept,
                                  });
                              }}
                            >
                              {accept
                                ? "Use this account"
                                : login.ready
                                  ? "Keep old account"
                                  : "Discard sign-in"}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </section>
                  ))
              ) : logins?.is !== "failed" ? (
                <p>Loading logins…</p>
              ) : null}
            </section>
          );
        })}
      </div>
    </PageShell>
  );
}
