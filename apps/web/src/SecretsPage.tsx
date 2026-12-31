import type { ConnectionView, SecretView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { useCallback, useEffect, useRef, useState } from "react";
import { PageShell, ProblemsList } from "./components";

export function SecretsPage({
  client,
  onHome,
  prepare,
}: {
  client: Client;
  onHome: () => void;
  prepare?: {
    name: string;
    project: string;
    connectionName?: string;
    connection?: string;
    kind?: "github" | "gitlab";
    deleteSecret?: string;
    deleteConnection?: string;
  };
}) {
  const [items, setItems] = useState<SecretView[]>([]);
  const [connections, setConnections] = useState<ConnectionView[]>([]);
  const [projects, setProjects] = useState<{ id: c.ProjectId; name: string }[]>([]);
  const [name, setName] = useState(prepare?.name ?? "");
  const [project, setProject] = useState(prepare?.project ?? "");
  const [value, setValue] = useState("");
  const [connectionName, setConnectionName] = useState(prepare?.connectionName ?? "");
  const [connectionKind, setConnectionKind] = useState<"github" | "gitlab">(
    prepare?.kind ?? "github",
  );
  const [address, setAddress] = useState(
    prepare?.connection
      ? ""
      : prepare?.kind === "gitlab"
        ? "https://gitlab.com"
        : "https://github.com",
  );
  const pendingConnection = useRef(prepare?.connection);
  const [loadingConnection, setLoadingConnection] = useState(!!prepare?.connection);
  const [token, setToken] = useState("");
  const [connectionId, setConnectionId] = useState<string | undefined>(prepare?.connection);
  const [confirmConnection, setConfirmConnection] = useState<
    { row: ConnectionView; action: "off" | "delete" } | undefined
  >();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<
    { row: SecretView; action: "off" | "delete" } | undefined
  >();
  const [problems, setProblems] = useState<c.Problem[]>([]);
  const [notice, setNotice] = useState("");
  const [replaceSecret, setReplaceSecret] = useState(false);
  const [replaceConnection, setReplaceConnection] = useState(false);
  const load = useCallback(async () => {
    const [secrets, foundProjects, foundConnections] = await Promise.all([
      client.call("secret.list", {}),
      client.call("project.list", {}),
      client.call("connection.list", {}),
    ]);
    if (secrets.ok) setItems(secrets.value);
    else setProblems(secrets.problems);
    if (foundProjects.ok) setProjects(foundProjects.value.map(({ id, name }) => ({ id, name })));
    if (foundConnections.ok) {
      setConnections(foundConnections.value);
      if (pendingConnection.current) {
        const row = foundConnections.value.find(({ id }) => id === pendingConnection.current);
        pendingConnection.current = undefined;
        if (row) {
          setConnectionName(row.name);
          setConnectionKind(row.kind === "gitlab" ? "gitlab" : "github");
          setAddress(row.address ?? "");
          setLoadingConnection(false);
        } else setProblems([{ code: "not_found", text: "This connection no longer exists." }]);
      }
    }
  }, [client]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const secret = items.find(({ id }) => id === prepare?.deleteSecret);
    const connection = connections.find(({ id }) => id === prepare?.deleteConnection);
    if (secret) setConfirm({ row: secret, action: "delete" });
    if (connection) setConfirmConnection({ row: connection, action: "delete" });
  }, [items, connections, prepare?.deleteSecret, prepare?.deleteConnection]);
  useEffect(() => {
    if (confirm || confirmConnection || replaceSecret || replaceConnection || problems.length) {
      const target =
        document.querySelector<HTMLElement>("[role='alertdialog']") ??
        document.querySelector<HTMLElement>("[role='alert']");
      if (target) target.tabIndex = -1;
      target?.focus();
      target?.scrollIntoView({ block: "center" });
    }
  }, [confirm, confirmConnection, replaceSecret, replaceConnection, problems]);

  const save = async (approved = false) => {
    if (busy) return;
    if (!approved && items.some((item) => item.name === name && (item.project ?? "") === project)) {
      setReplaceSecret(true);
      return;
    }
    setReplaceSecret(false);
    setBusy(true);
    setProblems([]);
    setNotice("");
    try {
      const result = await client.call("secret.save", {
        name,
        value,
        ...(project && { project: project as c.ProjectId }),
      });
      if (result.ok) {
        setValue("");
        setName("");
        setProject("");
        setNotice("Secret saved.");
        await load();
      } else setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  };

  const act = async (row: SecretView, action: "off" | "delete" | "on") => {
    setBusy(true);
    setProblems([]);
    try {
      const result =
        action === "delete"
          ? await client.call("secret.delete", { id: row.id })
          : await client.call("secret.switch", { id: row.id, on: action === "on" });
      if (result.ok) {
        setConfirm(undefined);
        await load();
      } else setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  };

  const saveConnection = async (approved = false) => {
    if (busy || loadingConnection) return;
    if (!approved && connections.some((row) => row.name === connectionName)) {
      setReplaceConnection(true);
      return;
    }
    setReplaceConnection(false);
    setBusy(true);
    setProblems([]);
    try {
      const result = await client.call("connection.save", {
        ...(connectionId && { id: connectionId }),
        name: connectionName,
        kind: connectionKind,
        settings: { address, token },
      });
      if (result.ok) {
        setToken("");
        setConnectionName("");
        setConnectionId(undefined);
        setNotice("Connection saved.");
        await load();
      } else setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  };

  const actConnection = async (row: ConnectionView, action: "off" | "delete" | "on" | "test") => {
    setBusy(true);
    setProblems([]);
    try {
      const result =
        action === "delete"
          ? await client.call("connection.delete", { id: row.id })
          : action === "test"
            ? await client.call("connection.test", { id: row.id })
            : await client.call("connection.switch", { id: row.id, on: action === "on" });
      if (result.ok) {
        setConfirmConnection(undefined);
        await load();
      } else setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  };

  const projectName = (id?: c.ProjectId) =>
    id ? showHiddenChars(projects.find((item) => item.id === id)?.name ?? id) : "Every project";

  const pipelineNames = (row: SecretView) =>
    row.usedBy.length
      ? row.usedBy.map(({ name }) => showHiddenChars(name)).join(", ")
      : "No pipelines";

  const fallsBack = (row: SecretView) =>
    row.project && items.some((item) => !item.project && item.name === row.name && item.on);

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <span className="font-semibold">Connections and secrets</span>
        </>
      }
      right={
        <button type="button" className="btn text-sm min-h-11" onClick={onHome}>
          Projects
        </button>
      }
    >
      <div className="flex flex-col gap-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Connections and secrets</h1>
          <p className="text-sm mt-1" style={{ color: "var(--muted)" }}>
            Values are shown only while you type them.
          </p>
        </div>
        <ProblemsList problems={problems} />
        {confirmConnection ? (
          <div
            role="alertdialog"
            tabIndex={-1}
            aria-label={`Confirm ${confirmConnection.action} connection`}
            className="card p-4 flex flex-col gap-3"
          >
            <p className="text-sm">
              {confirmConnection.action === "delete" ? "Delete" : "Switch off"}{" "}
              {showHiddenChars(confirmConnection.row.name)}? Used by:{" "}
              {confirmConnection.row.usedBy.map(({ name }) => showHiddenChars(name)).join(", ") ||
                "No pipelines"}
              . Checks using it will stop.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn btn-danger min-h-11"
                disabled={busy}
                onClick={() => void actConnection(confirmConnection.row, confirmConnection.action)}
              >
                Confirm
              </button>
              <button
                type="button"
                className="btn min-h-11"
                onClick={() => setConfirmConnection(undefined)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
        {replaceConnection ? (
          <div
            role="alertdialog"
            tabIndex={-1}
            aria-label="Confirm replacing connection"
            className="card p-4 flex flex-col gap-3"
          >
            <p className="text-sm">
              Replace {showHiddenChars(connectionName)}? New repository checks will use the new
              token.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn btn-danger min-h-11"
                onClick={() => void saveConnection(true)}
              >
                Replace connection
              </button>
              <button
                type="button"
                className="btn min-h-11"
                onClick={() => setReplaceConnection(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
        <section aria-label="Saved connections" className="flex flex-col gap-3">
          <h2 className="font-semibold">Connections</h2>
          {connections.length ? (
            connections.map((row) => (
              <div key={row.id} className="card p-4 flex flex-col gap-3">
                <div>
                  <h3 className="font-semibold break-all">{showHiddenChars(row.name)}</h3>
                  <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
                    {row.kind === "gitlab" ? "GitLab" : "GitHub"} · {row.on ? "On" : "Off"} ·{" "}
                    {row.state}
                    {row.account ? ` · ${showHiddenChars(row.account)}` : ""} · Used by:{" "}
                    {row.usedBy.map(({ name }) => showHiddenChars(name)).join(", ") ||
                      "No pipelines"}
                  </p>
                  {row.problem ? <p className="text-sm mt-1 break-words">{row.problem}</p> : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn min-h-11"
                    onClick={() => {
                      pendingConnection.current = undefined;
                      setLoadingConnection(false);
                      setConnectionId(row.id);
                      setConnectionName(row.name);
                      setConnectionKind(row.kind === "gitlab" ? "gitlab" : "github");
                      setAddress(row.address ?? "");
                      setToken("");
                      document.getElementById("connection-token")?.focus();
                    }}
                  >
                    Replace token
                  </button>
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={busy}
                    onClick={() => void actConnection(row, "test")}
                  >
                    Test
                  </button>
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={busy}
                    onClick={() =>
                      row.on
                        ? setConfirmConnection({ row, action: "off" })
                        : void actConnection(row, "on")
                    }
                  >
                    {row.on ? "Switch off" : "Switch on"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger min-h-11"
                    onClick={() => setConfirmConnection({ row, action: "delete" })}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))
          ) : (
            <p className="text-sm">No connections saved yet.</p>
          )}
        </section>
        <form
          className="card p-4 flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void saveConnection();
          }}
          autoComplete="off"
        >
          <h2 className="font-semibold">Add or replace a connection</h2>
          {notice === "Connection saved." ? (
            <p role="status" className="text-sm">
              {notice}
            </p>
          ) : null}
          <label htmlFor="connection-name" className="text-sm">
            Name
          </label>
          <input
            id="connection-name"
            className="input min-h-11"
            value={connectionName}
            onChange={(event) => {
              setConnectionName(event.target.value);
              if (
                connectionId &&
                connections.find((row) => row.id === connectionId)?.name !== event.target.value
              )
                setConnectionId(undefined);
            }}
            required
          />
          <label htmlFor="connection-kind" className="text-sm">
            Provider
          </label>
          <select
            id="connection-kind"
            className="input min-h-11"
            value={connectionKind}
            onChange={(event) => {
              const kind = event.target.value === "gitlab" ? "gitlab" : "github";
              setConnectionKind(kind);
              setAddress(kind === "github" ? "https://github.com" : "https://gitlab.com");
            }}
          >
            <option value="github">GitHub</option>
            <option value="gitlab">GitLab</option>
          </select>
          <label htmlFor="connection-address" className="text-sm">
            HTTPS address
          </label>
          <input
            id="connection-address"
            className="input min-h-11"
            type="url"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            required
          />
          <label htmlFor="connection-token" className="text-sm">
            Token
          </label>
          <input
            id="connection-token"
            className="input min-h-11"
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            autoComplete="new-password"
            required
          />
          <button
            type="submit"
            className="btn btn-primary min-h-11 self-start"
            disabled={busy || loadingConnection}
          >
            Save connection
          </button>
          {connectionId ? (
            <button
              type="button"
              className="btn min-h-11 self-start"
              onClick={() => {
                pendingConnection.current = undefined;
                setLoadingConnection(false);
                setConnectionId(undefined);
                setConnectionName("");
                setToken("");
              }}
            >
              Cancel replacement
            </button>
          ) : null}
        </form>
        {confirm ? (
          <div
            role="alertdialog"
            tabIndex={-1}
            aria-label={`Confirm ${confirm.action} secret`}
            className="card p-4 flex flex-col gap-3"
          >
            <p className="text-sm">
              {confirm.action === "delete" ? "Delete" : "Switch off"}{" "}
              {showHiddenChars(confirm.row.name)}? Used by: {pipelineNames(confirm.row)}. Running
              steps that have it will stop.
              {confirm.action === "delete" && fallsBack(confirm.row)
                ? ` ${pipelineNames(confirm.row)} will use the installation secret of the same name.`
                : ""}
              {confirm.action === "delete"
                ? " Runs from the last 14 days keep an encrypted copy, only to hide the value in logs."
                : ""}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn btn-danger min-h-11"
                disabled={busy}
                onClick={() => void act(confirm.row, confirm.action)}
              >
                {confirm.action === "delete" ? "Delete secret" : "Switch off"}
              </button>
              <button type="button" className="btn min-h-11" onClick={() => setConfirm(undefined)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}
        {replaceSecret ? (
          <div
            role="alertdialog"
            tabIndex={-1}
            aria-label="Confirm replacing secret"
            className="card p-4 flex flex-col gap-3"
          >
            <p className="text-sm">
              Replace {showHiddenChars(name)}? The saved value will change for new steps.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn btn-danger min-h-11"
                onClick={() => void save(true)}
              >
                Replace secret
              </button>
              <button
                type="button"
                className="btn min-h-11"
                onClick={() => setReplaceSecret(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
        <section aria-label="Saved secrets" className="flex flex-col gap-3">
          <h2 className="font-semibold">Secrets</h2>
          {items.length ? (
            items.map((row) => (
              <div key={row.id} className="card p-4 flex flex-col gap-3">
                <div>
                  <h3 className="font-semibold break-all">{showHiddenChars(row.name)}</h3>
                  <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
                    {projectName(row.project)} · Version {row.version} · {row.on ? "On" : "Off"} ·
                    Used by: {pipelineNames(row)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn min-h-11"
                    onClick={() => {
                      setName(row.name);
                      setProject(row.project ?? "");
                      setValue("");
                      document.getElementById("secret-value")?.focus();
                    }}
                  >
                    Replace
                  </button>
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={busy}
                    onClick={() =>
                      row.on ? setConfirm({ row, action: "off" }) : void act(row, "on")
                    }
                  >
                    {row.on ? "Switch off" : "Switch on"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger min-h-11"
                    onClick={() => setConfirm({ row, action: "delete" })}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))
          ) : (
            <p className="text-sm">No secrets saved yet.</p>
          )}
        </section>
        <form
          className="card p-4 flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          autoComplete="off"
        >
          <h2 className="font-semibold">Add or replace a secret</h2>
          {notice === "Secret saved." ? (
            <p role="status" className="text-sm">
              {notice}
            </p>
          ) : null}
          <label htmlFor="secret-name" className="text-sm">
            Environment variable name
          </label>
          <input
            id="secret-name"
            className="input min-h-11"
            value={name}
            onChange={(event) => setName(event.target.value.toUpperCase())}
            autoComplete="off"
            placeholder="API_TOKEN"
            required
          />
          <label htmlFor="secret-project" className="text-sm">
            Available to
          </label>
          <select
            id="secret-project"
            className="input min-h-11"
            value={project}
            onChange={(event) => setProject(event.target.value)}
          >
            <option value="">Every project</option>
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {showHiddenChars(item.name)}
              </option>
            ))}
          </select>
          <label htmlFor="secret-value" className="text-sm">
            Value
          </label>
          <textarea
            id="secret-value"
            className="input min-h-24"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            required
          />
          <button className="btn btn-primary min-h-11 self-start" type="submit" disabled={busy}>
            Save secret
          </button>
        </form>
      </div>
    </PageShell>
  );
}
