import type { Client } from "@runvo/client";
import {
  id,
  type KnowledgeId,
  type Memory,
  type MemoryBasis,
  type MemoryText,
  type ProjectId,
  type RunId,
} from "@runvo/core";
import {
  canSelectSuggestion,
  memoryBasis,
  openMemoryReview,
  showHiddenChars,
} from "@runvo/screens";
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
  feedback: "Marked wrong by two agents",
};

export function KnowledgeSuggestionText({
  memory,
  onRun,
}: {
  memory: Memory;
  onRun?: (run: RunId) => void;
}) {
  const proposal = memory.proposal;
  return (
    <>
      {proposal ? (
        <div className="[overflow-wrap:anywhere]">
          <h3 className="font-semibold">
            {memory.learning && proposal.action === "double"
              ? "Possible duplicate lessons"
              : proposalLabels[proposal.action]}
          </h3>
          {proposal.targetProject === null && memory.project ? <p>Global entry</p> : null}
          {proposal.reason ? <p>{showHiddenChars(proposal.reason)}</p> : null}
          {memory.learning &&
            proposal.action === "double" &&
            proposal.targetProject === memory.project && (
              <p>Approval retires {showHiddenChars(proposal.before.title)}.</p>
            )}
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
      {memory.suggestionReason && (
        <p className="break-words whitespace-pre-wrap">
          Suggested because {showHiddenChars(memory.suggestionReason)}
        </p>
      )}
      {memory.sources?.length ? (
        <ul className="list-disc pl-5" aria-label="Sources">
          {[...new Map(memory.sources.map((source) => [JSON.stringify(source), source]))].map(
            ([key, { kind, ref, atCommit, quote }]) => (
              <li key={key}>
                {kind === "run" && onRun && id<"run">().safeParse(ref).success ? (
                  <button
                    type="button"
                    className="btn text-left break-all"
                    onClick={() => onRun(id<"run">().parse(ref))}
                  >
                    Open run {ref}
                  </button>
                ) : (
                  <>
                    {kind} {showHiddenChars(ref)}
                  </>
                )}
                {atCommit ? ` at ${showHiddenChars(atCommit)}` : ""}
                {quote ? <blockquote>{showHiddenChars(quote)}</blockquote> : null}
              </li>
            ),
          )}
        </ul>
      ) : null}
    </>
  );
}

export function MemorySuggestions({
  client,
  onRun,
}: {
  client: Client;
  onRun: (id: RunId) => void;
}) {
  const [next, setNext] = useState<string>();
  const [opened, setOpened] = useState<KnowledgeId>();
  const [selectionProject, setSelectionProject] = useState<ProjectId | null>();
  const [review] = useState(() => openMemoryReview(client));
  const { selected, editing, rejecting, reason, busy, problems } = useWatched(review);
  const suggestions = useWatch(
    () => client.watch("knowledge.search", { state: "suggested", next }),
    [client, next],
  );
  const projects = useWatch(() => client.watch("project.list", {}), [client]);
  useEffect(() => {
    if (suggestions.is === "ready") review.reconcile(suggestions.value.items);
  }, [review, suggestions]);
  async function decide(
    items: MemoryBasis[],
    decision: "approve" | "reject" | "keep" | "retire",
    edit?: MemoryText,
  ) {
    if (await review.decide(items, decision, edit)) setNext(undefined);
  }

  function page(next?: string) {
    review.clear();
    setOpened(undefined);
    setSelectionProject(undefined);
    setNext(next);
  }
  if (suggestions.is === "loading") return null;
  if (suggestions.is === "failed")
    return (
      <ProblemsList problems={suggestions.problems} title="Could not load memory suggestions" />
    );
  if (!suggestions.value.items.length && !next && !problems.length) return null;
  const eligible = suggestions.value.items.filter(canSelectSuggestion);
  const scopes = [...new Set(eligible.map(({ project }) => project))];
  const active =
    selectionProject !== undefined && scopes.includes(selectionProject)
      ? selectionProject
      : scopes[0];
  const projectName = (project: ProjectId | null) =>
    project
      ? `Project ${showHiddenChars((projects.is === "ready" ? projects.value.find(({ id }) => id === project)?.name : undefined) ?? project)}`
      : "Global";
  const selectable = eligible.filter(({ project }) => project === active);
  const currentSelection = selected.filter(({ id }) =>
    selectable.some((memory) => memory.id === id),
  );
  const disabled = busy || !!rejecting || !!editing;
  const groups = new Map<string, Memory[]>();
  for (const memory of suggestions.value.items) {
    const key = memory.learning?.id ?? memory.id;
    const group = groups.get(key);
    if (group) group.push(memory);
    else groups.set(key, [memory]);
  }
  const heading = (
    <>
      <h2 className="text-lg font-bold">Memory suggestions</h2>
      {problems.length ? <ProblemsList problems={problems} /> : null}
      <p>Open internet suggestions, changes, and replacements one at a time.</p>
      {scopes.length > 0 && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="block min-w-0">
            Select from
            <select
              className="input block max-w-full"
              value={active ?? ""}
              disabled={disabled}
              onChange={(event) => {
                review.clear();
                setSelectionProject(scopes.find((scope) => (scope ?? "") === event.target.value));
              }}
            >
              {scopes.map((scope) => (
                <option key={scope ?? ""} value={scope ?? ""}>
                  {projectName(scope)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn"
            disabled={disabled || currentSelection.length === selectable.length}
            onClick={() => {
              setSelectionProject(active);
              review.selectAll(selectable);
            }}
          >
            Select all on this page
          </button>
          {!!currentSelection.length && (
            <button type="button" className="btn" disabled={disabled} onClick={review.clear}>
              Clear selection
            </button>
          )}
        </div>
      )}
      {currentSelection.length ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn"
            disabled={busy || !!rejecting || !!editing}
            onClick={() => void decide(currentSelection, "approve")}
          >
            Approve selected ({currentSelection.length})
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy || !!rejecting || !!editing}
            onClick={() => review.reject(currentSelection)}
          >
            Reject selected ({currentSelection.length})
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
            {rejecting.length > 1 ? "Reason for these suggestions" : "Reason (optional)"}
            <textarea
              className="input block w-full"
              maxLength={4000}
              required={rejecting.length > 1}
              value={reason}
              onChange={(event) => review.reason(event.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-danger" disabled={busy}>
            Reject {rejecting.length === 1 ? "memory" : `${rejecting.length} memories`}
          </button>{" "}
          <button type="button" className="btn" disabled={busy} onClick={() => review.reject()}>
            Cancel
          </button>
        </form>
      ) : null}
    </>
  );
  const showSuggestion = (memory: Memory) => {
    const checked = currentSelection.some(({ id }) => id === memory.id);
    const feedback = memory.proposal?.action === "feedback";
    const individual = !canSelectSuggestion(memory);
    const expanded = !individual || opened === memory.id;
    return (
      <article className="card p-4 space-y-3" key={memory.id}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-semibold">{projectName(memory.project)}</div>
          {individual && (
            <button
              type="button"
              className="btn text-left [overflow-wrap:anywhere]"
              aria-expanded={expanded}
              disabled={disabled}
              onClick={() => setOpened(expanded ? undefined : memory.id)}
            >
              {expanded ? "Close" : "Open"} {showHiddenChars(memory.title)}
            </button>
          )}
        </div>
        {!expanded ? (
          <div className="text-sm">
            {memory.fromInternet && <p>From the internet</p>}
            {memory.proposal && <p>{proposalLabels[memory.proposal.action]}</p>}
          </div>
        ) : (
          <>
            <MemoryOrigin memory={memory} onRun={onRun} />
            <KnowledgeSuggestionText memory={memory} onRun={onRun} />
            {memory.wrongReports && (
              <ul className="list-disc pl-5 space-y-2" aria-label="Wrong reports">
                {memory.wrongReports.map(({ id, run, sentence }) => (
                  <li className="break-words" key={id}>
                    <p>{showHiddenChars(sentence)}</p>
                    <button type="button" className="btn" onClick={() => onRun(run)}>
                      Open run
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {editing?.basis.id === memory.id ? (
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void decide([editing.basis], feedback ? "keep" : "approve", editing.text);
                }}
              >
                <MemoryFields text={editing.text} onChange={(text) => review.type(text)} />
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  {feedback ? "Save edit" : "Approve edited memory"}
                </button>{" "}
                <button type="button" className="btn" disabled={busy} onClick={() => review.edit()}>
                  Cancel
                </button>
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {canSelectSuggestion(memory) && memory.project === active && (
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={(event) => {
                        if (event.target.checked) setSelectionProject(memory.project);
                        review.select(memory, event.target.checked);
                      }}
                    />{" "}
                    Select
                  </label>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || !!rejecting || !!editing}
                  onClick={() => void decide([memoryBasis(memory)], feedback ? "keep" : "approve")}
                >
                  {feedback
                    ? "Keep"
                    : memory.proposal?.action === "confirm"
                      ? "Still true"
                      : memory.learning && memory.proposal?.targetProject === null
                        ? "Mark reviewed"
                        : "Approve"}
                </button>
                {!memory.proposal || feedback ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !!rejecting || !!editing}
                    onClick={() => review.edit(memory)}
                  >
                    {feedback ? "Edit" : "Edit and approve"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !!rejecting || !!editing}
                  onClick={() =>
                    feedback
                      ? void decide([memoryBasis(memory)], "retire")
                      : review.reject([memoryBasis(memory)])
                  }
                >
                  {feedback
                    ? "Retire"
                    : memory.proposal?.action === "confirm"
                      ? "No longer true"
                      : "Reject"}
                </button>
              </div>
            )}
          </>
        )}
      </article>
    );
  };
  return (
    <section className="space-y-3" aria-label="Memory suggestions">
      {heading}
      {[...groups.entries()].map(([key, entries]) => {
        const learning = entries[0]?.learning;
        if (!learning) return entries.map(showSuggestion);
        return (
          <section className="card p-3 space-y-3 min-w-0" aria-label="From learning" key={key}>
            <div>
              <h3 className="font-semibold">From learning</h3>
              <p>
                Read {learning.runs} {learning.runs === 1 ? "run" : "runs"} in{" "}
                {projectName(entries[0]?.project ?? null)}.
              </p>
            </div>
            {entries.map(showSuggestion)}
          </section>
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
