import type { KeyView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { useWatch } from "./useScreen";

function formatLastUsed(time?: c.Time): string {
  if (time === undefined) return "Never used";
  return `Last used ${new Date(time).toLocaleString()}`;
}

export function KeysPage({ client, onHome }: { client: Client; onHome: () => void }) {
  const [keys, setKeys] = useState<{ is: "loading" } | { is: "failed"; problems: c.Problem[] } | { is: "ready"; value: KeyView[] }>({ is: "loading" });
  const projects = useWatch(() => client.watch("project.list", {}), [client]);
  const [name, setName] = useState("");
  const [may, setMay] = useState<"read" | "read_and_run">("read");
  const [scope, setScope] = useState<"all" | "chosen">("all");
  const [chosen, setChosen] = useState<c.ProjectId[]>([]);
  const [creating, setCreating] = useState(false);
  const [createdKey, setCreatedKey] = useState<{ key: string; name: string } | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<KeyView | undefined>(undefined);
  const [busyRevoke, setBusyRevoke] = useState(false);
  const [problems, setProblems] = useState<c.Problem[]>([]);

  const loadKeys = useCallback(async () => {
    const result = await client.call("person.keys", {});
    if (result.ok) setKeys({ is: "ready", value: result.value });
    else setKeys({ is: "failed", problems: result.problems });
  }, [client]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const projectList = projects.is === "ready" ? projects.value : [];
  const projectName = (id: c.ProjectId) => {
    const found = projectList.find((p) => p.id === id);
    return found ? showHiddenChars(found.name) : id;
  };

  const toggleProject = (id: c.ProjectId) => {
    setChosen((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const makeKey = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || creating) return;
    if (scope === "chosen" && chosen.length === 0) {
      setProblems([{ code: "invalid", text: "Choose at least one project or all projects." }]);
      return;
    }
    setCreating(true);
    setProblems([]);
    setCreatedKey(undefined);
    setCopied(false);
    try {
      const result = await client.call("person.make_key", {
        name: trimmed,
        may,
        projects: scope === "all" ? "all" : chosen,
      });
      if (result.ok) {
        setCreatedKey({ key: result.value.key, name: result.value.view.name });
        setName("");
        setChosen([]);
        await loadKeys();
      } else {
        setProblems(result.problems);
      }
    } finally {
      setCreating(false);
    }
  };

  const copyKey = async () => {
    if (!createdKey) return;
    try {
      await navigator.clipboard.writeText(createdKey.key);
      setCopied(true);
    } catch {
      setProblems([{ code: "unavailable", text: "Could not copy automatically. Select the key and copy it." }]);
    }
  };

  const confirmRevoke = async () => {
    if (!revoking || busyRevoke) return;
    setBusyRevoke(true);
    setProblems([]);
    try {
      const result = await client.call("person.revoke_key", { id: revoking.id });
      if (result.ok) {
        setRevoking(undefined);
        await loadKeys();
      } else setProblems(result.problems);
    } finally {
      setBusyRevoke(false);
    }
  };

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <span className="font-semibold" style={{ color: "var(--ink)" }}>
            Keys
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
        <div>
          <h1 className="text-2xl font-bold tracking-tight m-0">Keys</h1>
          <p className="text-sm m-0 mt-0.5" style={{ color: "var(--muted)" }}>
            Create limited keys for the command line. A key can never approve, permit, answer, change settings, or read a secret.
          </p>
        </div>

        <ProblemsList problems={problems} />

        {createdKey ? (
          <section aria-label="New key" className="rounded-lg border p-4 space-y-3" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
            <div>
              <p className="text-sm font-semibold m-0">Copy this key now. It is shown only once.</p>
              <p className="text-xs m-0 mt-0.5">{showHiddenChars(createdKey.name)}</p>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input type="text" readOnly aria-label="Generated API key" value={createdKey.key} className="input font-mono text-sm flex-1 min-h-[44px]" onFocus={(e) => e.currentTarget.select()} />
              <button type="button" className="btn btn-primary min-h-[44px] shrink-0" onClick={() => void copyKey()}>
                {copied ? "Copied" : "Copy key"}
              </button>
              <button type="button" className="btn min-h-[44px] shrink-0" onClick={() => setCreatedKey(undefined)}>
                Done
              </button>
            </div>
          </section>
        ) : null}

        {revoking ? (
          <div role="alertdialog" aria-label="Confirm revoke key" className="rounded-lg border p-4 space-y-3" style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)" }}>
            <p className="text-sm font-semibold m-0" style={{ color: "var(--bad)" }}>
              Revoke &ldquo;{showHiddenChars(revoking.name)}&rdquo;? It stops working immediately, including any open live watch.
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn btn-danger min-h-[44px]" onClick={() => void confirmRevoke()} disabled={busyRevoke}>
                {busyRevoke ? "Revoking..." : "Yes, revoke key"}
              </button>
              <button type="button" className="btn min-h-[44px]" onClick={() => setRevoking(undefined)} disabled={busyRevoke}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        <form onSubmit={makeKey} className="card p-4 space-y-4">
          <h2 className="text-base font-semibold m-0">Make a key</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="key-name" className="text-sm font-medium">
                Name
              </label>
              <input id="key-name" type="text" className="input w-full min-h-[44px]" placeholder="For example: Laptop" value={name} onChange={(e) => setName(e.target.value)} disabled={creating} />
            </div>
            <div className="space-y-1">
              <label htmlFor="key-may" className="text-sm font-medium">
                May
              </label>
              <select id="key-may" className="input w-full min-h-[44px]" value={may} onChange={(e) => setMay(e.target.value === "read_and_run" ? "read_and_run" : "read")} disabled={creating}>
                <option value="read">Read only</option>
                <option value="read_and_run">Read and run</option>
              </select>
            </div>
          </div>

          <fieldset className="space-y-2 border-0 p-0 m-0">
            <legend className="text-sm font-medium mb-1">Projects</legend>
            <div className="flex flex-wrap gap-4">
              <label className="inline-flex items-center gap-2 text-sm min-h-[44px] cursor-pointer">
                <input type="radio" name="key-scope" checked={scope === "all"} onChange={() => setScope("all")} disabled={creating} />
                All projects
              </label>
              <label className="inline-flex items-center gap-2 text-sm min-h-[44px] cursor-pointer">
                <input type="radio" name="key-scope" checked={scope === "chosen"} onChange={() => setScope("chosen")} disabled={creating} />
                Chosen projects
              </label>
            </div>
            {scope === "chosen" ? (
              projectList.length === 0 ? (
                <p className="text-xs m-0" style={{ color: "var(--muted)" }}>
                  No projects available yet.
                </p>
              ) : (
                <div className="flex flex-wrap gap-2 pt-1">
                  {projectList.map((project) => (
                    <label key={project.id} className="inline-flex items-center gap-2 text-sm border rounded-lg px-3 min-h-[44px] cursor-pointer" style={{ borderColor: "var(--line)" }}>
                      <input type="checkbox" checked={chosen.includes(project.id)} onChange={() => toggleProject(project.id)} disabled={creating} />
                      <span>{showHiddenChars(project.name)}</span>
                    </label>
                  ))}
                </div>
              )
            ) : null}
          </fieldset>

          <div>
            <button type="submit" className="btn btn-primary min-h-[44px]" disabled={creating || !name.trim()}>
              {creating ? "Making key..." : "Make key"}
            </button>
          </div>
        </form>

        <section className="space-y-3" aria-label="Existing keys">
          <h2 className="text-base font-semibold m-0">Your keys</h2>
          {keys.is === "loading" ? (
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Loading keys...
            </p>
          ) : keys.is === "failed" ? (
            <ProblemsList problems={keys.problems} title="Could not load keys" />
          ) : keys.value.length === 0 ? (
            <div className="card p-6 text-center space-y-1">
              <p className="font-semibold m-0">No keys yet</p>
              <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
                Make a key above to sign in with the command line.
              </p>
            </div>
          ) : (
            <ul className="space-y-2 list-none p-0 m-0">
              {keys.value.map((key) => (
                <li key={key.id} className="card p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="font-semibold text-base break-words">{showHiddenChars(key.name)}</div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" style={{ color: "var(--muted)" }}>
                      <span>{key.may === "read_and_run" ? "Read and run" : "Read only"}</span>
                      <span>{key.projects === "all" ? "All projects" : key.projects.map(projectName).join(", ")}</span>
                      <span>{formatLastUsed(key.lastUsed)}</span>
                    </div>
                  </div>
                  <button type="button" className="btn btn-danger min-h-[44px] shrink-0" aria-label={`Revoke ${showHiddenChars(key.name)}`} onClick={() => setRevoking(key)}>
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </PageShell>
  );
}
