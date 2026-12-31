import { programTriggerSave, type TriggerView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { InputRule, PipelineId, ProjectId, Value } from "@runvo/core";
import { openWebCalls, showHiddenChars } from "@runvo/screens";
import { useEffect, useRef, useState } from "react";
import { ProblemsList, preparedDraft, useTriggerTarget } from "./components";
import { TriggerStart } from "./TriggerStart";
import { useScreen } from "./useScreen";

type Draft = {
  item?: TriggerView;
  rotate?: boolean;
  on?: boolean;
  name: string;
  proof: "bearer" | "hmac";
  outside: boolean;
  paths: Record<string, string>;
};

const button = "btn text-xs min-h-[44px] sm:min-h-[34px]";
const border = { borderColor: "var(--line)" };

function fieldPath(paths: unknown, name: string): string | undefined {
  const path =
    typeof paths === "object" && paths
      ? Object.getOwnPropertyDescriptor(paths, name)?.value
      : undefined;
  return typeof path === "string" ? path : undefined;
}

type Sample = { [field: string]: Sample | Value };
const newSample = (): Sample => Object.create(null);
const example = { string: "Example", number: 1, boolean: true };
const shellQuote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

function curl(
  address: string,
  settings: TriggerView["settings"],
  rules: Record<string, InputRule>,
) {
  const payload = newSample();
  for (const [name, rule] of Object.entries(rules)) {
    if (!rule.required || rule.default !== undefined) continue;
    const path = fieldPath(settings.paths, name)?.split(".") ?? [name];
    const leaf = path.pop() ?? name;
    let object = payload;
    for (const field of path) {
      const existing = object[field];
      const child = typeof existing === "object" && existing !== null ? existing : newSample();
      object[field] = child;
      object = child;
    }
    object[leaf] = example[rule.type];
  }
  const body = shellQuote(JSON.stringify(payload));
  const send = "curl " + shellQuote(address) + " \\\n  -H 'Content-Type: application/json'";
  if (settings.proof !== "hmac")
    return send + ' \\\n  -H "Authorization: Bearer $RUNVO_WEB_TOKEN" \\\n  --data-binary ' + body;
  return (
    "body=" +
    body +
    '\nsignature=$(printf \'%s\' "$body" | openssl dgst -sha256 -hmac "$RUNVO_WEB_SECRET" -binary | xxd -p -c 32)\n' +
    send +
    ' \\\n  -H "X-Runvo-Signature: sha256=$signature" \\\n  --data-binary "$body"'
  );
}

export function WebCallsSection({
  client,
  project,
  pipeline,
  inputRules,
}: {
  client: Client;
  project: ProjectId;
  pipeline: PipelineId;
  inputRules: Record<string, InputRule>;
}) {
  const { screen, state } = useScreen(
    () => openWebCalls(client, { project, pipeline }),
    [client, project, pipeline],
  );
  const [draft, setDraft] = useState<Draft>();
  const [credential, setCredential] = useState<{ value: string; proof: Draft["proof"] }>();
  const [deleteItem, setDeleteItem] = useState<TriggerView>();
  const items = state?.items ?? [];
  const saving = state?.saving ?? false;
  useTriggerTarget(state?.items);
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    const target = new URLSearchParams(window.location.search).get("trigger");
    if (!target) return;
    const item = state?.items?.find(({ id }) => id === target);
    if (!item && target !== "http") return;
    const draft = preparedDraft();
    const parsed = programTriggerSave.safeParse({
      ...(typeof draft === "object" && draft),
      id: item?.id,
      pipeline,
    }).data;
    if (parsed?.kind !== "http") return;
    opened.current = true;
    const { name, proof = "bearer", outside = true, paths = {}, rotate } = parsed.settings;
    setDraft({ item, name, proof, outside, paths, rotate, on: parsed.on });
  }, [pipeline, state?.items]);

  function edit(item?: TriggerView) {
    const settings = item?.settings;
    const paths = settings?.paths;
    setDraft({
      item,
      name: String(settings?.name ?? ""),
      proof: settings?.proof === "hmac" ? "hmac" : "bearer",
      outside: settings?.outside !== false,
      paths: Object.fromEntries(
        Object.keys(inputRules).flatMap((name) => {
          const path = fieldPath(paths, name);
          return path === undefined ? [] : [[name, path]];
        }),
      ),
    });
  }

  async function save(value: Draft) {
    const result = await screen?.save({
      id: value.item?.id,
      on: value.on ?? (value.item ? undefined : true),
      pipeline,
      kind: "http",
      settings: {
        name: value.name,
        proof: value.proof,
        outside: value.outside,
        ...(value.rotate && { rotate: true }),
        paths: Object.fromEntries(
          Object.entries(value.paths)
            .filter(([, path]) => path.trim())
            .map(([name, path]) => [name, path.trim()]),
        ),
      },
    });
    if (!result?.ok) return;
    if (result.value.credential)
      setCredential({ value: result.value.credential, proof: value.proof });
    setDraft(undefined);
  }

  async function rotate(item: TriggerView) {
    const result = await screen?.save({
      id: item.id,
      pipeline,
      kind: "http",
      settings: { ...item.settings, rotate: true },
    });
    if (result?.ok && result.value.credential)
      setCredential({
        value: result.value.credential,
        proof: item.settings.proof === "hmac" ? "hmac" : "bearer",
      });
  }

  return (
    <section
      id="pipeline-http-trigger"
      aria-label="Web calls"
      className="card p-5 flex flex-col gap-4 mt-6 min-w-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-bold">Web calls</h2>
        {!draft ? (
          <button type="button" className={button} onClick={() => edit()}>
            Add web call
          </button>
        ) : null}
      </div>
      <p className="text-xs" style={{ color: "var(--muted)" }}>
        Send a JSON object. Use the same <code>Idempotency-Key</code> when retrying a call. Without
        a key, two calls can start two runs.
      </p>
      <ProblemsList problems={state?.problems ?? []} />
      {deleteItem ? (
        <div
          className="rounded-lg border p-3.5 space-y-2 text-sm"
          style={border}
          role="alertdialog"
          aria-label="Confirm delete web call"
        >
          <p>Delete web call "{showHiddenChars(String(deleteItem.settings.name))}"?</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={`${button} btn-danger`}
              disabled={saving}
              onClick={async () => {
                const result = await screen?.remove(deleteItem.id);
                if (result?.ok) {
                  setDeleteItem(undefined);
                  if (draft?.item?.id === deleteItem.id) setDraft(undefined);
                }
              }}
            >
              Delete
            </button>
            <button type="button" className={button} onClick={() => setDeleteItem(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      {credential ? (
        <div className="rounded-lg border p-3.5 space-y-2 text-sm" style={border} role="status">
          <p>
            Copy this {credential.proof === "hmac" ? "signing secret" : "token"} now. Runvo shows it
            only once.
          </p>
          <code className="block break-all select-all">{credential.value}</code>
          <button type="button" className={button} onClick={() => setCredential(undefined)}>
            Done
          </button>
        </div>
      ) : null}
      {draft ? (
        <form
          className="rounded-lg border p-3.5 space-y-3"
          style={border}
          aria-label="Web call settings"
          onSubmit={(event) => {
            event.preventDefault();
            void save(draft);
          }}
        >
          {draft.rotate && (
            <p className="text-sm">
              Saving makes a new credential. Existing callers will need to use it.
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-xs font-semibold">
              Name
              <input
                required
                maxLength={100}
                className="input text-sm"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label className="block text-xs font-semibold">
              Caller proof
              <select
                className="input text-sm"
                value={draft.proof}
                onChange={(e) =>
                  setDraft({ ...draft, proof: e.target.value === "hmac" ? "hmac" : "bearer" })
                }
              >
                <option value="bearer">Bearer token</option>
                <option value="hmac">HMAC-SHA256</option>
              </select>
            </label>
          </div>
          <label className="flex items-center gap-2 text-sm min-h-[44px] sm:min-h-[34px]">
            <input
              type="checkbox"
              className="w-5 h-5"
              checked={draft.outside}
              onChange={(e) => setDraft({ ...draft, outside: e.target.checked })}
            />
            Brings outside content
          </label>
          <p className="text-xs" style={{ color: "var(--muted)" }}>
            Runvo holds outside content for you to discard, so turn this off only for callers that
            send their own data.
          </p>
          {Object.keys(inputRules).length ? (
            <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <legend className="text-xs font-semibold mb-2">JSON field paths (optional)</legend>
              {Object.keys(inputRules).map((name) => (
                <label className="block text-xs font-semibold" key={name}>
                  {showHiddenChars(name)}
                  <input
                    className="input text-sm font-mono"
                    placeholder={name}
                    value={draft.paths[name] ?? ""}
                    onChange={(e) =>
                      setDraft({ ...draft, paths: { ...draft.paths, [name]: e.target.value } })
                    }
                  />
                </label>
              ))}
            </fieldset>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={`${button} btn-primary`} disabled={saving}>
              Save web call
            </button>
            <button type="button" className={button} onClick={() => setDraft(undefined)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {items.length === 0 && !draft && state?.loaded ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          No web calls yet.
        </p>
      ) : null}
      {items.map((item) => (
        <div
          key={item.id}
          id={`trigger-${item.id}`}
          tabIndex={-1}
          className="rounded-lg border p-3.5 space-y-2.5 min-w-0"
          style={border}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-sm break-all">
              {showHiddenChars(String(item.settings.name))}
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-2 text-xs min-h-[44px] px-2 sm:min-h-[34px]">
                <input
                  aria-label={`Switch ${item.settings.name} ${item.on ? "off" : "on"}`}
                  type="checkbox"
                  className="w-5 h-5"
                  checked={item.on}
                  disabled={saving}
                  onChange={(e) => void screen?.switch(item.id, e.target.checked)}
                />
                {item.on ? "On" : "Off"}
              </label>
              <button type="button" className={button} onClick={() => edit(item)}>
                Edit
              </button>
              <button
                type="button"
                className={button}
                disabled={saving}
                onClick={() => void rotate(item)}
              >
                {item.settings.proof === "hmac" ? "Make new secret" : "Make new token"}
              </button>
              <button
                type="button"
                className={`${button} btn-danger`}
                onClick={() => setDeleteItem(item)}
              >
                Delete
              </button>
            </div>
          </div>
          {item.address ? (
            <>
              <p className="text-xs font-mono break-all select-all">{item.address}</p>
              <details className="text-xs">
                <summary className="cursor-pointer py-2">curl example</summary>
                <pre className="rounded border p-2 whitespace-pre-wrap break-all" style={border}>
                  {curl(item.address, item.settings, inputRules)}
                </pre>
              </details>
            </>
          ) : null}
          {item.calls?.length ? (
            <ul aria-label="Recent and held calls" className="space-y-2 text-xs">
              {item.calls.map((call) => (
                <TriggerStart
                  key={call.id}
                  call={call}
                  release={(start) => void screen?.release(call.id, start)}
                />
              ))}
            </ul>
          ) : null}
        </div>
      ))}
      {state?.more ? (
        <button type="button" className={`${button} self-start`} onClick={() => screen?.more()}>
          More web calls
        </button>
      ) : null}
    </section>
  );
}
