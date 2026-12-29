import { type ConnectionView, type GitHubSettings, githubActions, githubInputs, githubKinds, githubSettings, githubSubscriptions, type TriggerView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { InputRule, PipelineId, ProjectId } from "@runvo/core";
import { openTriggerList, showHiddenChars } from "@runvo/screens";
import { useEffect, useState } from "react";
import { ProblemsList } from "./components";
import { TriggerStart } from "./TriggerStart";
import { useScreen } from "./useScreen";

const button = "btn text-xs min-h-[44px] sm:min-h-[34px]";
const border = { borderColor: "var(--line)" };
const kinds = { pr: "Pull requests", push: "Pushes", issue: "Issues", label: "Labels", comment: "Comments", review: "Reviews" };
const defaults: GitHubSettings = { name: "", repository: "", connection: "", filter: { kinds: ["pr"], actions: ["opened", "updated"] }, paths: {} };
const split = (value: string) =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

function Setup({ item, secret, done }: { item: Pick<TriggerView, "settings" | "address" | "connected">; secret?: string; done?: () => void }) {
  const settings = githubSettings.safeParse(item.settings);
  if (!settings.success) return null;
  return (
    <div className="space-y-2 text-xs">
      <ol className="list-decimal pl-5 space-y-2">
        <li>
          <strong>Payload URL</strong>
          {item.address ? (
            <code className="block break-all select-all">{item.address}</code>
          ) : (
            <p>
              Run <code>./hooks on</code> on your Runvo installation to get a public URL.
            </p>
          )}
        </li>
        <li>
          <strong>Content type</strong> <code>application/json</code>
        </li>
        <li>
          <strong>Secret</strong>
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
        <li>
          <strong>SSL verification</strong> Enable SSL verification.
        </li>
        <li>
          <strong>Events</strong> Choose “Let me select individual events.” Tick {githubSubscriptions(settings.data.filter).join(", ")}.
        </li>
        <li>
          <strong>Active</strong> Leave checked, then choose “Add webhook.”
        </li>
      </ol>
      <p>{item.connected ? "Connected" : "Waiting for GitHub’s connection test."}</p>
    </div>
  );
}

export function GitHubSection({ client, project, pipeline, inputRules }: { client: Client; project: ProjectId; pipeline: PipelineId; inputRules: Record<string, InputRule> }) {
  const { screen, state } = useScreen(() => openTriggerList(client, { project, pipeline }, "github"), [client, project, pipeline]);
  const [connections, setConnections] = useState<ConnectionView[]>([]);
  const [draft, setDraft] = useState<GitHubSettings>();
  const [editing, setEditing] = useState<TriggerView>();
  const [credential, setCredential] = useState<{ id: TriggerView["id"]; settings: TriggerView["settings"]; value: string }>();
  const [authorProblem, setAuthorProblem] = useState(false);
  const [deleting, setDeleting] = useState<TriggerView>();
  const [lists, setLists] = useState({ branches: "", labels: "", authors: "" });

  useEffect(() => {
    let live = true;
    void client.call("connection.list", {}).then((result) => {
      if (live && result.ok) setConnections(result.value.filter((item) => item.kind === "github"));
    });
    return () => {
      live = false;
    };
  }, [client]);

  function edit(item?: TriggerView) {
    const parsed = item && githubSettings.safeParse(item.settings);
    const settings = parsed?.success ? parsed.data : { ...defaults, connection: connections[0]?.name ?? "" };
    setAuthorProblem(false);
    setEditing(item);
    setDraft(settings);
    setLists({ branches: settings.filter.branches?.join(", ") ?? "", labels: settings.filter.labels?.join(", ") ?? "", authors: settings.filter.authors?.join(", ") ?? "" });
  }

  async function save(settings: GitHubSettings, item?: TriggerView, rotate = false) {
    const result = await screen?.save({ id: item?.id, pipeline, kind: "github", on: item?.on ?? true, settings: { ...settings, rotate } });
    if (result?.ok) {
      const { id, settings, credential } = result.value;
      if (credential) setCredential({ id, settings, value: credential });
      setDraft(undefined);
    }
  }

  const saving = state?.saving ?? false;
  return (
    <section aria-label="GitHub" className="card p-5 flex flex-col gap-4 mt-6 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-bold">GitHub</h2>
        {!draft ? (
          <button type="button" className={button} onClick={() => edit()}>
            Add GitHub trigger
          </button>
        ) : null}
      </div>
      <ProblemsList problems={state?.problems ?? []} />
      {credential ? (
        <div className="rounded-lg border p-3.5" style={border} role="status">
          <Setup item={state?.items.find((item) => item.id === credential.id) ?? { settings: credential.settings }} secret={credential.value} done={() => setCredential(undefined)} />
        </div>
      ) : null}
      {draft ? (
        <form
          className="rounded-lg border p-3.5 space-y-3"
          style={border}
          aria-label="GitHub trigger settings"
          onSubmit={(event) => {
            event.preventDefault();
            const { branches, labels, authors } = lists;
            const list = (value: string) => (split(value).length ? split(value) : undefined);
            const ids = list(authors);
            if (ids?.some((part) => !/^\d+$/.test(part) || !Number.isSafeInteger(Number(part)) || Number(part) <= 0)) {
              setAuthorProblem(true);
              return;
            }
            void save({ ...draft, filter: { ...draft.filter, branches: list(branches), labels: list(labels), authors: ids?.map(Number) } }, editing);
          }}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="text-xs font-semibold">
              Name
              <input className="input text-sm" required maxLength={100} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="text-xs font-semibold">
              Repository
              <input className="input text-sm" required placeholder="owner/repository" value={draft.repository} onChange={(e) => setDraft({ ...draft, repository: e.target.value })} />
            </label>
            <label className="text-xs font-semibold">
              GitHub connection
              <select className="input text-sm" required value={draft.connection} onChange={(e) => setDraft({ ...draft, connection: e.target.value })}>
                <option value="">Choose a connection</option>
                {connections.map((item) => (
                  <option value={item.name} key={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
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
                {key === "authors" && authorProblem ? <span role="alert">Enter positive numeric GitHub account IDs, separated by commas.</span> : null}
              </label>
            ))}
            <label className="text-xs font-semibold">
              Comment begins with
              <input
                className="input text-sm"
                placeholder="Optional, e.g. /review"
                value={draft.filter.commentBeginsWith ?? ""}
                onChange={(e) => setDraft({ ...draft, filter: { ...draft.filter, commentBeginsWith: e.target.value || undefined } })}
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
                      const selected = e.target.checked ? [...current, kind] : current.filter((value) => value !== kind);
                      setDraft({ ...draft, filter: { ...draft.filter, kinds: selected } });
                    }}
                  />
                  {kinds[kind]}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend className="text-xs font-semibold">Actions (leave empty for all)</legend>
            <div className="flex flex-wrap gap-x-3">
              {githubActions.map((action) => (
                <label className="flex items-center gap-1 min-h-[44px] text-xs capitalize" key={action}>
                  <input
                    type="checkbox"
                    checked={draft.filter.actions?.includes(action) ?? false}
                    onChange={(e) => {
                      const current = draft.filter.actions ?? [];
                      const selected = e.target.checked ? [...current, action] : current.filter((value) => value !== action);
                      setDraft({ ...draft, filter: { ...draft.filter, actions: selected.length ? selected : undefined } });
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
                    const paths = Object.fromEntries(Object.entries(draft.paths).filter(([input]) => input !== name));
                    const source = githubInputs.find((value) => value === e.target.value);
                    if (source) Object.defineProperty(paths, name, { value: source, enumerable: true });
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
              Save GitHub trigger
            </button>
            <button className={button} type="button" onClick={() => setDraft(undefined)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {state?.items.map((item) => (
        <div key={item.id} className="rounded-lg border p-3.5 space-y-3 min-w-0" style={border}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-sm break-all">{showHiddenChars(String(item.settings.name))}</h3>
            <div className="flex flex-wrap gap-2">
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={item.on} disabled={saving} onChange={(e) => void screen?.switch(item.id, e.target.checked)} />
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
                  const settings = githubSettings.safeParse(item.settings);
                  if (settings.success) void save(settings.data, item, true);
                }}
              >
                Make new secret
              </button>
              <button className={`${button} btn-danger`} type="button" onClick={() => setDeleting(item)}>
                Delete
              </button>
            </div>
          </div>
          {deleting?.id === item.id ? (
            <div role="alertdialog" aria-label="Confirm delete GitHub trigger" className="flex flex-wrap gap-2 text-sm">
              <p className="w-full">Delete this GitHub trigger?</p>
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
              {item.connected ? "Connected" : "Set up webhook"} · {showHiddenChars(String(item.settings.repository))}
            </summary>
            <Setup item={item} />
          </details>
          {item.calls?.length ? (
            <ul aria-label="Recent GitHub events" className="space-y-2 text-xs">
              {item.calls.map((call) => (
                <TriggerStart key={call.id} call={call} release={(start) => void screen?.release(call.id, start)} />
              ))}
            </ul>
          ) : null}
        </div>
      ))}
      {state?.more ? (
        <button type="button" className={`${button} self-start`} onClick={() => screen?.more()}>
          More GitHub triggers
        </button>
      ) : null}
    </section>
  );
}
