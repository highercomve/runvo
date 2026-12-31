import { inputs, type Operations } from "@runvo/api";
import type { Client } from "@runvo/client";
import {
  type Problem,
  type ProjectId,
  type WebhookResult,
  type WebhookView,
  webhookEndings,
} from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { useEffect, useRef, useState } from "react";
import { ProblemsList, preparedDraft } from "./components";
import { useNow } from "./RunCards";
import { useWatch } from "./useScreen";

type Save = Operations["notification.webhook_save"]["in"];
type Draft = Omit<Save, "project" | "address"> & { address: string };

const empty: Draft = {
  name: "",
  address: "",
  ownNetwork: false,
  sign: false,
  waits: false,
  pipelines: "all",
  endings: [...webhookEndings],
};

function resultText(last: WebhookResult, now: number) {
  const minutes = Math.max(0, Math.floor((now - last.at) / 60_000));
  const ago =
    minutes === 0
      ? "just now"
      : minutes < 60
        ? `${minutes} min ago`
        : new Date(last.at).toLocaleString();
  if (typeof last.status === "number" && last.status >= 200 && last.status < 300)
    return `Reached ${ago}`;
  const result =
    last.status === "no_answer"
      ? "No answer"
      : last.status === "blocked"
        ? "Address refused"
        : `Refused: ${last.status}`;
  return last.retryAt === undefined
    ? `${result} · ${ago}`
    : `${result} · ${ago}, trying again at ${new Date(last.retryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

export function ProjectWebhooks({ client, project }: { client: Client; project: ProjectId }) {
  const list = useWatch(
    () => client.watch("notification.webhook_list", { project }),
    [client, project],
  );
  const now = useNow(30_000);
  const [editing, setDraft] = useState<Draft>();
  const draft =
    editing && list.is === "ready" && editing.pipelines !== "all"
      ? {
          ...editing,
          pipelines: editing.pipelines.filter((id) =>
            list.value.pipelines.some((pipeline) => pipeline.id === id),
          ),
        }
      : editing;
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [secret, setSecret] = useState<string>();
  const [note, setNote] = useState("");
  const [remove, setRemove] = useState<WebhookView>();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || list.is !== "ready") return;
    const query = new URLSearchParams(window.location.search);
    const target = query.get("webhook");
    if (!target) return;
    const row = list.value.addresses.find(({ id }) => id === target);
    if (!row && target !== "new") return;
    opened.current = true;
    if (row && query.get("removeWebhook") === "true") {
      setRemove(row);
      return;
    }
    const prepared = preparedDraft();
    const parsed = inputs["notification.webhook_save"]
      .omit({ address: true })
      .safeParse({ ...(typeof prepared === "object" && prepared), project, id: row?.id }).data;
    if (parsed) {
      const { project: _project, ...draft } = parsed;
      setDraft({ ...draft, address: "" });
    } else if (row) {
      const { id, name, ownNetwork, sign, waits, chatSecrets, pipelines, endings } = row;
      setDraft({ id, name, ownNetwork, sign, waits, chatSecrets, pipelines, endings, address: "" });
    } else setDraft(empty);
  }, [list, project]);

  function edit(row?: WebhookView) {
    const { id, name, ownNetwork, sign, waits, chatSecrets, pipelines, endings } = row ?? empty;
    setDraft({ id, name, address: "", ownNetwork, sign, waits, chatSecrets, pipelines, endings });
    setProblems([]);
    setNote("");
  }

  async function write(action: "test" | "switch" | "delete", row: WebhookView) {
    setBusy(true);
    setProblems([]);
    setNote("");
    try {
      const result =
        action === "switch"
          ? await client.call("notification.webhook_switch", { project, id: row.id, on: !row.on })
          : await client.call(
              action === "test" ? "notification.webhook_test" : "notification.webhook_delete",
              { project, id: row.id },
            );
      if (!result.ok) setProblems(result.problems);
      else if (action === "test") setNote("Test queued.");
      else if (draft?.id === row.id) setDraft(undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2" aria-labelledby="project-webhooks">
      <h2 id="project-webhooks" className="text-lg font-bold">
        When a run ends
      </h2>
      {remove && (
        <div
          role="alertdialog"
          aria-label="Confirm webhook deletion"
          className="card p-4 space-y-2"
        >
          <p>Delete {showHiddenChars(remove.name)} and its credentials?</p>
          <button
            className="btn btn-danger"
            type="button"
            disabled={busy}
            onClick={() => void write("delete", remove).then(() => setRemove(undefined))}
          >
            Delete webhook
          </button>
          <button className="btn" type="button" onClick={() => setRemove(undefined)}>
            Cancel
          </button>
        </div>
      )}
      {list.is === "loading" && <p className="text-sm">Loading addresses…</p>}
      {list.is === "failed" && <ProblemsList problems={list.problems} />}
      {list.is === "ready" && (
        <div className="card p-4 space-y-4 min-w-0">
          {list.value.standby && (
            <p className="text-sm">Go live before turning on addresses or sending a test.</p>
          )}
          {list.value.addresses.length === 0 && (
            <p className="text-sm">Add a web address to receive run notifications.</p>
          )}
          {list.value.addresses.map((row) => (
            <div key={row.id} className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-semibold break-all">
                  {showHiddenChars(row.name)}{" "}
                  <span className="text-sm font-normal">· {row.on ? "On" : "Off"}</span>
                </p>
                <p className="text-sm break-all">
                  {row.host} ···{showHiddenChars(row.lastFour)}
                </p>
                <p className="text-sm" style={{ color: "var(--muted)" }}>
                  {row.last ? resultText(row.last, now) : "No deliveries yet"}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  className="btn text-sm min-h-[44px]"
                  type="button"
                  disabled={busy}
                  onClick={() => edit(row)}
                >
                  Edit
                </button>
                <button
                  className="btn text-sm min-h-[44px]"
                  type="button"
                  disabled={busy || !row.on || list.value.standby}
                  onClick={() => void write("test", row)}
                >
                  Send a test
                </button>
                <button
                  className="btn text-sm min-h-[44px]"
                  type="button"
                  disabled={busy || (!row.on && list.value.standby)}
                  onClick={() => void write("switch", row)}
                >
                  {row.on ? "Turn off" : "Turn on"}
                </button>
                <button
                  className="btn text-sm min-h-[44px]"
                  type="button"
                  disabled={busy}
                  onClick={() => void write("delete", row)}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
          {draft ? (
            <form
              className="space-y-3 pt-2"
              onSubmit={async (event) => {
                event.preventDefault();
                if (busy) return;
                setBusy(true);
                setProblems([]);
                const { address, ...fields } = draft;
                try {
                  const saved = await client.call("notification.webhook_save", {
                    project,
                    ...fields,
                    ...(address && { address }),
                  });
                  if (!saved.ok) setProblems(saved.problems);
                  else {
                    setDraft(undefined);
                    setSecret(saved.value.signingSecret);
                  }
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label className="block space-y-1">
                <span className="block text-sm font-semibold">Name</span>
                <input
                  className="input w-full max-w-xl"
                  required
                  maxLength={100}
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </label>
              <label className="block space-y-1">
                <span className="block text-sm font-semibold">
                  {draft.id ? "Replace web address (optional)" : "Web address"}
                </span>
                <input
                  className="input w-full max-w-xl"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  required={!draft.id}
                  maxLength={2048}
                  value={draft.address}
                  onChange={(event) => setDraft({ ...draft, address: event.target.value })}
                />
              </label>
              <fieldset className="space-y-2 min-w-0">
                <legend className="text-sm font-semibold">Pipelines</legend>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={draft.pipelines === "all"}
                    onChange={(event) =>
                      setDraft({ ...draft, pipelines: event.target.checked ? "all" : [] })
                    }
                  />
                  All pipelines
                </label>
                {draft.pipelines !== "all" &&
                  list.value.pipelines.map(({ id, name }) => {
                    const chosen = draft.pipelines === "all" ? [] : draft.pipelines;
                    return (
                      <label key={id} className="flex items-center gap-2 text-sm break-all">
                        <input
                          type="checkbox"
                          checked={chosen.includes(id)}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              pipelines: event.target.checked
                                ? [...chosen, id]
                                : chosen.filter((one) => one !== id),
                            })
                          }
                        />
                        {showHiddenChars(name)}
                      </label>
                    );
                  })}
                {draft.pipelines.length === 0 && (
                  <p className="text-sm">Choose a pipeline or select All pipelines.</p>
                )}
              </fieldset>
              <fieldset className="space-y-2">
                <legend className="text-sm font-semibold">Endings</legend>
                <div className="flex flex-wrap gap-x-4 gap-y-2">
                  {webhookEndings.map((ending) => (
                    <label key={ending} className="flex items-center gap-2 text-sm capitalize">
                      <input
                        type="checkbox"
                        checked={draft.endings.includes(ending)}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            endings: event.target.checked
                              ? [...draft.endings, ending]
                              : draft.endings.filter((one) => one !== ending),
                          })
                        }
                      />
                      {ending === "couldnt_check" ? "Couldn’t check" : ending}
                    </label>
                  ))}
                </div>
              </fieldset>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.waits}
                  onChange={(event) => setDraft({ ...draft, waits: event.target.checked })}
                />
                Also when a run waits for you
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.chatSecrets ?? false}
                  onChange={(event) => setDraft({ ...draft, chatSecrets: event.target.checked })}
                />
                Also for secret requests in Chat or the Inbox
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.ownNetwork}
                  onChange={(event) => setDraft({ ...draft, ownNetwork: event.target.checked })}
                />
                This address is in my own network
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.sign}
                  onChange={(event) => setDraft({ ...draft, sign: event.target.checked })}
                />
                Sign the message
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  className="btn btn-primary min-h-[44px]"
                  disabled={
                    busy ||
                    draft.pipelines.length === 0 ||
                    (!draft.endings.length && !draft.waits && !draft.chatSecrets)
                  }
                >
                  Save address
                </button>
                <button
                  type="button"
                  className="btn min-h-[44px]"
                  disabled={busy}
                  onClick={() => setDraft(undefined)}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            list.value.addresses.length < 5 && (
              <button
                type="button"
                className="btn min-h-[44px]"
                disabled={busy}
                onClick={() => edit()}
              >
                Add address
              </button>
            )
          )}
          {secret && (
            <div className="space-y-2" role="status">
              <p className="text-sm">Copy this signing secret now. It is shown once.</p>
              <code className="block break-all">{secret}</code>
              <button
                className="btn min-h-[44px]"
                type="button"
                onClick={() => setSecret(undefined)}
              >
                Done
              </button>
            </div>
          )}
          {note && (
            <p role="status" className="text-sm">
              {note}
            </p>
          )}
          <ProblemsList problems={problems} />
        </div>
      )}
    </section>
  );
}
