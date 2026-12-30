import {
  type ConnectionView,
  type GitHubSettings,
  githubActions,
  githubInputs,
  githubKinds,
  githubSettings,
  githubSubscriptions,
  gitlabSettings,
  gitlabSubscriptions,
  programTriggerSave,
  type TriggerView,
} from "@runvo/api";
import type { Client } from "@runvo/client";
import type { EventProvider, InputRule, PipelineId, ProjectId } from "@runvo/core";
import { openTriggerList, showHiddenChars } from "@runvo/screens";
import { useEffect, useRef, useState } from "react";
import { ProblemsList, preparedDraft, useTriggerTarget } from "./components";
import { TriggerStart } from "./TriggerStart";
import { useScreen } from "./useScreen";

const button = "btn text-xs min-h-[44px] sm:min-h-[34px]";
const border = { borderColor: "var(--line)" };

const kinds = {
  pr: "Pull requests",
  push: "Pushes",
  issue: "Issues",
  label: "Labels",
  comment: "Comments",
  review: "Reviews",
};

const gitlabActions: Record<
  (typeof githubKinds)[number],
  readonly (typeof githubActions)[number][]
> = {
  pr: ["opened", "updated", "reopened", "closed"],
  push: ["pushed"],
  issue: ["opened", "reopened", "edited"],
  label: ["added"],
  comment: ["created", "edited"],
  review: ["approved", "unapproved"],
};

const defaults: GitHubSettings = {
  name: "",
  repository: "",
  connection: "",
  filter: { kinds: ["pr"], actions: ["opened", "updated"] },
  paths: {},
};

const split = (value: string) =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

const providers = {
  github: {
    name: "GitHub",
    settings: githubSettings,
    subscriptions: githubSubscriptions,
    path: "Repository",
    example: "owner/repository",
  },
  gitlab: {
    name: "GitLab",
    settings: gitlabSettings,
    subscriptions: gitlabSubscriptions,
    path: "Project path",
    example: "group/subgroup/project",
  },
};

function Setup({
  kind,
  item,
  secret,
  done,
}: {
  kind: EventProvider;
  item: Pick<TriggerView, "settings" | "address" | "connected">;
  secret?: string;
  done?: () => void;
}) {
  const provider = providers[kind];
  const settings = provider.settings.safeParse(item.settings);
  if (!settings.success) return null;
  const gitlab = kind === "gitlab";
  const ssl = (
    <li>
      <strong>SSL verification</strong> Enable SSL verification.
    </li>
  );
  return (
    <div className="space-y-2 text-xs">
      <ol className="list-decimal pl-5 space-y-2">
        <li>
          <strong>{gitlab ? "URL" : "Payload URL"}</strong>
          {item.address ? (
            <code className="block break-all select-all">{item.address}</code>
          ) : (
            <p>
              Run <code>./hooks on</code> on your Runvo installation to get a public URL.
            </p>
          )}
        </li>
        {!gitlab ? (
          <li>
            <strong>Content type</strong> <code>application/json</code>
          </li>
        ) : null}
        <li>
          <strong>{gitlab ? "Secret token" : "Secret"}</strong>
          {secret ? (
            <>
              <p>Copy this secret now. Runvo shows it only once.</p>
              <code className="block break-all select-all">{secret}</code>
              <button type="button" className={button} onClick={done}>
                Done
              </button>
            </>
          ) : (
            <p>Use the secret shown when you saved the trigger or make a new one.</p>
          )}
        </li>
        {!gitlab && ssl}
        <li>
          <strong>{gitlab ? "Trigger" : "Events"}</strong>{" "}
          {!gitlab && "Choose “Let me select individual events.” "}Tick{" "}
          {provider.subscriptions(settings.data.filter).join(", ")}.
          {gitlab &&
          settings.data.filter.kinds.some((kind) => kind === "issue" || kind === "label") ? (
            <p>Older GitLab versions call work item events “Issue events.”</p>
          ) : null}
        </li>
        {gitlab ? (
          ssl
        ) : (
          <li>
            <strong>Active</strong> Leave checked, then choose “Add webhook.”
          </li>
        )}
      </ol>
      <p>{item.connected ? "Connected" : `Waiting for ${provider.name}’s connection test.`}</p>
    </div>
  );
}

/** The time alone today, with the date for any other day. */
function sinceWords(at: number) {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, {
    ...(!today && { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

export function RepositoryTriggerSection({
  kind,
  client,
  project,
  pipeline,
  inputRules,
  reviewOrigin,
}: {
  kind: EventProvider;
  client: Client;
  project: ProjectId;
  pipeline: PipelineId;
  inputRules: Record<string, InputRule>;
  reviewOrigin?: string | undefined;
}) {
  const provider = providers[kind];
  const { name } = provider;
  const { screen, state } = useScreen(
    () => openTriggerList(client, { project, pipeline }, kind),
    [client, project, pipeline, kind],
  );
  useTriggerTarget(state?.items);
  const [connections, setConnections] = useState<ConnectionView[]>([]);
  const [draft, setDraft] = useState<GitHubSettings>();
  const review = !!reviewOrigin && Object.hasOwn(inputRules, "pr_url");
  const reviewConnections = connections.filter(
    ({ address, on, state }) => address === reviewOrigin && on && state !== "broken",
  );
  const [newOff, setNewOff] = useState(false);
  const [editing, setEditing] = useState<TriggerView>();
  const [rotateDraft, setRotateDraft] = useState(false);
  const opened = useRef(false);
  const [credential, setCredential] = useState<{ item: TriggerView; value: string }>();
  const [authorProblem, setAuthorProblem] = useState(false);
  const [deleting, setDeleting] = useState<TriggerView>();
  const [lists, setLists] = useState({ branches: "", labels: "", authors: "" });

  useEffect(() => {
    let live = true;
    void client.call("connection.list", {}).then((result) => {
      if (live && result.ok) setConnections(result.value.filter((item) => item.kind === kind));
    });
    return () => {
      live = false;
    };
  }, [client, kind]);

  useEffect(() => {
    if (opened.current) return;
    const target = new URLSearchParams(window.location.search).get("trigger");
    if (!target) return;
    const item = state?.items?.find(({ id }) => id === target);
    if (!item && target !== kind) return;
    const draft = preparedDraft();
    const parsed = programTriggerSave.safeParse({
      ...(typeof draft === "object" && draft),
      id: item?.id,
      pipeline,
    }).data;
    if (!parsed || parsed.kind !== kind) return;
    opened.current = true;
    const { rotate, ...settings } = parsed.settings;
    setNewOff(!(parsed.on ?? item?.on ?? true));
    setRotateDraft(rotate === true);
    setEditing(item);
    setDraft(settings);
    setLists({
      branches: settings.filter.branches?.join(", ") ?? "",
      labels: settings.filter.labels?.join(", ") ?? "",
      authors: settings.filter.authors?.join(", ") ?? "",
    });
  }, [kind, pipeline, state?.items]);

  function edit(item?: TriggerView) {
    setRotateDraft(false);
    const parsed = item && provider.settings.safeParse(item.settings);
    const settings = parsed?.success
      ? parsed.data
      : {
          ...defaults,
          connection: (review ? reviewConnections : connections)[0]?.name ?? "",
          ...(review && { name: "Review a pull request", paths: { pr_url: "pr.url" as const } }),
        };
    setAuthorProblem(false);
    setNewOff(!item && review);
    setEditing(item);
    const actions = settings.filter.actions?.filter((action) =>
      settings.filter.kinds.some((event) => gitlabActions[event].includes(action)),
    );
    setDraft(
      kind === "gitlab"
        ? {
            ...settings,
            filter: { ...settings.filter, actions: actions?.length ? actions : undefined },
          }
        : settings,
    );
    setLists({
      branches: settings.filter.branches?.join(", ") ?? "",
      labels: settings.filter.labels?.join(", ") ?? "",
      authors: settings.filter.authors?.join(", ") ?? "",
    });
  }

  async function save(settings: GitHubSettings, item?: TriggerView, rotate = false) {
    const result = await screen?.save({
      id: item?.id,
      pipeline,
      kind,
      on: item ? (rotateDraft ? !newOff : item.on) : !newOff,
      settings: { ...settings, rotate: rotate || rotateDraft },
    });
    if (result?.ok) {
      const { credential, ...item } = result.value;
      if (credential) setCredential({ item, value: credential });
      setDraft(undefined);
    }
  }

  const saving = state?.saving ?? false;
  return (
    <section
      id={`pipeline-${kind}-trigger`}
      aria-label={name}
      className="card p-5 flex flex-col gap-4 mt-6 min-w-0"
      tabIndex={-1}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-bold">{name}</h2>
        {!draft ? (
          <button
            type="button"
            className={button}
            disabled={review && !reviewConnections.length}
            onClick={() => edit()}
          >
            {review ? `Add ${name} review trigger (off)` : `Add ${name} trigger`}
          </button>
        ) : null}
      </div>
      {review && !reviewConnections.length ? (
        <p role="status" className="text-sm">
          Add an active {name} connection for {reviewOrigin} to set up this review trigger.
        </p>
      ) : null}
      <ProblemsList problems={state?.problems ?? []} />
      {credential ? (
        <div className="rounded-lg border p-3.5" style={border} role="status">
          <Setup
            kind={kind}
            item={state?.items.find((item) => item.id === credential.item.id) ?? credential.item}
            secret={credential.value}
            done={() => setCredential(undefined)}
          />
        </div>
      ) : null}
      {draft ? (
        <form
          className="rounded-lg border p-3.5 space-y-3"
          style={border}
          aria-label={`${name} trigger settings`}
          onSubmit={(event) => {
            event.preventDefault();
            const { branches, labels, authors } = lists;
            const list = (value: string) => (split(value).length ? split(value) : undefined);
            const ids = list(authors);
            if (
              ids?.some(
                (part) =>
                  !/^\d+$/.test(part) || !Number.isSafeInteger(Number(part)) || Number(part) <= 0,
              )
            ) {
              setAuthorProblem(true);
              return;
            }
            void save(
              {
                ...draft,
                filter: {
                  ...draft.filter,
                  branches: list(branches),
                  labels: list(labels),
                  authors: ids?.map(Number),
                },
              },
              editing,
            );
          }}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="text-xs font-semibold">
              Name
              <input
                className="input text-sm"
                required
                maxLength={100}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label className="text-xs font-semibold">
              {provider.path}
              <input
                className="input text-sm"
                required
                placeholder={provider.example}
                value={draft.repository}
                onChange={(e) => setDraft({ ...draft, repository: e.target.value })}
              />
            </label>
            <label className="text-xs font-semibold">
              {name} connection
              <select
                className="input text-sm"
                required
                value={draft.connection}
                onChange={(e) => setDraft({ ...draft, connection: e.target.value })}
              >
                <option value="">Choose a connection</option>
                {(review ? reviewConnections : connections).map((item) => (
                  <option value={item.name} key={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="text-xs font-semibold space-y-2">
              {draft.holdAfterMinutes !== "never" && (
                <label>
                  Hold recovered messages older than (minutes)
                  <input
                    className="input text-sm"
                    type="number"
                    min={1}
                    max={10080}
                    required
                    value={
                      Number.isNaN(draft.holdAfterMinutes) ? "" : (draft.holdAfterMinutes ?? 60)
                    }
                    onChange={(e) =>
                      setDraft({ ...draft, holdAfterMinutes: e.target.valueAsNumber })
                    }
                  />
                </label>
              )}
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={draft.holdAfterMinutes === "never"}
                  onChange={(e) =>
                    setDraft({ ...draft, holdAfterMinutes: e.target.checked ? "never" : 60 })
                  }
                />
                Never hold based on age
              </label>
            </div>
            {(["branches", "labels", "authors"] as const).map((key) => (
              <label className="text-xs font-semibold capitalize" key={key}>
                {key === "authors" ? "Author IDs" : key}
                <input
                  className="input text-sm"
                  placeholder="Optional, comma-separated"
                  value={lists[key]}
                  aria-invalid={key === "authors" && authorProblem}
                  onChange={(e) => {
                    if (key === "authors") setAuthorProblem(false);
                    setLists({ ...lists, [key]: e.target.value });
                  }}
                />
                {key === "authors" && authorProblem ? (
                  <span role="alert">
                    Enter positive numeric {name} account IDs, separated by commas.
                  </span>
                ) : null}
              </label>
            ))}
            <label className="text-xs font-semibold">
              Comment begins with
              <input
                className="input text-sm"
                placeholder="Optional, e.g. /review"
                value={draft.filter.commentBeginsWith ?? ""}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    filter: { ...draft.filter, commentBeginsWith: e.target.value || undefined },
                  })
                }
              />
            </label>
          </div>
          <fieldset>
            <legend className="text-xs font-semibold">Event kinds</legend>
            <div className="flex flex-wrap gap-x-3">
              {githubKinds.map((kind) => (
                <label className="flex items-center gap-1 min-h-[44px] text-xs" key={kind}>
                  <input
                    type="checkbox"
                    checked={draft.filter.kinds?.includes(kind) ?? false}
                    onChange={(e) => {
                      const current = draft.filter.kinds ?? [];
                      const selected = e.target.checked
                        ? [...current, kind]
                        : current.filter((value) => value !== kind);
                      const filter = { ...draft.filter, kinds: selected };
                      if (name === "GitLab" && filter.actions) {
                        // Keep what was chosen. An added event brings its main action, or it would
                        // start nothing.
                        const actions = filter.actions.filter((action) =>
                          selected.some((event) => gitlabActions[event].includes(action)),
                        );
                        const main = gitlabActions[kind][0];
                        if (
                          e.target.checked &&
                          main &&
                          !actions.some((action) => gitlabActions[kind].includes(action))
                        )
                          actions.push(main);
                        filter.actions = actions.length ? actions : undefined;
                      }
                      setDraft({ ...draft, filter });
                    }}
                  />
                  {kind === "pr" && name === "GitLab" ? "Merge requests" : kinds[kind]}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend className="text-xs font-semibold">Actions (leave empty for all)</legend>
            <div className="flex flex-wrap gap-x-3">
              {githubActions
                .filter(
                  (action) =>
                    kind === "github" ||
                    draft.filter.kinds.some((event) => gitlabActions[event].includes(action)),
                )
                .map((action) => (
                  <label
                    className="flex items-center gap-1 min-h-[44px] text-xs capitalize"
                    key={action}
                  >
                    <input
                      type="checkbox"
                      checked={draft.filter.actions?.includes(action) ?? false}
                      onChange={(e) => {
                        const current = draft.filter.actions ?? [];
                        const selected = e.target.checked
                          ? [...current, action]
                          : current.filter((value) => value !== action);
                        setDraft({
                          ...draft,
                          filter: {
                            ...draft.filter,
                            actions: selected.length ? selected : undefined,
                          },
                        });
                      }}
                    />
                    {action}
                  </label>
                ))}
            </div>
          </fieldset>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {Object.keys(inputRules).map((name) => (
              <label className="text-xs font-semibold" key={name}>
                {showHiddenChars(name)}
                <select
                  className="input text-sm font-mono"
                  value={draft.paths[name] ?? ""}
                  onChange={(e) => {
                    const paths = Object.fromEntries(
                      Object.entries(draft.paths).filter(([input]) => input !== name),
                    );
                    const source = githubInputs.find((value) => value === e.target.value);
                    if (source)
                      Object.defineProperty(paths, name, { value: source, enumerable: true });
                    setDraft({ ...draft, paths });
                  }}
                >
                  <option value="">Use pipeline default</option>
                  {githubInputs.map((source) => (
                    <option key={source}>{source}</option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <button className={`${button} btn-primary`} type="submit" disabled={saving}>
              Save {name} trigger
            </button>
            <button className={button} type="button" onClick={() => setDraft(undefined)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {state?.items.map((item) => (
        <div
          key={item.id}
          id={`trigger-${item.id}`}
          tabIndex={-1}
          className="rounded-lg border p-3.5 space-y-3 min-w-0 scroll-mt-20"
          style={border}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-sm break-all">
              {showHiddenChars(String(item.settings.name))}
            </h3>
            <div className="flex flex-wrap gap-2">
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={item.on}
                  disabled={saving}
                  onChange={(e) => void screen?.switch(item.id, e.target.checked)}
                />
                {item.on ? "On" : "Off"}
              </label>
              <button className={button} type="button" onClick={() => edit(item)}>
                Edit
              </button>
              <button
                className={button}
                type="button"
                disabled={saving}
                onClick={() => {
                  const settings = provider.settings.safeParse(item.settings);
                  if (settings.success) void save(settings.data, item, true);
                }}
              >
                Make new secret
              </button>
              <button
                className={`${button} btn-danger`}
                type="button"
                onClick={() => setDeleting(item)}
              >
                Delete
              </button>
            </div>
          </div>
          {deleting?.id === item.id ? (
            <div
              role="alertdialog"
              aria-label={`Confirm delete ${name} trigger`}
              className="flex flex-wrap gap-2 text-sm"
            >
              <p className="w-full">Delete this {name} trigger?</p>
              <button
                className={`${button} btn-danger`}
                type="button"
                disabled={saving}
                onClick={async () => {
                  if ((await screen?.remove(item.id))?.ok) setDeleting(undefined);
                }}
              >
                Delete trigger
              </button>
              <button className={button} type="button" onClick={() => setDeleting(undefined)}>
                Cancel
              </button>
            </div>
          ) : null}
          <details className="text-xs">
            <summary className="cursor-pointer py-2">
              {item.connected ? "Connected" : "Set up webhook"} ·{" "}
              {showHiddenChars(String(item.settings.repository))}
            </summary>
            <Setup kind={kind} item={item} />
          </details>
          <div className="space-y-2 text-xs">
            <p>
              {item.recovery?.lastAt === undefined
                ? "Webhook history has not been checked yet."
                : `Last checked ${new Date(item.recovery.lastAt).toLocaleString()}.`}{" "}
              Messages fetched: {item.recovery?.fetched ?? 0}.
            </p>
            {item.recovery?.problem && <p role="status">{item.recovery.problem}</p>}
            {item.recovery?.missing && (
              <p role="status">
                Webhook messages have been missing since{" "}
                {new Date(item.recovery.missing.since).toLocaleString()}.
                {item.recovery.missing.oversized && " A message was too large."}
              </p>
            )}
            {item.recovery?.fetchedOnly && (
              <p role="status">
                {name} couldn't deliver {item.recovery.fetchedOnly.count}{" "}
                {item.recovery.fetchedOnly.count === 1 ? "message" : "messages"} since{" "}
                {sinceWords(item.recovery.fetchedOnly.since)}. Runvo fetched{" "}
                {item.recovery.fetchedOnly.count === 1 ? "it" : "them"}.{" "}
                {item.recovery.fetchedOnly.rejected
                  ? "Check the webhook URL and secret."
                  : "Check the public address."}
              </p>
            )}
            {item.recovery?.gap && (
              <div role="status">
                <p>
                  Messages may be missing from {new Date(item.recovery.gap.from).toLocaleString()}{" "}
                  to {new Date(item.recovery.gap.to).toLocaleString()}.
                </p>
                <button
                  className={button}
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    if (item.recovery?.gap) void screen?.acknowledgeGap(item.id, item.recovery.gap);
                  }}
                >
                  I know
                </button>
              </div>
            )}
            <button
              className={button}
              type="button"
              disabled={saving || !item.on || !item.address}
              onClick={() => void screen?.check(item.id)}
            >
              Check now
            </button>
          </div>
          {item.calls?.length ? (
            <ul aria-label={`Recent ${name} events`} className="space-y-2 text-xs">
              {item.calls.map((call) => (
                <TriggerStart
                  key={call.id}
                  call={call}
                  startLabel={kind === "gitlab" ? "Try again" : undefined}
                  release={(start) => void screen?.release(call.id, start)}
                />
              ))}
            </ul>
          ) : null}
        </div>
      ))}
      {state?.more ? (
        <button type="button" className={`${button} self-start`} onClick={() => screen?.more()}>
          More {name} triggers
        </button>
      ) : null}
    </section>
  );
}
