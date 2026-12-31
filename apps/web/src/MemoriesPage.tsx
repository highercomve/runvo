import type { Client } from "@runvo/client";
import {
  type Actor,
  type ExecutionId,
  id,
  knowledgeKind,
  knowledgeRelation,
  knowledgeVerdict,
  type Memory,
  type MemoryDetail,
  type MemoryText,
  type ProjectId,
  type RunId,
} from "@runvo/core";
import {
  editableMemory,
  type KnowledgeFilters,
  memoryBasis,
  memoryScopes,
  openMemories,
  safeHref,
  showHiddenChars,
} from "@runvo/screens";
import { type RefObject, useEffect, useRef, useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { LearningCard } from "./Learning";
import { useScreen, useWatch } from "./useScreen";

export function MemoryFields({
  text,
  onChange,
  label = "Memory",
}: {
  text: MemoryText;
  onChange: (text: MemoryText) => void;
  label?: string;
}) {
  return (
    <div className="space-y-3">
      <label className="block">
        Title
        <input
          className="input block w-full"
          required
          maxLength={120}
          value={text.title}
          onChange={(e) => onChange({ ...text, title: e.target.value })}
        />
      </label>
      <label className="block">
        When it applies
        <input
          className="input block w-full"
          required
          maxLength={300}
          value={text.appliesWhen}
          onChange={(e) => onChange({ ...text, appliesWhen: e.target.value })}
        />
      </label>
      <label className="block">
        {label}
        <textarea
          className="input block w-full"
          required
          maxLength={4000}
          rows={5}
          value={text.body}
          onChange={(e) => onChange({ ...text, body: e.target.value })}
        />
      </label>
    </div>
  );
}

const visibleText = (text: string) => showHiddenChars(text.replaceAll("\u001b", "[U+001B]"));

export function MemoryQuote({ memory }: { memory: MemoryText }) {
  return (
    <blockquote className="m-0 border-l-4 p-3 rounded bg-[var(--surface)] font-mono text-sm break-words whitespace-pre-wrap">
      <p>
        <strong>{visibleText(memory.title)}</strong>
      </p>
      <p>Applies when {visibleText(memory.appliesWhen)}</p>
      <p>{visibleText(memory.body)}</p>
    </blockquote>
  );
}

export function MemoryOrigin({ memory, onRun }: { memory: Memory; onRun: (id: RunId) => void }) {
  const origin = memory.origin;
  return origin || memory.fromInternet ? (
    <div className="flex flex-wrap gap-2 items-center text-sm">
      {origin && (
        <>
          <button className="btn" type="button" onClick={() => onRun(origin.run)}>
            Open run
          </button>
          <span>Step {visibleText(origin.step)}</span>
        </>
      )}
      {memory.fromInternet && <strong>From the internet</strong>}
    </div>
  ) : null;
}

const states = {
  in_use: "In use",
  still_true: "Check again",
  rejected: "Rejected",
  retired: "Retired",
  suggested: "Suggested",
};

const relations = {
  supports: ["Supports", "Supported by"],
  contradicts: ["Contradicts", "Contradicted by"],
  part_of: ["Part of", "Includes"],
  replaces: ["Replaces", "Replaced by"],
  led_to: ["Led to", "Resulted from"],
};

export const ideaAnswerLabels = { yes: "Yes", no: "No", not_sure: "Not sure" };
const verdicts = { helped: "Helped", not_needed: "Not needed", wrong: "Wrong" };

const decisions = {
  approve: "Approved",
  reject: "Rejected",
  still_true: "Confirmed it is still true",
  retire: "Retired",
  edit: "Edited",
};

const proposalActions = {
  confirm: "Asked to check again",
  feedback: "Marked wrong by two agents",
  edit: "Suggested an edit",
  wrong: "Suggested retirement",
  double: "Marked as a duplicate",
  replaces: "Suggested a replacement",
  supports: "Suggested a supports connection",
  contradicts: "Suggested a contradicts connection",
  part_of: "Suggested a part of connection",
};

export const time = (at: number) => new Date(at).toLocaleString();

const actorName = (actor: Actor) =>
  "user" in actor
    ? "Owner"
    : actor.service === "app"
      ? "Runvo"
      : visibleText(actor.service.replaceAll("_", " "));

const kindName = (kind: Memory["kind"]) => kind[0]?.toUpperCase() + kind.slice(1);

function EntrySummary({ entry }: { entry: Memory }) {
  return (
    <>
      <span className="block font-semibold">{visibleText(entry.title)}</span>
      <span className="block text-sm text-[var(--muted)]">
        {kindName(entry.kind)}
        {entry.topic && ` · ${visibleText(entry.topic)}`}
        {entry.state !== "in_use" && ` · ${states[entry.state]}`}
        {entry.fromInternet && " · From the internet"}
      </span>
      <span className="block text-sm">{visibleText(entry.appliesWhen)}</span>
    </>
  );
}

function WordSearch({
  label,
  words,
  search,
  field,
}: {
  label: string;
  words?: string;
  search: (words?: string) => void;
  field?: RefObject<HTMLInputElement | null>;
}) {
  const ownField = useRef<HTMLInputElement>(null);
  const input = field ?? ownField;
  useEffect(() => {
    if (input.current) input.current.value = words ?? "";
  }, [input, words]);
  return (
    <search aria-label={label}>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          search(input.current?.value.trim() || undefined);
        }}
      >
        <input
          ref={input}
          className="input min-w-0 flex-1"
          type="search"
          aria-label={label}
          placeholder={label}
          maxLength={500}
          defaultValue={words}
        />
        <button className="btn" type="submit">
          Search
        </button>
      </form>
    </search>
  );
}

function sourceLink(ref: string) {
  const href = safeHref(ref);
  if (href !== ref || visibleText(ref) !== ref) return;
  const url = URL.parse(href);
  if (
    url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password
  )
    return href;
}

function HistoryDecision({
  decision: { decision, actor, at, reason },
}: {
  decision: MemoryDetail["decisions"][number];
}) {
  return (
    <p className="text-sm whitespace-pre-wrap">
      {decisions[decision]} by {actorName(actor)} · {time(at)}
      {reason && ` · ${visibleText(reason)}`}
    </p>
  );
}

export function EntryDetails({
  entry,
  onRun,
  show,
  restore,
}: {
  entry: MemoryDetail;
  onRun: (id: RunId) => void;
  show: (id: Memory["id"]) => void;
  restore?: (version: number) => void;
}) {
  const runButton = (run: RunId) => (
    <button type="button" className="underline text-left" onClick={() => onRun(run)}>
      Run {run}
    </button>
  );
  return (
    <>
      <MemoryQuote memory={entry} />
      <MemoryOrigin memory={entry} onRun={onRun} />
      {entry.suggestionReason && (
        <p className="break-words whitespace-pre-wrap">
          Suggested because {visibleText(entry.suggestionReason)}
        </p>
      )}
      <h3 className="font-semibold">Sources</h3>
      {entry.sources.length ? (
        <ul className="list-disc pl-5 space-y-2">
          {entry.sources.map((source) => {
            const { kind, ref, atCommit, quote, seenAt } = source;
            const href = kind === "link" || kind === "issue" ? sourceLink(ref) : undefined;
            const run = kind === "run" ? id<"run">().safeParse(ref).data : undefined;
            return (
              <li key={source.id}>
                {href ? (
                  <a href={href} className="underline" target="_blank" rel="noopener noreferrer">
                    {visibleText(ref)}
                  </a>
                ) : run ? (
                  runButton(run)
                ) : (
                  <span>{visibleText(ref)}</span>
                )}
                {atCommit && ` · Commit ${visibleText(atCommit)}`} · {time(seenAt)}
                {quote && (
                  <blockquote className="whitespace-pre-wrap">{visibleText(quote)}</blockquote>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p>No sources recorded.</p>
      )}
      <h3 className="font-semibold">Connected entries</h3>
      {entry.links.length ? (
        <ul className="list-disc pl-5 space-y-1">
          {entry.links.map(({ id, title, relation, incoming }) => (
            <li key={`${id}/${relation}/${incoming}`}>
              {relations[relation][incoming ? 1 : 0]}{" "}
              <button type="button" className="underline text-left" onClick={() => show(id)}>
                {visibleText(title)}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>No connected entries.</p>
      )}
      <h3 className="font-semibold">Use and feedback</h3>
      <p>
        {knowledgeVerdict.options
          .map(
            (verdict) =>
              `${verdicts[verdict]} ${entry.uses.filter((use) => use.verdict === verdict).length}`,
          )
          .join(" · ")}
      </p>
      {entry.uses.length ? (
        <ul className="list-disc pl-5 space-y-2">
          {entry.uses.map(({ id, run, step, version, how, at, verdict, sentence }) => (
            <li key={id}>
              {how === "given" ? "Given to" : "Read by"} {visibleText(step)} · {runButton(run)} ·{" "}
              {time(at)}
              {version !== entry.version && ` · Version ${version}`}
              {verdict && (
                <p className="whitespace-pre-wrap">
                  {verdicts[verdict]}
                  {sentence && ` · ${visibleText(sentence)}`}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>No steps have used this entry.</p>
      )}
      <h3 className="font-semibold">History</h3>
      {entry.ideaAnswers?.map(({ id, at, verdict, sentence }) => (
        <p className="break-words whitespace-pre-wrap" key={id}>
          Did it help? {ideaAnswerLabels[verdict]} · {time(at)} · {visibleText(sentence)}
        </p>
      ))}
      {entry.versions.map((version) => (
        <div key={version.version} className="space-y-1">
          <details>
            <summary className="cursor-pointer">
              <span>Version {version.version}</span> ·{" "}
              {version.step ? visibleText(version.step) : actorName(version.actor)} ·{" "}
              {time(version.createdAt)}
            </summary>
            {version.version !== entry.version && <MemoryQuote memory={version} />}
            {version.run && runButton(version.run)}
            {version.reason && <p className="whitespace-pre-wrap">{visibleText(version.reason)}</p>}
            {restore && version.version !== entry.version && (
              <button type="button" className="btn" onClick={() => restore(version.version)}>
                Restore this version
              </button>
            )}
          </details>
          {entry.decisions
            .filter((decision) => decision.version === version.version)
            .map((decision) => (
              <HistoryDecision key={decision.id} decision={decision} />
            ))}
          {entry.proposals
            ?.filter((proposal) => proposal.version === version.version)
            .map(({ id, action, actor, at, reason, otherTitle, decisions }) => (
              <div key={id} className="text-sm whitespace-pre-wrap">
                <p>
                  {proposalActions[action]} by {actorName(actor)} · {time(at)}
                  {otherTitle && ` · ${visibleText(otherTitle)}`}
                  {reason && ` · ${visibleText(reason)}`}
                </p>
                {decisions.map((decision) => (
                  <HistoryDecision key={decision.id} decision={decision} />
                ))}
              </div>
            ))}
        </div>
      ))}
    </>
  );
}

type KnowledgeScreen = ReturnType<typeof openMemories>;

function ConnectEntry({
  screen,
  entry,
  busy,
  connection,
}: {
  screen: KnowledgeScreen;
  entry: MemoryDetail;
  busy: boolean;
  connection: NonNullable<ReturnType<KnowledgeScreen["now"]>["connection"]>;
}) {
  const [how, setHow] = useState<(typeof knowledgeRelation.options)[number]>("supports");
  const { words, next, results } = connection;
  const candidates =
    results.is === "ready" ? results.value.items.filter(({ id }) => id !== entry.id) : [];
  return (
    <div className="space-y-2">
      <label className="block">
        Relationship
        <select
          className="input block w-full"
          value={how}
          onChange={(event) => setHow(knowledgeRelation.parse(event.target.value))}
        >
          {knowledgeRelation.options.map((relation) => (
            <option key={relation} value={relation}>
              {relations[relation][0]}
            </option>
          ))}
        </select>
      </label>
      <WordSearch
        label="Search entries to connect"
        words={words}
        search={(words) => screen.searchConnection({ words })}
      />
      {results.is === "loading" && <p role="status">Loading entries…</p>}
      {results.is === "failed" && <ProblemsList problems={results.problems} />}
      {results.is === "ready" && (
        <>
          {candidates.length ? (
            <ul className="space-y-1">
              {candidates.map((candidate) => (
                <li key={candidate.id}>
                  <button
                    type="button"
                    className="btn text-left max-w-full"
                    disabled={busy}
                    onClick={async () => {
                      if (await screen.link({ from: entry.id, to: candidate.id, how }))
                        screen.searchConnection();
                    }}
                  >
                    {visibleText(candidate.title)}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p>No other matching entries on this page.</p>
          )}
          {next && (
            <button
              className="btn"
              type="button"
              onClick={() => screen.searchConnection({ words })}
            >
              First page
            </button>
          )}{" "}
          {results.value.next && (
            <button
              className="btn"
              type="button"
              onClick={() => screen.searchConnection({ words, next: results.value.next })}
            >
              Next page
            </button>
          )}
        </>
      )}
      <button type="button" className="btn" onClick={() => screen.searchConnection()}>
        Cancel connection
      </button>
    </div>
  );
}

export function MemoriesPage({
  client,
  project,
  filters,
  item,
  version,
  onFilters,
  onIdeas,
  onLearningLog,
  onHome,
  onBack,
  onRun,
}: {
  client: Client;
  project?: ProjectId;
  filters: KnowledgeFilters;
  item?: Memory["id"];
  version?: number;
  onFilters: (filters: KnowledgeFilters) => void;
  onIdeas: () => void;
  onLearningLog?: (execution: ExecutionId) => void;
  onHome: () => void;
  onBack: () => void;
  onRun: (id: RunId) => void;
}) {
  const { screen, state } = useScreen(() => openMemories(client, project), [client, project]);
  const projects = useWatch(() => client.watch("project.list", {}), [client]);
  const searchField = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<"add" | "edit" | undefined>(undefined);
  const error = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const draftHeading = useRef<HTMLHeadingElement>(null);
  const [includeArchived, setIncludeArchived] = useState(false);
  const { kind, topic, state: filterState, words, next, unused } = filters;
  useEffect(() => {
    screen?.page({ kind, topic, state: filterState, words, next, unused });
  }, [screen, kind, topic, filterState, words, next, unused]);
  useEffect(() => {
    if (item) void screen?.show(item);
  }, [screen, item]);
  const pickedId = state?.picked?.id;
  useEffect(() => {
    if (pickedId) heading.current?.focus();
  }, [pickedId]);
  const draftProject = state?.draft?.project;
  const drafting = state?.draft !== undefined;
  useEffect(() => {
    if (drafting) draftHeading.current?.focus();
  }, [drafting]);
  useEffect(() => {
    if (drafting || !returnFocus.current) return;
    const target =
      returnFocus.current === "edit"
        ? (editButton.current ?? addButton.current)
        : addButton.current;
    target?.focus();
    returnFocus.current = undefined;
  }, [drafting]);
  const problems = state?.problems;
  useEffect(() => {
    if (problems?.length) error.current?.focus();
  }, [problems]);
  if (!screen || !state) return null;
  const { picked, draft, busy, connection, draftTopics, selected, items: entries } = state;
  const scopes = draft && projects.is === "ready" ? memoryScopes(projects.value, draft) : [];
  const topics = entries.is === "ready" ? entries.value.topics : [];
  const suggestedTopics =
    draftProject === (project ?? null)
      ? topics
      : draftTopics?.is === "ready"
        ? draftTopics.value.topics
        : [];
  const filter = (patch: Partial<KnowledgeFilters>) =>
    onFilters({
      ...filters,
      words: searchField.current?.value.trim() || undefined,
      ...patch,
      next: undefined,
    });

  const selectedFor = (state: Memory["state"]) =>
    entries.is === "ready"
      ? selected.filter(({ id }) =>
          entries.value.items.some((entry) => entry.id === id && entry.state === state),
        )
      : [];
  const toRetire = unused ? selectedFor("in_use") : [];
  const toConfirm = selectedFor("still_true");
  const show = (id: Memory["id"]) => {
    if (id === pickedId) heading.current?.focus();
    void screen.show(id);
  };
  const actionProblems = problems?.length ? (
    <div ref={error} tabIndex={-1} className="scroll-mt-16">
      <ProblemsList problems={problems} />
    </div>
  ) : null;

  return (
    <PageShell
      wide
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" className="btn" onClick={onBack}>
            {project ? "Project" : "Agents"}
          </button>
          <span>/</span>
          <span>Knowledge</span>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-2xl font-bold">Knowledge</h1>
            <p className="text-sm text-[var(--muted)]">
              {project ? "Project entries" : "Global entries"}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn" onClick={onIdeas}>
              Ideas
            </button>
            <button
              type="button"
              className="btn btn-primary"
              ref={addButton}
              disabled={busy}
              onClick={() => {
                returnFocus.current = "add";
                screen.add();
              }}
            >
              Add entry
            </button>
          </div>
        </div>
        {project && onLearningLog && (
          <LearningCard client={client} project={project} onLog={onLearningLog} />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(event) => setIncludeArchived(event.target.checked)}
            />
            Include retired and rejected entries
          </label>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() =>
              void screen.download(includeArchived, async (parts) => {
                const bytes: BlobPart[] = [];
                for await (const part of parts) bytes.push(new Uint8Array(part));
                const url = URL.createObjectURL(new Blob(bytes, { type: "application/zip" }));
                const link = document.createElement("a");
                link.href = url;
                link.download = project ? "project-knowledge.zip" : "global-knowledge.zip";
                link.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
              })
            }
          >
            Download as files
          </button>
        </div>
        <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-start">
          <section className="min-w-0 space-y-3" aria-label="Knowledge entries">
            <WordSearch
              field={searchField}
              label="Search knowledge"
              words={words}
              search={(words) => filter({ words })}
            />
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label className="min-w-0">
                Kind
                <select
                  className="input block w-full"
                  aria-label="Filter by kind"
                  value={kind ?? ""}
                  onChange={(event) =>
                    filter({ kind: knowledgeKind.safeParse(event.target.value).data })
                  }
                >
                  <option value="">All kinds</option>
                  {knowledgeKind.options.map((kind) => (
                    <option key={kind} value={kind}>
                      {kindName(kind)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="min-w-0">
                Topic
                <select
                  className="input block w-full"
                  aria-label="Filter by topic"
                  value={topic ?? ""}
                  onChange={(event) => filter({ topic: event.target.value || undefined })}
                >
                  <option value="">All topics</option>
                  {topic && !topics.some((item) => item.topic === topic) && (
                    <option value={topic}>{visibleText(topic)} (0)</option>
                  )}
                  {topics.map(({ topic, count }) => (
                    <option key={topic} value={topic}>
                      {visibleText(topic)} ({count})
                    </option>
                  ))}
                </select>
              </label>
              <label className="min-w-0">
                State
                <select
                  className="input block w-full"
                  aria-label="Filter by state"
                  value={unused ? "unused" : (filterState ?? "")}
                  onChange={(event) => {
                    const state = event.target.value;
                    filter({
                      unused: state === "unused" ? true : undefined,
                      state:
                        state === "in_use" ||
                        state === "still_true" ||
                        state === "rejected" ||
                        state === "retired"
                          ? state
                          : undefined,
                    });
                  }}
                >
                  <option value="">All states</option>
                  <option value="unused">Not used for 90 days</option>
                  {(["in_use", "still_true", "rejected", "retired"] as const).map((state) => (
                    <option key={state} value={state}>
                      {states[state]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {!!(toRetire.length || toConfirm.length) && (
              <div className="flex flex-wrap gap-2">
                {!!toRetire.length && (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busy}
                    onClick={() => void screen.decide(toRetire, "retire", "Not used for 90 days.")}
                  >
                    Retire selected ({toRetire.length})
                  </button>
                )}
                {!!toConfirm.length && (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => void screen.decide(toConfirm, "still_true")}
                  >
                    Still true for selected ({toConfirm.length})
                  </button>
                )}
              </div>
            )}
            {!picked && !draft && actionProblems}
            {entries.is === "loading" && <p role="status">Loading entries…</p>}
            {entries.is === "failed" && <ProblemsList problems={entries.problems} />}
            {entries.is === "ready" && (
              <>
                {entries.value.items.length ? (
                  <ul className="space-y-2">
                    {entries.value.items.map((entry) => (
                      <li key={entry.id}>
                        <button
                          className="card w-full p-3 text-left cursor-pointer [overflow-wrap:anywhere] aria-[current=true]:ring-2"
                          type="button"
                          disabled={busy}
                          aria-current={pickedId === entry.id}
                          onClick={() => show(entry.id)}
                        >
                          <EntrySummary entry={entry} />
                          {unused && (
                            <span className="block text-sm">
                              {entry.lastUsed == null
                                ? "Never used"
                                : `Last used ${new Date(entry.lastUsed).toLocaleDateString()}`}
                            </span>
                          )}
                        </button>
                        {(entry.state === "still_true" || (unused && entry.state === "in_use")) && (
                          <label className="flex items-center gap-2 p-2">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={selected.some(({ id }) => id === entry.id)}
                              onChange={(event) => screen.select(entry, event.target.checked)}
                            />
                            Select {visibleText(entry.title)}
                          </label>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p role="status">
                    {words || kind || topic || filterState || next || unused
                      ? "No matching entries on this page. Try changing the search or filters."
                      : "No entries yet. Add an entry or approve one in the Inbox."}
                  </p>
                )}
                <div className="flex gap-2">
                  {next && (
                    <button
                      className="btn"
                      type="button"
                      onClick={() => onFilters({ ...filters, next: undefined })}
                    >
                      First page
                    </button>
                  )}
                  {entries.value.next && (
                    <button
                      className="btn"
                      type="button"
                      onClick={() => onFilters({ ...filters, next: entries.value.next })}
                    >
                      Next page
                    </button>
                  )}
                </div>
              </>
            )}
          </section>
          {draft ? (
            <form
              className="card min-w-0 p-4 space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void screen.save(draft);
              }}
            >
              <h2 className="font-semibold scroll-mt-16" tabIndex={-1} ref={draftHeading}>
                {draft.memory ? "Edit entry" : "Add entry"}
              </h2>
              {actionProblems}
              <fieldset disabled={busy} className="min-w-0 space-y-3">
                <MemoryFields
                  label="Entry text"
                  text={draft.text}
                  onChange={(text) => screen.edit({ ...draft, text })}
                />
                <label className="block">
                  Kind
                  <select
                    className="input block w-full"
                    aria-label="Kind"
                    value={draft.kind}
                    onChange={(event) =>
                      screen.edit({ ...draft, kind: knowledgeKind.parse(event.target.value) })
                    }
                  >
                    {knowledgeKind.options.map((kind) => (
                      <option key={kind} value={kind}>
                        {kindName(kind)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  Topic
                  <input
                    className="input block w-full"
                    aria-label="Topic"
                    list="knowledge-topics"
                    maxLength={500}
                    value={draft.topic}
                    onChange={(event) => screen.edit({ ...draft, topic: event.target.value })}
                  />
                  <datalist id="knowledge-topics">
                    {suggestedTopics
                      .filter(({ count }) => count > 0)
                      .map(({ topic }) => (
                        <option key={topic} value={topic}>
                          {visibleText(topic)}
                        </option>
                      ))}
                  </datalist>
                </label>
                <label className="block">
                  Scope
                  <select
                    className="input block w-full"
                    value={draft.project ?? ""}
                    onChange={(event) =>
                      screen.edit({
                        ...draft,
                        project: scopes.find(({ id }) => id === event.target.value)?.id ?? null,
                      })
                    }
                  >
                    <option value="">Global</option>
                    {draft.project && !scopes.some(({ id }) => id === draft.project) && (
                      <option value={draft.project}>Current project</option>
                    )}
                    {scopes.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {visibleText(name)}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit" className="btn btn-primary">
                  Save entry
                </button>{" "}
                <button type="button" className="btn" onClick={() => screen.edit(undefined)}>
                  Cancel
                </button>
              </fieldset>
            </form>
          ) : (
            picked && (
              <section
                className="card min-w-0 p-4 space-y-3 [overflow-wrap:anywhere]"
                aria-label="Entry details"
              >
                <h2 ref={heading} tabIndex={-1} className="font-semibold scroll-mt-16">
                  Entry details
                </h2>
                {actionProblems}
                <p>
                  {kindName(picked.kind)}
                  {picked.topic && ` · ${visibleText(picked.topic)}`} · {states[picked.state]}
                </p>
                <div className="flex flex-wrap gap-2">
                  {picked.state === "in_use" && (
                    <>
                      <button
                        type="button"
                        className="btn"
                        ref={editButton}
                        disabled={busy}
                        onClick={() => {
                          returnFocus.current = "edit";
                          screen.searchConnection();
                          screen.edit(editableMemory(picked));
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        aria-expanded={!!connection}
                        onClick={() => screen.searchConnection(connection ? undefined : {})}
                      >
                        Connect
                      </button>
                    </>
                  )}
                  {picked.state === "retired" && (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void screen.decide([memoryBasis(picked)], "restore")}
                    >
                      Restore to use
                    </button>
                  )}
                  {picked.state === "still_true" && (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void screen.decide([memoryBasis(picked)], "still_true")}
                    >
                      Still true
                    </button>
                  )}
                  {(picked.state === "in_use" || picked.state === "still_true") && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={busy}
                      onClick={() => {
                        if (
                          !window.confirm(
                            "Retire this entry? It will be removed from future attempts.",
                          )
                        )
                          return;
                        screen.searchConnection();
                        void screen.decide([memoryBasis(picked)], "retire");
                      }}
                    >
                      Retire
                    </button>
                  )}
                </div>
                {connection && picked.state === "in_use" && (
                  <ConnectEntry
                    screen={screen}
                    entry={picked}
                    busy={busy}
                    connection={connection}
                  />
                )}
                {picked.id === item &&
                  version === picked.version &&
                  picked.state === "suggested" && (
                    <div className="flex gap-2">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy}
                        onClick={() => void screen.decide([memoryBasis(picked)], "approve")}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => void screen.decide([memoryBasis(picked)], "reject")}
                      >
                        Reject
                      </button>
                    </div>
                  )}
                {picked.id === item && version !== undefined && picked.version !== version && (
                  <p role="status">
                    This item changed from version {version} to {picked.version}. Review the current
                    version below.
                  </p>
                )}
                <EntryDetails
                  entry={picked}
                  onRun={onRun}
                  show={show}
                  restore={
                    picked.state === "in_use" && !busy
                      ? (version) => void screen.save(editableMemory(picked), version)
                      : undefined
                  }
                />
              </section>
            )
          )}
        </div>
      </div>
    </PageShell>
  );
}
