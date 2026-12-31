import type * as api from "@runvo/api";
import type { Client } from "@runvo/client";
import * as c from "@runvo/core";
import type { EditorScreen, Field } from "@runvo/screens";
import { showHiddenChars } from "@runvo/screens";
import { useState } from "react";
import { AutomaticModel } from "./AutomaticModel";

const RESULT_FIELDS = new Set(["prompt", "run", "message"]);

function hasValue(field: Field): boolean {
  const v = field.value;
  if (v === undefined || v === null || v === "" || v === false) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return { ...value };
  return {};
}

function ChoiceField({
  field,
  id,
  onSet,
  onAskAgain,
  onOpenAgents,
}: {
  field: Extract<Field, { kind: "choice" }>;
  id: string;
  onSet: (value: unknown) => void;
  onAskAgain: () => void;
  onOpenAgents?: () => void;
}) {
  if (field.choices.is === "loading") {
    return (
      <select id={id} className="input ed-input" disabled value="">
        <option value="">Loading choices…</option>
      </select>
    );
  }
  if (field.choices.is === "failed") {
    const reason = field.choices.problems[0]?.text ?? "Could not load choices.";
    return (
      <div className="space-y-1.5">
        <p className="text-xs" style={{ color: "var(--bad)" }}>
          {showHiddenChars(reason)}
        </p>
        <button type="button" className="btn ed-btn-sm" onClick={onAskAgain}>
          Ask again
        </button>
      </div>
    );
  }
  const options: api.Choice[] = field.choices.value;
  const current = field.value ?? "";
  const selectedOpt = options.find((o) => o.id === current);
  const missing = current !== "" && !selectedOpt;
  const isAgentNotReady =
    (field.name === "agent" || field.name === "fix.agent") &&
    selectedOpt?.description !== undefined;
  return (
    <div className="space-y-1.5">
      <div className="flex gap-1.5 items-center">
        <select
          id={id}
          className="input ed-input flex-1"
          value={current}
          aria-invalid={Boolean(field.problem)}
          onChange={(e) => onSet(e.target.value || undefined)}
        >
          <option value="" disabled={field.name === "use" && current !== "" && missing}>
            {field.name === "use"
              ? "Set up this step directly"
              : field.name.endsWith("other_maker_than")
                ? "None"
                : "Default"}
          </option>
          {missing ? (
            <option value={current}>{showHiddenChars(current)} (not in list)</option>
          ) : null}
          {options.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {showHiddenChars(opt.name)}
            </option>
          ))}
        </select>
        {field.name === "model" ? (
          <button type="button" className="btn ed-btn-sm shrink-0" onClick={onAskAgain}>
            Ask again
          </button>
        ) : null}
      </div>
      {field.name === "model" && selectedOpt?.description ? (
        <p className="ed-help">{showHiddenChars(selectedOpt.description)}</p>
      ) : null}
      {isAgentNotReady && selectedOpt?.description ? (
        <div
          className="flex flex-wrap items-center gap-2 text-xs"
          style={{ color: "var(--asks-ink)" }}
        >
          <span>{showHiddenChars(selectedOpt.description)}.</span>
          {onOpenAgents ? (
            <button
              type="button"
              className="underline font-semibold cursor-pointer"
              onClick={onOpenAgents}
            >
              Open Agents to sign in
            </button>
          ) : null}
        </div>
      ) : (field.name === "agent" || field.name === "fix.agent") &&
        options.length === 0 &&
        onOpenAgents ? (
        <div
          className="flex flex-wrap items-center gap-2 text-xs"
          style={{ color: "var(--muted)" }}
        >
          <span>No agents signed in yet.</span>
          <button
            type="button"
            className="underline font-semibold cursor-pointer"
            onClick={onOpenAgents}
          >
            Sign in on Agents
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ListField({
  field,
  id,
  onSet,
  secretChoices,
}: {
  field: Extract<Field, { kind: "list" }>;
  id: string;
  onSet: (value: unknown) => void;
  secretChoices: string[];
}) {
  const [draft, setDraft] = useState("");
  const items = Array.isArray(field.value) ? field.value.map((v) => String(v)) : [];
  const add = () => {
    const next = draft.trim();
    if (!next || items.includes(next)) return;
    onSet([...items, next]);
    setDraft("");
  };
  return (
    <div className="space-y-1.5">
      {items.length > 0 ? (
        <div className="ed-chips">
          {items.map((item) => (
            <button
              key={item}
              type="button"
              className="ed-chip"
              aria-pressed="true"
              aria-label={`Remove ${item}`}
              onClick={() =>
                onSet(
                  items.filter((x) => x !== item).length
                    ? items.filter((x) => x !== item)
                    : undefined,
                )
              }
            >
              {showHiddenChars(item)}
              {field.name === "secrets" && !secretChoices.includes(item) ? " (missing)" : ""} ×
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex gap-1.5">
        <input
          id={id}
          type="text"
          className="input ed-input flex-1"
          value={draft}
          aria-invalid={Boolean(field.problem)}
          placeholder="Add item"
          list={field.name === "secrets" ? "saved-secret-names" : undefined}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        {field.name === "secrets" ? (
          <datalist id="saved-secret-names">
            {secretChoices.map((choice) => (
              <option key={choice} value={choice} />
            ))}
          </datalist>
        ) : null}
        <button type="button" className="btn ed-btn-sm shrink-0" onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

function PairsField({
  field,
  id,
  onSet,
}: {
  field: Extract<Field, { kind: "pairs" }>;
  id: string;
  onSet: (value: unknown) => void;
}) {
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");
  const pairs = Object.entries(asRecord(field.value)).map(
    ([k, v]) => [k, v === undefined ? "" : String(v)] as const,
  );
  const update = (next: Record<string, string>) => {
    onSet(Object.keys(next).length > 0 ? next : undefined);
  };

  const add = () => {
    const key = newKey.trim();
    if (!key) return;
    const next = Object.fromEntries(pairs);
    next[key] = newVal;
    update(next);
    setNewKey("");
    setNewVal("");
  };
  return (
    <div className="space-y-2">
      {pairs.map(([k, v]) => (
        <div key={k} className="flex gap-1.5 items-center">
          <span className="font-mono text-xs shrink-0 max-w-[90px] truncate" title={k}>
            {showHiddenChars(k)}
          </span>
          <input
            type="text"
            className="input ed-input flex-1"
            aria-label={`${field.label} ${k}`}
            value={v}
            onChange={(e) => {
              const next = Object.fromEntries(pairs);
              next[k] = e.target.value;
              update(next);
            }}
          />
          <button
            type="button"
            className="btn ed-btn-sm shrink-0"
            aria-label={`Remove ${k}`}
            onClick={() => {
              const next = Object.fromEntries(pairs.filter(([key]) => key !== k));
              update(next);
            }}
          >
            −
          </button>
        </div>
      ))}
      <div className="flex gap-1.5">
        <input
          id={id}
          type="text"
          className="input ed-input flex-1"
          placeholder="NAME"
          value={newKey}
          onChange={(e) => setNewKey(e.target.value)}
        />
        <input
          type="text"
          className="input ed-input flex-1"
          placeholder="Value"
          aria-label={`${field.label} new value`}
          value={newVal}
          onChange={(e) => setNewVal(e.target.value)}
        />
        <button type="button" className="btn ed-btn-sm shrink-0" onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

/** Renames when it is left, since every letter would change the templates that use the name. */
function InputName({ name, onRename }: { name: string; onRename: (to: string) => void }) {
  const [text, setText] = useState(name);
  const save = () => {
    if (text.trim() !== name) onRename(text.trim());
    setText(name);
  };
  return (
    <input
      type="text"
      className="input ed-input flex-1 min-w-0 font-mono"
      aria-label={`Input ${name}`}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

function InputsField({
  field,
  id,
  onSet,
  onRename,
}: {
  field: Extract<Field, { kind: "inputs" }>;
  id: string;
  onSet: (value: unknown) => void;
  onRename: (input: string, to: string) => void;
}) {
  const [newName, setNewName] = useState("");
  const current = asRecord(field.value);
  const typeChoices = field.choices.is === "ready" ? field.choices.value : [];
  const entries = Object.entries(current).map(([name, raw]) => {
    const rule = asRecord(raw);
    const type = typeof rule.type === "string" ? rule.type : "string";
    const required = Boolean(rule.required);
    const def = rule.default !== undefined ? String(rule.default) : "";
    return { name, type, required, def };
  });
  const saveEntries = (next: Record<string, unknown>) => {
    onSet(Object.keys(next).length > 0 ? next : undefined);
  };

  const add = () => {
    const name = newName.trim();
    if (!name || name in current) return;
    saveEntries({ ...current, [name]: { type: "string" } });
    setNewName("");
  };
  return (
    <div className="space-y-2">
      {entries.map((entry) => (
        <div
          key={entry.name}
          className="rounded-lg border p-2 space-y-1.5"
          style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <InputName name={entry.name} onRename={(to) => onRename(entry.name, to)} />
            <button
              type="button"
              className="btn ed-btn-sm"
              aria-label={`Remove input ${entry.name}`}
              onClick={() => {
                const copy = { ...current };
                delete copy[entry.name];
                saveEntries(copy);
              }}
            >
              Remove
            </button>
          </div>
          <div className="flex gap-2 items-center">
            <select
              className="input ed-input flex-1"
              aria-label={`Type of ${entry.name}`}
              value={entry.type}
              onChange={(e) => {
                const rule = { ...asRecord(current[entry.name]), type: e.target.value };
                saveEntries({ ...current, [entry.name]: rule });
              }}
            >
              {typeChoices.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 text-xs shrink-0">
              <input
                type="checkbox"
                checked={entry.required}
                onChange={(e) => {
                  const rule: Record<string, unknown> = { ...asRecord(current[entry.name]) };
                  if (e.target.checked) rule.required = true;
                  else delete rule.required;
                  saveEntries({ ...current, [entry.name]: rule });
                }}
              />
              Required
            </label>
          </div>
          <input
            type="text"
            className="input ed-input"
            aria-label={`Default for ${entry.name}`}
            placeholder="Default (optional)"
            value={entry.def}
            onChange={(e) => {
              const rule: Record<string, unknown> = { ...asRecord(current[entry.name]) };
              if (e.target.value === "") delete rule.default;
              else rule.default = e.target.value;
              saveEntries({ ...current, [entry.name]: rule });
            }}
          />
        </div>
      ))}
      <div className="flex gap-1.5">
        <input
          id={id}
          type="text"
          className="input ed-input flex-1"
          placeholder="Input name"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <button type="button" className="btn ed-btn-sm shrink-0" onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

function ConditionField({
  field,
  id,
  onSet,
}: {
  field: Extract<Field, { kind: "condition" }>;
  id: string;
  onSet: (value: unknown) => void;
}) {
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");
  const map = asRecord(field.value);
  const choices = field.choices.is === "ready" ? field.choices.value : [];
  const entries = Object.entries(map).map(([k, raw]) => {
    const obj =
      typeof raw === "object" && raw !== null && !Array.isArray(raw) ? asRecord(raw) : undefined;
    const negated = obj !== undefined && "not" in obj;
    const val = negated ? obj.not : raw;
    const text = Array.isArray(val) ? val.join(", ") : val === undefined ? "" : String(val);
    return { key: k, negated, text };
  });
  const save = (next: Record<string, unknown>) =>
    onSet(Object.keys(next).length > 0 ? next : undefined);

  const add = () => {
    const key = newKey.trim() || choices[0]?.id || "";
    if (!key) return;
    save({ ...map, [key]: newVal });
    setNewKey("");
    setNewVal("");
  };
  return (
    <div className="space-y-2">
      {entries.map((entry) => (
        <div
          key={entry.key}
          className="rounded-lg border p-2 space-y-1.5"
          style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-xs truncate">{showHiddenChars(entry.key)}</span>
            <button
              type="button"
              className="btn ed-btn-sm"
              aria-label={`Remove condition ${entry.key}`}
              onClick={() => {
                const copy = { ...map };
                delete copy[entry.key];
                save(copy);
              }}
            >
              −
            </button>
          </div>
          <div className="flex gap-1.5 items-center">
            <label className="flex items-center gap-1 text-xs shrink-0">
              <input
                type="checkbox"
                checked={entry.negated}
                onChange={(e) => {
                  save({
                    ...map,
                    [entry.key]: e.target.checked ? { not: entry.text } : entry.text,
                  });
                }}
              />
              not
            </label>
            <input
              type="text"
              className="input ed-input flex-1"
              aria-label={`Condition value for ${entry.key}`}
              value={entry.text}
              onChange={(e) => {
                save({
                  ...map,
                  [entry.key]: entry.negated ? { not: e.target.value } : e.target.value,
                });
              }}
            />
          </div>
        </div>
      ))}
      <div className="flex gap-1.5">
        {choices.length > 0 ? (
          <select
            id={id}
            className="input ed-input flex-1"
            value={newKey || choices[0]?.id || ""}
            onChange={(e) => setNewKey(e.target.value)}
          >
            {choices.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {showHiddenChars(ch.name)}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={id}
            type="text"
            className="input ed-input flex-1"
            placeholder="Field"
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
          />
        )}
        <input
          type="text"
          className="input ed-input flex-1"
          placeholder="Value"
          aria-label={`${field.label} value`}
          value={newVal}
          onChange={(e) => setNewVal(e.target.value)}
        />
        <button type="button" className="btn ed-btn-sm shrink-0" onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

export function ToolField({
  id,
  value,
  names,
  definitions = [],
  onSet,
  invalid,
}: {
  id: string;
  value: unknown[] | undefined;
  names: { tool: c.ToolName; name: string }[];
  definitions?: c.SavedTool[];
  onSet: (value: unknown) => void;
  invalid: boolean;
}) {
  const selectedTool = (entry: unknown) => {
    const ref = c.toolReference.safeParse(entry).data;
    return typeof ref === "object" ? ref.use : ref;
  };
  const tools = [...c.builtInTool.options, ...definitions.map(({ id }) => id)];
  return (
    <div className="flex flex-wrap gap-2">
      {tools.map((tool) => {
        const definition = definitions.find(({ id }) => id === tool);
        const ref = c.toolReference.safeParse(
          value?.find((entry) => selectedTool(entry) === tool),
        ).data;
        const named = typeof ref === "object" ? ref.login : undefined;
        const current = named ? `login:${named}` : ref ? "default" : "";
        const choices = names.filter((entry) => entry.tool === tool).map(({ name }) => name);
        return (
          <select
            key={tool}
            id={tool === "gh" ? id : undefined}
            aria-label={`Command-line tools · ${tool}`}
            className="input ed-input"
            aria-invalid={invalid}
            value={current}
            onChange={(event) => {
              const picked = event.target.value;
              const next = (value ?? []).filter((entry) => selectedTool(entry) !== tool);
              if (picked === "default") next.push(tool);
              if (picked.startsWith("login:")) next.push({ use: tool, login: picked.slice(6) });
              onSet(next.length ? next : undefined);
            }}
          >
            <option value="">No {tool}</option>
            <option value="default" disabled={definition?.enabled === false}>
              {definition?.enabled === false
                ? `${tool} · switched off`
                : definition && !definition.login
                  ? tool
                  : `${tool} · project default`}
            </option>
            {named && !choices.includes(named) ? (
              <option value={current} disabled>
                {showHiddenChars(named)} (unavailable)
              </option>
            ) : null}
            {choices.map((login) => (
              <option key={login} value={`login:${login}`} disabled={definition?.enabled === false}>
                {tool} · {showHiddenChars(login)}
              </option>
            ))}
          </select>
        );
      })}
      {value?.some((entry) => !tools.includes(selectedTool(entry) ?? "")) ? (
        <button
          type="button"
          className="btn ed-btn-sm"
          onClick={() => {
            const known = value.filter((entry) => tools.includes(selectedTool(entry) ?? ""));
            onSet(known.length ? known : undefined);
          }}
        >
          Remove unknown tools
        </button>
      ) : null}
    </div>
  );
}

function FieldRow({
  client,
  field,
  earlierSteps,
  screen,
  onMutate,
  secretChoices,
  connectionChoices,
  toolChoices = [],
  toolDefinitions = [],
  onOpenAgents,
}: {
  client: Client;
  field: Field;
  earlierSteps: c.StepName[];
  screen: EditorScreen;
  onMutate: () => void;
  secretChoices: string[];
  connectionChoices: string[];
  toolChoices?: { tool: c.ToolName; name: string }[];
  toolDefinitions?: c.SavedTool[];
  onOpenAgents?: () => void;
}) {
  const id = `ed-field-${field.name.replace(/\./g, "-")}`;
  const set = (value: unknown) => {
    onMutate();
    screen.set(field.name, value);
  };
  const showInsert = earlierSteps.length > 0 && RESULT_FIELDS.has(field.name);
  if (field.kind === "model-pick") {
    return (
      <AutomaticModel
        client={client}
        field={field}
        onChange={set}
        onLimit={(value) => {
          onMutate();
          screen.set(field.name.replace(/pick_from$/, "on_limit"), value);
        }}
        onDraft={(draft) => {
          onMutate();
          screen.set(field.name.replace(/pick_from$/, "model_levels"), draft);
        }}
        refreshUsage={screen.refreshUsage}
        onMode={(mode) => {
          onMutate();
          screen.set(field.name.replace(/pick_from$/, "model_mode"), mode);
        }}
        {...(onOpenAgents && { onOpenAgents })}
      />
    );
  }

  // Per PLAN 5.4: a model without effort levels shows no effort setting.
  if (
    (field.name === "effort" || field.name === "fix.effort") &&
    field.kind === "choice" &&
    field.choices.is === "ready" &&
    field.choices.value.length === 0
  ) {
    return null;
  }

  if (field.kind === "switch") {
    return (
      <div className="ed-field">
        <label className="flex items-center gap-2 text-sm cursor-pointer min-h-[44px] sm:min-h-[32px]">
          <input
            id={id}
            type="checkbox"
            className="w-4 h-4"
            checked={Boolean(field.value)}
            aria-invalid={Boolean(field.problem)}
            onChange={(e) => set(e.target.checked)}
          />
          <span>{field.label}</span>
        </label>
        {field.help ? <p className="ed-help">{field.help}</p> : null}
        {field.problem ? (
          <p role="alert" className="ed-field-err">
            {showHiddenChars(field.problem)}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="ed-field">
      <label htmlFor={id} className="ed-label">
        {field.label}
      </label>
      {field.name === "tools" && field.kind === "list" ? (
        <ToolField
          id={id}
          value={field.value}
          onSet={set}
          names={toolChoices}
          definitions={toolDefinitions}
          invalid={!!field.problem}
        />
      ) : field.name === "workspace.connection" ? (
        <select
          id={id}
          className="input ed-input"
          value={field.value === undefined || field.value === null ? "" : String(field.value)}
          onChange={(event) => set(event.target.value)}
        >
          <option value="">None</option>
          <option value="public">Public</option>
          {field.value &&
          field.value !== "public" &&
          !connectionChoices.includes(String(field.value)) ? (
            <option value={String(field.value)}>
              {showHiddenChars(String(field.value))} (missing)
            </option>
          ) : null}
          {connectionChoices.map((choice) => (
            <option key={choice} value={choice}>
              {showHiddenChars(choice)}
            </option>
          ))}
        </select>
      ) : field.kind === "text" ? (
        <input
          id={id}
          type="text"
          className="input ed-input"
          value={field.value === undefined || field.value === null ? "" : String(field.value)}
          aria-invalid={Boolean(field.problem)}
          onChange={(e) => set(e.target.value)}
        />
      ) : field.kind === "code" ? (
        <textarea
          id={id}
          className="textarea ed-textarea"
          rows={field.name === "run" || field.name === "prompt" ? 4 : 2}
          spellCheck={false}
          value={field.value === undefined || field.value === null ? "" : String(field.value)}
          aria-invalid={Boolean(field.problem)}
          onChange={(e) => set(e.target.value)}
        />
      ) : field.kind === "number" ? (
        <input
          id={id}
          type="number"
          min={field.name === "fix.rounds" ? 1 : undefined}
          max={field.name === "fix.rounds" ? 3 : undefined}
          className="input ed-input"
          value={field.value === undefined || field.value === null ? "" : String(field.value)}
          aria-invalid={Boolean(field.problem)}
          onChange={(e) => set(e.target.value === "" ? undefined : Number(e.target.value))}
        />
      ) : field.kind === "choice" ? (
        <ChoiceField
          field={field}
          id={id}
          onSet={set}
          onAskAgain={() => screen.askChoicesAgain()}
          {...(onOpenAgents && { onOpenAgents })}
        />
      ) : field.kind === "list" ? (
        <ListField field={field} id={id} onSet={set} secretChoices={secretChoices} />
      ) : field.kind === "pairs" ? (
        <PairsField field={field} id={id} onSet={set} />
      ) : field.kind === "inputs" ? (
        <InputsField
          field={field}
          id={id}
          onSet={set}
          onRename={(input, to) => screen.edit({ do: "rename_input", input, to })}
        />
      ) : field.kind === "condition" ? (
        <ConditionField field={field} id={id} onSet={set} />
      ) : null}
      {showInsert ? (
        <div className="mt-1.5 space-y-1">
          <span className="text-xs block" style={{ color: "var(--muted)" }}>
            Insert a result
          </span>
          <div className="ed-chips">
            {earlierSteps.map((step) => (
              <button
                key={step}
                type="button"
                className="ed-chip"
                onClick={() => {
                  onMutate();
                  screen.insertResultOf(step, field.name);
                }}
              >
                {showHiddenChars(step)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {field.help ? <p className="ed-help">{field.help}</p> : null}
      {field.problem ? (
        <p role="alert" className="ed-field-err">
          {showHiddenChars(field.problem)}
        </p>
      ) : null}
    </div>
  );
}

export function EditorFields({
  client,
  picked,
  children,
  title,
  subtitle,
  fields,
  earlierSteps,
  screen,
  stepProblems,
  onMutate,
  secretChoices,
  connectionChoices,
  toolChoices = [],
  toolDefinitions = [],
  onOpenAgents,
}: {
  client: Client;
  picked: c.StepName | undefined;
  title: string;
  subtitle?: string;
  fields: Field[];
  earlierSteps: c.StepName[];
  screen: EditorScreen;
  stepProblems: c.Problem[];
  onMutate: () => void;
  secretChoices: string[];
  connectionChoices: string[];
  toolChoices?: { tool: c.ToolName; name: string }[];
  toolDefinitions?: c.SavedTool[];
  onOpenAgents?: () => void;
  children?: React.ReactNode;
}) {
  const groups: { name: string; items: Field[] }[] = [];
  for (const field of fields) {
    const existing = groups.find((g) => g.name === field.inGroup);
    if (existing) existing.items.push(field);
    else groups.push({ name: field.inGroup, items: [field] });
  }

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-2 pb-1">
        <h2 className="text-base font-bold break-words min-w-0">{showHiddenChars(title)}</h2>
        {subtitle ? (
          <span className="text-xs shrink-0" style={{ color: "var(--muted)" }}>
            {subtitle}
          </span>
        ) : null}
      </div>

      {stepProblems.length > 0 ? (
        <div role="alert" className="space-y-1 pb-1">
          {stepProblems.map((p) => (
            <p key={`${p.code}-${p.at?.field ?? ""}-${p.text}`} className="ed-field-err">
              {showHiddenChars(p.text)}
            </p>
          ))}
        </div>
      ) : null}

      {children}
      {groups.map((group, idx) => {
        const setCount = group.items.filter(hasValue).length;
        return (
          <details key={group.name} className="ed-details" open={idx === 0}>
            <summary className="ed-summary">
              <span>{group.name}</span>
              {idx > 0 && setCount > 0 ? (
                <span className="text-xs font-normal" style={{ color: "var(--muted)" }}>
                  {setCount} set
                </span>
              ) : null}
            </summary>
            <div className="ed-fields-list">
              {group.items.map((field) => (
                <FieldRow
                  key={field.kind === "model-pick" ? `${picked}/${field.name}` : field.name}
                  client={client}
                  field={field}
                  earlierSteps={earlierSteps}
                  screen={screen}
                  onMutate={onMutate}
                  secretChoices={secretChoices}
                  toolChoices={toolChoices}
                  toolDefinitions={toolDefinitions}
                  connectionChoices={connectionChoices}
                  {...(onOpenAgents && { onOpenAgents })}
                />
              ))}
            </div>
          </details>
        );
      })}
    </div>
  );
}
