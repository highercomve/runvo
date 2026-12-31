import type { TriggerView } from "@runvo/api";
import type { Client } from "@runvo/client";
import {
  type InputRule,
  type PipelineId,
  type ProjectId,
  readRunTrigger,
  runEndings,
} from "@runvo/core";
import {
  canOmitRunInput,
  openTriggerList,
  type RunInputMapping,
  runBindings,
  runInputMappings,
  showHiddenChars,
  watchRunSources,
} from "@runvo/screens";
import { useState } from "react";
import { ProblemsList, useTriggerTarget } from "./components";
import { TriggerStart } from "./TriggerStart";
import { useScreen, useWatch } from "./useScreen";

type Draft = {
  item?: TriggerView;
  source: string;
  endings: (typeof runEndings)[number][];
  inputs: Record<string, RunInputMapping>;
};

type Props = {
  client: Client;
  project: ProjectId;
  pipeline: PipelineId;
  inputRules: Record<string, InputRule>;
};

const button = "btn text-xs min-h-[44px] sm:min-h-[34px]";
const border = { borderColor: "var(--line)" };

function InputMapping({
  name,
  rule,
  current,
  set,
}: {
  name: string;
  rule: InputRule;
  current: RunInputMapping;
  set: (mapping: RunInputMapping) => void;
}) {
  return (
    <div className="space-y-1 min-w-0">
      <label className="block text-xs font-semibold">
        {showHiddenChars(name)} ({rule.type})
        <select
          className="input text-sm"
          value={current.mode}
          onChange={(e) => {
            const mode = e.target.value;
            if (mode === "default" || mode === "fixed" || mode === "run")
              set({ mode, value: mode === "fixed" && rule.type === "boolean" ? "false" : "" });
          }}
        >
          {canOmitRunInput(rule) && (
            <option value="default">
              {rule.default === undefined ? "Leave blank" : "Use pipeline default"}
            </option>
          )}
          <option value="fixed">Fixed value</option>
          <option value="run">From source run</option>
        </select>
      </label>
      {current.mode === "run" ? (
        <input
          required
          maxLength={250}
          aria-label={`${name} source field`}
          className="input text-sm font-mono"
          placeholder="steps.step_id.output.field"
          value={current.value}
          onChange={(e) => set({ ...current, value: e.target.value })}
        />
      ) : current.mode === "fixed" && rule.type === "boolean" ? (
        <select
          aria-label={`${name} fixed value`}
          className="input text-sm"
          value={current.value}
          onChange={(e) => set({ ...current, value: e.target.value })}
        >
          <option value="false">Off</option>
          <option value="true">On</option>
        </select>
      ) : current.mode === "fixed" ? (
        <input
          required={rule.type === "number"}
          step="any"
          type={rule.type === "number" ? "number" : "text"}
          aria-label={`${name} fixed value`}
          className="input text-sm"
          value={current.value}
          onChange={(e) => set({ ...current, value: e.target.value })}
        />
      ) : null}
    </div>
  );
}

export function RunTriggersSection({ client, project, pipeline, inputRules }: Props) {
  const { screen, state } = useScreen(
    () => openTriggerList(client, { project, pipeline }, "run"),
    [client, project, pipeline],
  );
  const [draft, setDraft] = useState<Draft>();
  const [deleting, setDeleting] = useState<TriggerView>();
  const watchedSources = useWatch(
    () => watchRunSources(client, { project, pipeline }),
    [client, project, pipeline],
  );
  const sources = watchedSources.is === "ready" ? watchedSources.value : [];
  const sourceProblems = watchedSources.is === "failed" ? watchedSources.problems : [];

  useTriggerTarget(state?.items);
  const items = state?.items ?? [];
  const saving = state?.saving ?? false;
  const sourceName = (id: string) =>
    showHiddenChars(sources.find((item) => item.id === id)?.name ?? id);

  function edit(item?: TriggerView) {
    const parsed = item && readRunTrigger(item.settings);
    const settings = parsed?.ok ? parsed.value : undefined;
    setDraft({
      item,
      source: settings?.source ?? "",
      endings: settings?.endings ?? ["succeeded"],
      inputs: runInputMappings(settings?.inputs),
    });
  }

  return (
    <section aria-label="After another pipeline" className="card p-4 space-y-3 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">After another pipeline</h2>
        {!draft && (
          <button type="button" className={button} onClick={() => edit()}>
            Add run trigger
          </button>
        )}
      </div>
      <ProblemsList problems={[...(state?.problems ?? []), ...sourceProblems]} />
      {deleting && (
        <div
          role="alertdialog"
          aria-label="Confirm delete run trigger"
          className="rounded-lg border p-3.5 space-y-2 text-sm"
          style={border}
        >
          <p>Delete this run trigger?</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={`${button} btn-danger`}
              disabled={saving}
              onClick={async () => {
                if ((await screen?.remove(deleting.id))?.ok) {
                  if (draft?.item?.id === deleting.id) setDraft(undefined);
                  setDeleting(undefined);
                }
              }}
            >
              Delete
            </button>
            <button type="button" className={button} onClick={() => setDeleting(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {draft && (
        <form
          aria-label="Run trigger settings"
          className="rounded-lg border p-3.5 space-y-3"
          style={border}
          onSubmit={async (event) => {
            event.preventDefault();
            const result = await screen?.save({
              id: draft.item?.id,
              ...(!draft.item && { on: true }),
              pipeline,
              kind: "run",

              settings: {
                source: draft.source,
                endings: draft.endings,
                inputs: runBindings(draft.inputs, inputRules),
              },
            });
            if (result?.ok) setDraft(undefined);
          }}
        >
          <label className="block text-xs font-semibold">
            Source pipeline
            <select
              required
              className="input text-sm"
              value={draft.source}
              onChange={(e) => setDraft({ ...draft, source: e.target.value })}
            >
              <option value="">Choose a pipeline</option>
              {draft.source && !sources.some(({ id }) => id === draft.source) && (
                <option value={draft.source}>{sourceName(draft.source)}</option>
              )}
              {sources.map(({ id, name }) => (
                <option key={id} value={id}>
                  {showHiddenChars(name)}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="flex flex-wrap gap-x-4">
            <legend className="text-xs font-semibold">Run endings</legend>
            {runEndings.map((one) => (
              <label
                className="flex items-center gap-2 text-sm min-h-[44px] sm:min-h-[34px] capitalize"
                key={one}
              >
                <input
                  type="checkbox"
                  className="w-5 h-5"
                  checked={draft.endings.includes(one)}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      endings: e.target.checked
                        ? [...draft.endings, one]
                        : draft.endings.filter((ending) => ending !== one),
                    })
                  }
                />
                {one === "couldnt_check" ? "Couldn’t check" : one}
              </label>
            ))}
          </fieldset>
          {Object.keys(inputRules).length > 0 && (
            <fieldset className="space-y-2 min-w-0">
              <legend className="text-xs font-semibold">Inputs</legend>
              <p className="text-xs break-words" style={{ color: "var(--muted)" }}>
                Use <code>state</code>, <code>id</code>, <code>inputs.name</code>,{" "}
                <code>steps.step_id.output</code>, or <code>steps.step_id.output.field</code>. To
                pass a number from a step, put it in a JSON field.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {Object.entries(inputRules).map(([name, rule]) => (
                  <InputMapping
                    key={name}
                    name={name}
                    rule={rule}
                    current={
                      (Object.hasOwn(draft.inputs, name) && draft.inputs[name]) || {
                        mode: canOmitRunInput(rule) ? "default" : "run",
                        value: "",
                      }
                    }
                    set={(mapping) =>
                      setDraft({ ...draft, inputs: { ...draft.inputs, [name]: mapping } })
                    }
                  />
                ))}
              </div>
            </fieldset>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              className={`${button} btn-primary`}
              disabled={saving || !draft.endings.length}
            >
              Save run trigger
            </button>
            <button type="button" className={button} onClick={() => setDraft(undefined)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {!items.length && !draft && state?.loaded && (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          No run triggers yet.
        </p>
      )}
      {items.map((item) => {
        const settings = readRunTrigger(item.settings);
        if (!settings.ok) return <ProblemsList key={item.id} problems={settings.problems} />;
        const name = sourceName(settings.value.source);
        return (
          <div
            key={item.id}
            id={`trigger-${item.id}`}
            tabIndex={-1}
            className="rounded-lg border p-3.5 space-y-2.5 min-w-0 scroll-mt-20"
            style={border}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 break-words">
                <h3 className="font-semibold text-sm">{name}</h3>
                <p className="text-xs" style={{ color: "var(--muted)" }}>
                  {settings.value.endings
                    .map((one) => (one === "couldnt_check" ? "couldn’t check" : one))
                    .join(", ")}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-2 text-xs min-h-[44px] px-2 sm:min-h-[34px]">
                  <input
                    aria-label={`Switch ${name} ${item.on ? "off" : "on"}`}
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
                  className={`${button} btn-danger`}
                  onClick={() => setDeleting(item)}
                >
                  Delete
                </button>
              </div>
            </div>
            {!!item.runStarts?.length && (
              <ul aria-label="Recent and held starts" className="space-y-2 text-xs">
                {item.runStarts.map((call) => (
                  <TriggerStart
                    key={call.id}
                    call={call}
                    follows={call.follows}
                    release={(start) => void screen?.release(call.id, start)}
                  />
                ))}
              </ul>
            )}
          </div>
        );
      })}
      {state?.more && (
        <button type="button" className={button} onClick={() => screen?.more()}>
          More run triggers
        </button>
      )}
    </section>
  );
}
