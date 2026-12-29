import type { Client } from "@runvo/client";
import type { Memory, MemoryBasis, MemoryText, RunId } from "@runvo/core";
import { memoryBasis, openMemoryReview, showHiddenChars } from "@runvo/screens";
import { useEffect, useState } from "react";
import { ProblemsList } from "./components";
import { MemoryFields, MemoryOrigin, MemoryQuote } from "./MemoriesPage";
import { useWatch, useWatched } from "./useScreen";

const proposalLabels: Record<string, string> = {
  edit: "Edit entry",
  wrong: "Retire an incorrect entry",
  double: "Retire a duplicate entry",
  replaces: "Replace an entry",
  supports: "Supports",
  contradicts: "Contradicts",
  part_of: "Part of",
  confirm: "Still true?",
};

export function KnowledgeSuggestionText({ memory }: { memory: Memory }) {
  const proposal = memory.proposal;
  return (
    <>
      {proposal ? (
        <div>
          <h3 className="font-semibold">{proposalLabels[proposal.action]}</h3>
          {proposal.targetProject === null && memory.project ? <p>Global entry</p> : null}
          {proposal.reason ? <p>{showHiddenChars(proposal.reason)}</p> : null}
          {proposal.action === "replaces" ? (
            <>
              <p>Retire {showHiddenChars(proposal.before.title)}</p>
              <p>Keep {showHiddenChars(proposal.otherTitle ?? "")}</p>
            </>
          ) : proposal.otherTitle ? (
            <p>Related entry {showHiddenChars(proposal.otherTitle)}</p>
          ) : null}
        </div>
      ) : memory.kind !== "lesson" || memory.topic ? (
        <p>
          {memory.kind}
          {memory.topic ? ` · ${showHiddenChars(memory.topic)}` : ""}
        </p>
      ) : null}
      {proposal?.action === "edit" ? (
        <>
          <div>
            <h4 className="font-semibold">Current text</h4>
            <MemoryQuote memory={proposal.before} />
          </div>
          <div>
            <h4 className="font-semibold">Proposed text</h4>
            <MemoryQuote memory={memory} />
          </div>
        </>
      ) : (
        <MemoryQuote memory={memory} />
      )}
      {memory.suggestionReason && <p className="break-words whitespace-pre-wrap">Suggested because {showHiddenChars(memory.suggestionReason)}</p>}
      {memory.sources?.length ? (
        <ul className="list-disc pl-5" aria-label="Sources">
          {[...new Map(memory.sources.map((source) => [JSON.stringify(source), source]))].map(([key, { kind, ref, atCommit, quote }]) => (
            <li key={key}>
              {kind} {showHiddenChars(ref)}
              {atCommit ? ` at ${showHiddenChars(atCommit)}` : ""}
              {quote ? <blockquote>{showHiddenChars(quote)}</blockquote> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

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
            <div className="text-sm font-semibold">{memory.project ? `Project ${showHiddenChars(project ?? memory.project)}` : "Global"}</div>
            <MemoryOrigin memory={memory} onRun={onRun} />
            <KnowledgeSuggestionText memory={memory} />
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
                  {memory.proposal?.action === "confirm" ? "Still true" : "Approve"}
                </button>
                {!memory.proposal ? (
                  <button type="button" className="btn" disabled={busy || !!rejecting || !!editing} onClick={() => review.edit(memory)}>
                    Edit and approve
                  </button>
                ) : null}
                <button type="button" className="btn" disabled={busy || !!rejecting || !!editing} onClick={() => review.reject([memoryBasis(memory)])}>
                  {memory.proposal?.action === "confirm" ? "No longer true" : "Reject"}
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
