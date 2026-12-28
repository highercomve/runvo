import type { Client } from "@runvo/client";
import type { Memory, MemoryText, ProjectId, RunId } from "@runvo/core";
import { editableMemory, memoryScopes, openMemories, showHiddenChars } from "@runvo/screens";
import { PageShell, ProblemsList } from "./components";
import { useScreen, useWatch } from "./useScreen";

export function MemoryFields({ text, onChange }: { text: MemoryText; onChange: (text: MemoryText) => void }) {
  return (
    <div className="space-y-3">
      <label className="block">
        Title
        <input className="input block w-full" required maxLength={120} value={text.title} onChange={(e) => onChange({ ...text, title: e.target.value })} />
      </label>
      <label className="block">
        When it applies
        <input className="input block w-full" required maxLength={300} value={text.appliesWhen} onChange={(e) => onChange({ ...text, appliesWhen: e.target.value })} />
      </label>
      <label className="block">
        Memory
        <textarea className="input block w-full" required maxLength={4000} rows={5} value={text.body} onChange={(e) => onChange({ ...text, body: e.target.value })} />
      </label>
    </div>
  );
}

export function MemoryQuote({ memory }: { memory: MemoryText }) {
  return (
    <blockquote className="m-0 border-l-4 p-3 rounded bg-[var(--surface)] font-mono text-sm break-words whitespace-pre-wrap">
      <p>
        <strong>{showHiddenChars(memory.title)}</strong>
      </p>
      <p>Applies when {showHiddenChars(memory.appliesWhen)}</p>
      <p>{showHiddenChars(memory.body.replaceAll("\u001b", "[U+001B]"))}</p>
    </blockquote>
  );
}

export function MemoryOrigin({ memory, onRun }: { memory: Memory; onRun: (id: RunId) => void }) {
  const origin = memory.origin;
  return origin ? (
    <div className="flex flex-wrap gap-2 items-center text-sm">
      <button className="btn" type="button" onClick={() => onRun(origin.run)}>
        Run {origin.run}
      </button>
      <span>Step {showHiddenChars(origin.step)}</span>
    </div>
  ) : null;
}

export function MemoriesPage({ client, project, onHome, onBack, onRun }: { client: Client; project?: ProjectId; onHome: () => void; onBack: () => void; onRun: (id: RunId) => void }) {
  const { screen, state } = useScreen(() => openMemories(client, project), [client, project]);
  const projects = useWatch(() => client.watch("project.list", {}), [client]);
  if (!screen || !state) return null;
  const { next, picked, draft, remove, busy, problems, items: memories } = state;
  const scopes = draft && projects.is === "ready" ? memoryScopes(projects.value, draft) : [];

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" className="btn" onClick={onBack}>
            {project ? "Project" : "Agents"}
          </button>
          <span>/</span>
          <span>Memories</span>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex justify-between gap-2">
          <h1 className="text-2xl font-bold">{project ? "Memories" : "Global memories"}</h1>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={screen.add}>
            Add memory
          </button>
        </div>
        {problems.length ? <ProblemsList problems={problems} /> : null}
        {draft ? (
          <form
            className="card p-4 space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void screen.save(draft);
            }}
          >
            <h2 className="font-semibold">{draft.memory ? "Edit memory" : "Add memory"}</h2>
            <fieldset disabled={busy} className="space-y-3">
              <MemoryFields text={draft.text} onChange={(text) => screen.edit({ ...draft, text })} />
              <label className="block">
                Scope
                <select className="input block" value={draft.project ?? ""} onChange={(event) => screen.edit({ ...draft, project: scopes.find(({ id }) => id === event.target.value)?.id ?? null })}>
                  <option value="">Global</option>
                  {draft.project && !scopes.some(({ id }) => id === draft.project) ? <option value={draft.project}>Current project</option> : null}
                  {scopes.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {showHiddenChars(name)}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit" className="btn btn-primary">
                Save memory
              </button>{" "}
              <button type="button" className="btn" onClick={() => screen.edit(undefined)}>
                Cancel
              </button>
            </fieldset>
          </form>
        ) : null}
        {picked && !draft ? (
          <section className="card p-4 space-y-3" aria-label="Memory details">
            <h2 className="font-semibold">Memory details</h2>
            <MemoryQuote memory={picked} />
            <MemoryOrigin memory={picked} onRun={onRun} />
            {picked.state === "rejected" ? <p className="whitespace-pre-wrap break-words">Rejected{picked.reason ? ` · ${showHiddenChars(picked.reason)}` : ""}</p> : null}
            {picked.state === "in_use" ? (
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn" disabled={busy} onClick={() => screen.edit(editableMemory(picked))}>
                  Edit
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => screen.confirmRemove(true)}>
                  Remove
                </button>
              </div>
            ) : null}
            {remove ? (
              <div role="alertdialog" aria-label="Remove memory">
                <p>Remove this memory from future attempts?</p>
                <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void screen.retire(picked)}>
                  Remove memory
                </button>{" "}
                <button type="button" className="btn" disabled={busy} onClick={() => screen.confirmRemove(false)}>
                  Cancel
                </button>
              </div>
            ) : null}
            {picked.versions
              .filter(({ version }) => version !== picked.version)
              .map((version) => (
                <details key={version.version}>
                  <summary>Version {version.version}</summary>
                  <MemoryQuote memory={version} />
                  {picked.state === "in_use" ? (
                    <button type="button" className="btn" disabled={busy} onClick={() => void screen.save(editableMemory(picked), version.version)}>
                      Restore this version
                    </button>
                  ) : null}
                </details>
              ))}
          </section>
        ) : null}
        {memories.is === "loading" ? <p>Loading memories…</p> : null}
        {memories.is === "failed" ? <ProblemsList problems={memories.problems} /> : null}
        {memories.is === "ready" ? (
          <>
            {memories.value.items.map((memory) => (
              <div className="card p-3" key={memory.id}>
                <button type="button" className="btn max-w-full break-all" disabled={busy} onClick={() => void screen.show(memory.id)}>
                  {showHiddenChars(memory.title)}
                </button>
                {memory.state === "rejected" ? <span className="ml-2">Rejected</span> : null}
              </div>
            ))}
            {!memories.value.items.length ? <p>No memories on this page.</p> : null}
            {next ? (
              <button type="button" className="btn" onClick={() => screen.page(undefined)}>
                First page
              </button>
            ) : null}{" "}
            {memories.value.next ? (
              <button type="button" className="btn" onClick={() => screen.page(memories.value.next)}>
                Next page
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    </PageShell>
  );
}
