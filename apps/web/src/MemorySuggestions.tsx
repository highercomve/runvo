import type { Client } from "@runvo/client";
import type { MemoryBasis, MemoryText, RunId } from "@runvo/core";
import { memoryBasis, openMemoryReview, showHiddenChars } from "@runvo/screens";
import { useEffect, useState } from "react";
import { ProblemsList } from "./components";
import { MemoryFields, MemoryOrigin, MemoryQuote } from "./MemoriesPage";
import { useWatch, useWatched } from "./useScreen";

export function MemorySuggestions({ client, onRun }: { client: Client; onRun: (id: RunId) => void }) {
  const [next, setNext] = useState<string>();
  const [review] = useState(() => openMemoryReview(client));
  const { selected, editing, rejecting, reason, busy, problems } = useWatched(review);
  const suggestions = useWatch(() => client.watch("knowledge.search", { state: "suggested", next }), [client, next]);
  const projects = useWatch(() => client.watch("project.list", {}), [client]);
  useEffect(() => {
    if (suggestions.is === "ready") review.reconcile(suggestions.value.items);
  }, [review, suggestions]);
  async function decide(items: MemoryBasis[], decision: "approve" | "reject", edit?: MemoryText) {
    if (await review.decide(items, decision, edit)) setNext(undefined);
  }
  function page(next?: string) {
    review.clear();
    setNext(next);
  }
  if (suggestions.is === "loading") return null;
  if (suggestions.is === "failed") return <ProblemsList problems={suggestions.problems} title="Could not load memory suggestions" />;
  if (!suggestions.value.items.length && !next && !problems.length) return null;
  return (
    <section className="space-y-3" aria-label="Memory suggestions">
      <h2 className="text-lg font-bold">Memory suggestions</h2>
      {problems.length ? <ProblemsList problems={problems} /> : null}
      {selected.length ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn" disabled={busy || !!rejecting || !!editing} onClick={() => void decide(selected, "approve")}>
            Approve selected ({selected.length})
          </button>
          <button type="button" className="btn" disabled={busy || !!rejecting || !!editing} onClick={() => review.reject(selected)}>
            Reject selected ({selected.length})
          </button>
        </div>
      ) : null}
      {rejecting ? (
        <form
          className="card p-4 space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void decide(rejecting, "reject");
          }}
        >
          <label className="block">
            Reason (optional)
            <textarea className="input block w-full" maxLength={4000} value={reason} onChange={(event) => review.reason(event.target.value)} />
          </label>
          <button type="submit" className="btn btn-danger" disabled={busy}>
            Reject {rejecting.length === 1 ? "memory" : `${rejecting.length} memories`}
          </button>{" "}
          <button type="button" className="btn" disabled={busy} onClick={() => review.reject()}>
            Cancel
          </button>
        </form>
      ) : null}
      {suggestions.value.items.map((memory) => {
        const project = projects.is === "ready" ? projects.value.find(({ id }) => id === memory.project)?.name : undefined;
        const checked = selected.some(({ id }) => id === memory.id);
        return (
          <article className="card p-4 space-y-3" key={memory.id}>
            <div className="text-sm font-semibold">Project {showHiddenChars(project ?? memory.project ?? "")}</div>
            <MemoryOrigin memory={memory} onRun={onRun} />
            <MemoryQuote memory={memory} />
            {editing?.basis.id === memory.id ? (
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void decide([editing.basis], "approve", editing.text);
                }}
              >
                <MemoryFields text={editing.text} onChange={(text) => review.type(text)} />
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  Approve edited memory
                </button>{" "}
                <button type="button" className="btn" disabled={busy} onClick={() => review.edit()}>
                  Cancel
                </button>
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={checked} disabled={busy || !!rejecting || !!editing} onChange={(event) => review.select(memory, event.target.checked)} /> Select
                </label>
                <button type="button" className="btn btn-primary" disabled={busy || !!rejecting || !!editing} onClick={() => void decide([memoryBasis(memory)], "approve")}>
                  Approve
                </button>
                <button type="button" className="btn" disabled={busy || !!rejecting || !!editing} onClick={() => review.edit(memory)}>
                  Edit and approve
                </button>
                <button type="button" className="btn" disabled={busy || !!rejecting || !!editing} onClick={() => review.reject([memoryBasis(memory)])}>
                  Reject
                </button>
              </div>
            )}
          </article>
        );
      })}
      {next ? (
        <button type="button" className="btn" onClick={() => page()}>
          First page
        </button>
      ) : null}{" "}
      {suggestions.value.next ? (
        <button type="button" className="btn" onClick={() => page(suggestions.value.next)}>
          Next page
        </button>
      ) : null}
    </section>
  );
}
