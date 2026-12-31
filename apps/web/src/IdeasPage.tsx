import type { Operations } from "@runvo/api";
import type { Client } from "@runvo/client";
import {
  type Idea,
  type IdeaNumbers,
  type IdeaRun,
  type InputRule,
  id,
  ideaDays,
  ideaVerdict,
  type KnowledgeId,
  type MemoryDetail,
  type PipelineId,
  type Problem,
  type ProjectId,
  pipelineText,
  type RunId,
} from "@runvo/core";
import {
  collectInputValues,
  formatDuration,
  ideaInputValues,
  memoryBasis,
  memoryFields,
  openMemoryReview,
  safeHref,
  showHiddenChars,
  withWaitingConfirmation,
} from "@runvo/screens";
import { useEffect, useId, useRef, useState } from "react";
import {
  CheckingBanner,
  PageShell,
  ProblemsList,
  StateBadge,
  useStartChecking,
} from "./components";
import { EntryDetails, ideaAnswerLabels, MemoryFields, time } from "./MemoriesPage";
import { useWatch, useWatched } from "./useScreen";
import { confirmWaitingStart, WaitingStarts } from "./WaitingStarts";

const columns = {
  suggested: "Suggested",
  approved: "Approved",
  building: "Being built",
  done: "Done",
  rejected: "Rejected",
};

type Context = { client: Client; onRun: (run: RunId) => void };

function ChoosePipeline({
  client,
  scope,
  pipeline,
  pick,
}: {
  client: Client;
  scope: ProjectId | null;
  pipeline?: PipelineId;
  pick: (id?: PipelineId) => void;
}) {
  const pickerId = useId();
  const [project, setProject] = useState<ProjectId>();
  const [next, setNext] = useState<string>();
  const target = scope ?? project;
  const projects = useWatch(
    () => (scope ? undefined : client.watch("project.list", {})),
    [client, scope],
  );
  const pipelines = useWatch(
    () => (target ? client.watch("pipeline.list", { project: target, next }) : undefined),
    [client, target, next],
  );
  return (
    <div className="space-y-2">
      {!scope && (
        <div>
          <label htmlFor={`${pickerId}-project`}>Project</label>
          <select
            id={`${pickerId}-project`}
            className="input block w-full"
            value={project ?? ""}
            onChange={(event) => {
              setProject(id<"project">().safeParse(event.target.value).data);
              setNext(undefined);
              pick();
            }}
          >
            <option value="">Choose a project</option>
            {projects.is === "ready" &&
              projects.value.map(({ id, name }) => (
                <option key={id} value={id}>
                  {showHiddenChars(name)}
                </option>
              ))}
          </select>
        </div>
      )}
      {projects.is === "failed" && <ProblemsList problems={projects.problems} />}
      {target && (
        <div>
          <label htmlFor={`${pickerId}-pipeline`}>Pipeline</label>
          <select
            id={`${pickerId}-pipeline`}
            className="input block w-full"
            value={pipeline ?? ""}
            onChange={(event) => pick(id<"pipeline">().safeParse(event.target.value).data)}
          >
            <option value="">Choose a pipeline</option>
            {pipelines.is === "ready" &&
              pipelines.value.items.map(({ id, name }) => (
                <option key={id} value={id}>
                  {showHiddenChars(name)}
                </option>
              ))}
          </select>
        </div>
      )}
      {pipelines.is === "ready" && pipelines.value.items.length === 0 && (
        <p>No pipelines in this project.</p>
      )}
      {target && pipelines.is === "loading" && <p role="status">Loading pipelines…</p>}
      {pipelines.is === "failed" && <ProblemsList problems={pipelines.problems} />}
      {next && (
        <button
          className="btn"
          type="button"
          onClick={() => {
            setNext(undefined);
            pick();
          }}
        >
          First pipelines
        </button>
      )}
      {pipelines.is === "ready" && pipelines.value.next && (
        <button
          className="btn"
          type="button"
          onClick={() => {
            setNext(pipelines.value.next);
            pick();
          }}
        >
          More pipelines
        </button>
      )}
    </div>
  );
}

function StartInputs({
  client,
  onRun,
  idea,
  pipeline,
  version,
  rules,
}: Context & {
  idea: Idea;
  pipeline: PipelineId;
  version: number;
  rules: Record<string, InputRule>;
}) {
  const [values, setValues] = useState(() => ideaInputValues(rules, idea));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const check = useStartChecking(client, onRun);
  const inputId = useId();
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  async function start() {
    if (busy) return;
    const pressedAt = Date.now();
    const inputs = collectInputValues(rules, values);
    if (!inputs.ok) return setProblems(inputs.problems);
    setBusy(true);
    setProblems([]);
    check.clearError();
    try {
      const result = await withWaitingConfirmation(
        (confirmWaiting) =>
          client.call("knowledge.idea_start", {
            id: idea.id,
            pipeline,
            inputs: inputs.value,
            version,
            ...(confirmWaiting !== undefined && { confirmWaiting }),
          }),
        confirmWaitingStart,
        () => !active.current,
      );
      if (!active.current || !result) return;
      if (!result.ok) setProblems(result.problems);
      else if (result.value.run) check.started(result.value.run, pressedAt);
      else if (result.value.checking) check.start(result.value.checking, pressedAt);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-3">
      {Object.entries(rules).map(([name, rule]) => (
        <div key={name}>
          <label htmlFor={`${inputId}-${name}`}>
            {showHiddenChars(name)}
            {rule.required && " (required)"}
          </label>
          {rule.type === "boolean" ? (
            <input
              id={`${inputId}-${name}`}
              type="checkbox"
              className="ml-2 w-5 h-5"
              checked={Boolean(values[name])}
              onChange={(event) => setValues({ ...values, [name]: event.target.checked })}
            />
          ) : rule.type === "string" ? (
            <textarea
              id={`${inputId}-${name}`}
              className="input block w-full"
              rows={2}
              value={String(values[name] ?? "")}
              onChange={(event) => setValues({ ...values, [name]: event.target.value })}
            />
          ) : (
            <input
              id={`${inputId}-${name}`}
              type="number"
              step="any"
              className="input block w-full"
              value={String(values[name] ?? "")}
              onChange={(event) => setValues({ ...values, [name]: event.target.value })}
            />
          )}
        </div>
      ))}
      {Object.keys(rules).length === 0 && <p>This pipeline has no inputs.</p>}
      {problems.length > 0 && <ProblemsList problems={problems} />}
      <WaitingStarts client={client} pipeline={pipeline} />
      <CheckingBanner
        run={check.run}
        checking={check.checking && check.offline}
        offline={check.offline}
        error={check.error}
        onRetry={() => check.clearError()}
      />
      <button
        type="button"
        className="btn btn-primary"
        disabled={busy}
        onClick={() => void start()}
      >
        Start run
      </button>
    </div>
  );
}

function IdeaStart({ client, idea, onRun }: Context & { idea: Idea }) {
  const [pipeline, pick] = useState<PipelineId>();
  const selected = useWatch(
    () => (pipeline ? client.watch("pipeline.get", { id: pipeline }) : undefined),
    [client, pipeline],
  );
  const saved =
    selected.is === "ready" && selected.value.id === pipeline ? selected.value : undefined;
  const parsed = saved && pipelineText.read(saved.yaml);
  return (
    <>
      <ChoosePipeline client={client} scope={idea.project} pipeline={pipeline} pick={pick} />
      {pipeline && selected.is === "loading" && <p role="status">Loading inputs…</p>}
      {selected.is === "failed" && <ProblemsList problems={selected.problems} />}
      {parsed && !parsed.ok && <ProblemsList problems={parsed.problems} />}
      {saved && parsed?.ok && (
        <StartInputs
          key={`${saved.id}/${saved.version}`}
          client={client}
          onRun={onRun}
          idea={idea}
          pipeline={saved.id}
          version={saved.version}
          rules={parsed.value.inputs ?? {}}
        />
      )}
    </>
  );
}

function percent(part: number, total: number) {
  return total ? `${Math.round((part * 1000) / total) / 10}%` : "—";
}

function duration(ms: number | null) {
  return ms === null ? "—" : formatDuration(0, ms);
}

function Comparison({
  numbers,
  days,
}: {
  numbers: Operations["knowledge.idea_compare"]["out"];
  days: number;
}) {
  const { before, after, enough, comparedMs } = numbers;
  const rows: [string, (value: IdeaNumbers) => string | number][] = [
    ["Runs", ({ runs }) => runs],
    ["Succeeded", ({ succeeded, runs }) => percent(succeeded, runs)],
    ["Median duration", ({ medianMs }) => duration(medianMs)],
    ["Needed a person", ({ neededPerson, runs }) => `${neededPerson} of ${runs}`],
  ];
  return (
    <>
      {comparedMs < days * 86_400_000 && (
        <p>
          The full period hasn’t passed since Done. Both sides cover the time elapsed since Done.
        </p>
      )}
      {!enough && (
        <p role="status">Too few runs to tell. At least 5 runs are needed on each side.</p>
      )}
      <table className="w-full text-sm text-left">
        <thead>
          <tr>
            <td />
            <th scope="col">Before</th>
            <th scope="col">After</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th className="pr-2 py-1" scope="row">
                {label}
              </th>
              <td>{value(before)}</td>
              <td>{value(after)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

type Change = Extract<
  keyof Operations,
  | "knowledge.idea_done"
  | "knowledge.idea_link"
  | "knowledge.idea_answer"
  | "knowledge.save"
  | "knowledge.decide"
>;

type WriteIdea = <A extends Change>(action: A, input: Operations[A]["in"]) => Promise<boolean>;

function IdeaImpact({
  client,
  idea,
  busy,
  write,
}: {
  client: Client;
  idea: Idea;
  busy: boolean;
  write: WriteIdea;
}) {
  const [pipeline, pick] = useState<PipelineId>();
  const impactId = useId();
  const [days, setDays] = useState<7 | 14 | 30>(7);
  const [verdict, setVerdict] = useState<Operations["knowledge.idea_answer"]["in"]["verdict"]>();
  const [sentence, setSentence] = useState("");
  const [saved, setSaved] = useState(false);
  const stats = useWatch(
    () =>
      pipeline
        ? client.watch("knowledge.idea_compare", { id: idea.id, pipeline, days })
        : undefined,
    [client, idea.id, pipeline, days],
  );
  return (
    <section className="space-y-3" aria-label="Did it help?">
      <h3 className="font-semibold">Did it help?</h3>
      <ChoosePipeline client={client} scope={idea.project} pipeline={pipeline} pick={pick} />
      <div>
        <label htmlFor={`${impactId}-days`}>Days on each side</label>
        <select
          id={`${impactId}-days`}
          className="input block w-full"
          value={days}
          onChange={(event) => setDays(ideaDays.parse(Number(event.target.value)))}
        >
          <option value={7}>7 days</option>
          <option value={14}>14 days</option>
          <option value={30}>30 days</option>
        </select>
      </div>
      {pipeline && stats.is === "loading" && <p role="status">Comparing runs…</p>}
      {stats.is === "failed" && <ProblemsList problems={stats.problems} />}
      {pipeline && stats.is === "ready" && <Comparison numbers={stats.value} days={days} />}
      <form
        className="space-y-2"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!verdict || !sentence.trim() || busy) return;
          if (await write("knowledge.idea_answer", { id: idea.id, verdict, sentence })) {
            setVerdict(undefined);
            setSentence("");
            setSaved(true);
          }
        }}
      >
        <div>
          <label htmlFor={`${impactId}-answer`}>Your answer</label>
          <select
            id={`${impactId}-answer`}
            required
            className="input block w-full"
            value={verdict ?? ""}
            onChange={(event) => {
              setSaved(false);
              setVerdict(ideaVerdict.safeParse(event.target.value).data);
            }}
          >
            <option value="">Choose an answer</option>
            {ideaVerdict.options.map((answer) => (
              <option key={answer} value={answer}>
                {ideaAnswerLabels[answer]}
              </option>
            ))}
          </select>
        </div>
        <label className="block">
          One sentence
          <input
            required
            className="input block w-full"
            value={sentence}
            maxLength={500}
            onChange={(event) => {
              setSaved(false);
              setSentence(event.target.value);
            }}
          />
        </label>
        <button type="submit" className="btn" disabled={busy}>
          Save answer
        </button>
        {saved && <p role="status">Answer saved in the entry’s history.</p>}
      </form>
    </section>
  );
}

function RunChanges({
  run,
  idea,
  onRun,
  write,
  busy,
}: {
  run: IdeaRun;
  idea: KnowledgeId;
  onRun: Context["onRun"];
  write: WriteIdea;
  busy: boolean;
}) {
  const [draft, setDraft] = useState<{ url: string; published?: string }>();
  const address = useRef<HTMLInputElement>(null);
  const editing = draft !== undefined;
  useEffect(() => {
    if (editing) address.current?.focus();
  }, [editing]);
  return (
    <li className="space-y-2 min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        {run.state && (
          <button type="button" className="btn break-all text-left" onClick={() => onRun(run.id)}>
            Run {run.id}
          </button>
        )}
        {run.state && <StateBadge state={run.state} />}
        {!run.state && <span className="break-all">Run {run.id}</span>}
        {run.removed && <span>This run was removed.</span>}
      </div>
      {run.changes.map(({ url, merged, published }) => {
        const href = safeHref(url);
        return (
          <p className="break-all" key={published ?? "manual"}>
            {href === url ? (
              <a href={href} className="underline" target="_blank" rel="noopener noreferrer">
                {showHiddenChars(url)}
              </a>
            ) : (
              showHiddenChars(url)
            )}
            {merged && " · Merged"}{" "}
            {!editing && (
              <button
                type="button"
                className="btn"
                aria-label={`Change request link ${showHiddenChars(url)}`}
                onClick={() => setDraft({ url, published })}
              >
                Change link
              </button>
            )}
          </p>
        );
      })}
      {draft === undefined ? (
        !run.changes.some(({ published }) => published === undefined) && (
          <button type="button" className="btn" onClick={() => setDraft({ url: "" })}>
            Add request link
          </button>
        )
      ) : (
        <form
          className="space-y-2"
          onSubmit={async (event) => {
            event.preventDefault();
            if (
              await write("knowledge.idea_link", {
                id: idea,
                run: run.id,
                change: draft.url,
                published: draft.published,
              })
            )
              setDraft(undefined);
          }}
        >
          <label className="block">
            Pull or merge request address
            <input
              className="input block w-full"
              type="url"
              ref={address}
              maxLength={1000}
              value={draft.url}
              onChange={(event) => setDraft({ ...draft, url: event.target.value })}
            />
          </label>
          <button className="btn" type="submit" disabled={busy}>
            Save link
          </button>{" "}
          <button className="btn" type="button" onClick={() => setDraft(undefined)}>
            Cancel
          </button>
        </form>
      )}
    </li>
  );
}

function IdeaDetail({
  client,
  onRun,
  idea,
  entry,
  show,
  focusHeading,
}: Context & {
  idea?: Idea;
  entry: MemoryDetail;
  show: (id: KnowledgeId) => void;
  focusHeading: () => void;
}) {
  const [review] = useState(() => openMemoryReview(client));
  const reviewing = useWatched(review);
  const [draft, setDraft] = useState<{ version: number; text: ReturnType<typeof memoryFields> }>();
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const write: WriteIdea = async (action, input) => {
    if (busy) return false;
    setBusy(true);
    setProblems([]);
    try {
      const result = await client.call(action, input);
      if (!result.ok) setProblems(result.problems);
      return result.ok;
    } finally {
      setBusy(false);
    }
  };
  const basis = memoryBasis(entry);
  const done = idea?.doneAt;
  const decide = async (decision: "approve" | "reject", edit = reviewing.editing) => {
    if (await review.decide([edit?.basis ?? basis], decision, edit?.text)) focusHeading();
  };

  const markDone = async (id: KnowledgeId, done: boolean) => {
    if (await write("knowledge.idea_done", { id, done })) focusHeading();
  };
  return (
    <>
      {problems.length > 0 && <ProblemsList problems={problems} />}
      {reviewing.problems.length > 0 && <ProblemsList problems={reviewing.problems} />}
      {idea && (
        <>
          {entry.state === "suggested" && (
            <div className="space-y-2">
              {reviewing.rejecting ? (
                <form
                  className="space-y-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void decide("reject");
                  }}
                >
                  <label className="block">
                    Reason (optional)
                    <textarea
                      className="input block w-full"
                      maxLength={4000}
                      value={reviewing.reason}
                      onChange={(event) => review.reason(event.target.value)}
                    />
                  </label>
                  <button className="btn btn-danger" type="submit" disabled={reviewing.busy}>
                    Reject idea
                  </button>{" "}
                  <button className="btn" type="button" onClick={() => review.reject()}>
                    Cancel
                  </button>
                </form>
              ) : reviewing.editing ? (
                <form
                  className="space-y-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void decide("approve");
                  }}
                >
                  <MemoryFields
                    text={reviewing.editing.text}
                    onChange={review.type}
                    label="Idea text"
                  />
                  <button className="btn btn-primary" type="submit" disabled={reviewing.busy}>
                    Approve edited idea
                  </button>{" "}
                  <button className="btn" type="button" onClick={() => review.edit()}>
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <button
                    className="btn btn-primary"
                    type="button"
                    disabled={reviewing.busy}
                    onClick={() => void decide("approve")}
                  >
                    Approve
                  </button>
                  <button
                    className="btn"
                    type="button"
                    disabled={reviewing.busy}
                    onClick={() => review.edit(entry)}
                  >
                    Edit and approve
                  </button>
                  <button
                    className="btn"
                    type="button"
                    disabled={reviewing.busy}
                    onClick={() => review.reject([basis])}
                  >
                    Reject
                  </button>
                </div>
              )}
            </div>
          )}
          {entry.state === "still_true" && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                void write("knowledge.decide", { items: [basis], decision: "still_true" })
              }
            >
              Still true
            </button>
          )}
          {entry.state === "in_use" &&
            (draft ? (
              <form
                className="space-y-2"
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (
                    await write("knowledge.save", {
                      id: entry.id,
                      basedOn: draft.version,
                      project: entry.project,
                      kind: entry.kind,
                      entry: draft.text,
                    })
                  )
                    setDraft(undefined);
                }}
              >
                <MemoryFields
                  text={draft.text}
                  onChange={(text) => setDraft({ ...draft, text })}
                  label="Idea text"
                />
                <button className="btn btn-primary" type="submit" disabled={busy}>
                  Save edit
                </button>{" "}
                <button className="btn" type="button" onClick={() => setDraft(undefined)}>
                  Cancel
                </button>
              </form>
            ) : (
              <button
                className="btn"
                type="button"
                onClick={() => setDraft({ version: entry.version, text: memoryFields(entry) })}
              >
                Edit
              </button>
            ))}
          {entry.state === "in_use" && done === undefined && (
            <>
              <div className="flex flex-wrap gap-2">
                <button
                  className="btn btn-primary"
                  type="button"
                  aria-expanded={starting}
                  onClick={() => setStarting(!starting)}
                >
                  Start a pipeline with this
                </button>
                <button
                  className="btn"
                  type="button"
                  disabled={busy}
                  onClick={() => void markDone(idea.id, true)}
                >
                  Mark done
                </button>
              </div>
              {idea.runs.some((run) => run.changes.some(({ merged }) => merged)) && (
                <p role="status">The connected request was merged. You can mark this idea done.</p>
              )}
              {starting && <IdeaStart client={client} idea={idea} onRun={onRun} />}
            </>
          )}
          {done !== undefined && (
            <>
              <p>
                Done on <time dateTime={new Date(done).toISOString()}>{time(done)}</time>
              </p>
              <button
                className="btn"
                type="button"
                disabled={busy}
                onClick={() => void markDone(idea.id, false)}
              >
                Take back Done
              </button>
              <IdeaImpact key={done} client={client} idea={idea} busy={busy} write={write} />
            </>
          )}
          <h3 className="font-semibold">Runs</h3>
          {idea.runs.length ? (
            <ul className="space-y-3">
              {idea.runs.map((run) => (
                <RunChanges
                  key={run.id}
                  idea={idea.id}
                  run={run}
                  onRun={onRun}
                  write={write}
                  busy={busy}
                />
              ))}
            </ul>
          ) : (
            <p>No runs started from this idea.</p>
          )}
        </>
      )}
      <EntryDetails entry={entry} onRun={onRun} show={show} />
    </>
  );
}

export function IdeasPage({
  client,
  project,
  picked,
  show,
  onHome,
  onKnowledge,
  onRun,
}: Context & {
  project: ProjectId | null;
  picked?: KnowledgeId;
  show: (id?: KnowledgeId) => void;
  onHome: () => void;
  onKnowledge: () => void;
}) {
  const board = useWatch(() => client.watch("knowledge.ideas", { project }), [client, project]);
  const detail = useWatch(
    () => (picked ? client.watch("knowledge.get", { id: picked }) : undefined),
    [client, picked],
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const cards = useRef(new Map<KnowledgeId, HTMLButtonElement>());
  const entry = detail.is === "ready" && detail.value.id === picked ? detail.value : undefined;
  useEffect(() => {
    if (entry?.id) heading.current?.focus();
  }, [entry?.id]);
  const idea = board.is === "ready" ? board.value.find(({ id }) => id === picked) : undefined;
  return (
    <PageShell
      wide
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <button className="btn" type="button" onClick={onKnowledge}>
            Knowledge
          </button>
          <span>/</span>
          <span>Ideas</span>
        </>
      }
    >
      <div className="space-y-4">
        <header>
          <h1 className="text-2xl font-bold">Ideas</h1>
          <p className="text-sm text-[var(--muted)]">
            {project ? "Project ideas" : "Global ideas"}
          </p>
        </header>
        {board.is === "loading" && <p role="status">Loading ideas…</p>}
        {board.is === "failed" && <ProblemsList problems={board.problems} />}
        {board.is === "ready" && (
          <section className="grid gap-3 lg:grid-cols-5" aria-label="Ideas board">
            {Object.entries(columns).map(([column, label]) => (
              <section
                className="min-w-0 space-y-2"
                key={column}
                aria-labelledby={`ideas-${column}`}
              >
                <h2 id={`ideas-${column}`} className="font-semibold">
                  {label}
                </h2>
                {board.value
                  .filter((item) => item.column === column)
                  .map((item) => (
                    <button
                      className="card block w-full text-left p-3 break-words cursor-pointer"
                      type="button"
                      aria-expanded={picked === item.id}
                      key={item.id}
                      ref={(node) => {
                        if (node) cards.current.set(item.id, node);
                        else cards.current.delete(item.id);
                      }}
                      onClick={() => {
                        if (picked === item.id && entry) heading.current?.focus();
                        else show(item.id);
                      }}
                    >
                      {showHiddenChars(item.title)}
                    </button>
                  ))}
              </section>
            ))}
          </section>
        )}
        {picked && (
          <section className="card p-4 space-y-3 max-w-3xl break-words" aria-label="Idea details">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 ref={heading} tabIndex={-1} className="font-bold text-lg">
                {entry ? showHiddenChars(entry.title) : "Idea details"}
              </h2>
              <button
                className="btn"
                type="button"
                onClick={() => {
                  show();
                  cards.current.get(picked)?.focus();
                }}
              >
                Close
              </button>
            </div>
            {!entry && detail.is === "loading" && <p role="status">Loading entry…</p>}
            {detail.is === "failed" && <ProblemsList problems={detail.problems} />}
            {entry && (
              <IdeaDetail
                key={entry.id}
                client={client}
                onRun={onRun}
                idea={idea}
                entry={entry}
                show={show}
                focusHeading={() => heading.current?.focus()}
              />
            )}
          </section>
        )}
      </div>
    </PageShell>
  );
}
