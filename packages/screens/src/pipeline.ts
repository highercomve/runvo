import type * as api from "@runvo/api";
import type * as c from "@runvo/core";
import { ok, pipelineText } from "@runvo/core";
import { box } from "./box";
import type { OpenScreen, PipelineScreen } from "./interfaces";
import { withWaitingConfirmation } from "./starts";

const starterYaml = `version: 1
name: Hello Runvo
inputs:
  who:
    type: string
    default: world
steps:
  - id: greet
    type: script
    image: alpine:3
    run: |
      echo "Hello from alpine"
      printf 'Hello, %s!' "$WHO" > "$RUNVO_OUTPUT"
      echo "Greeting written" > "$RUNVO_ARTIFACTS/report.txt"
    env:
      WHO: "\${{ inputs.who }}"
  - id: use_output
    type: script
    image: alpine:3
    env:
      GREETING: "\${{ steps.greet.output }}"
    run: |
      echo "Received: $GREETING"
`;

export function buildInitialValues(
  rules: Record<string, c.InputRule>,
  preset?: Record<string, c.Value>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const [key, rule] of Object.entries(rules)) {
    const val = preset?.[key] ?? rule.default;
    if (rule.type === "boolean") out[key] = Boolean(val);
    else out[key] = val !== undefined ? String(val) : "";
  }
  return out;
}

export function collectInputValues(
  rules: Record<string, c.InputRule>,
  inputValues: Record<string, string | boolean>,
): c.Result<Record<string, c.Value>> {
  const inputs: Record<string, c.Value> = {};
  const validationProblems: c.Problem[] = [];

  for (const [key, rule] of Object.entries(rules)) {
    const raw =
      inputValues[key] ??
      (rule.type === "boolean"
        ? Boolean(rule.default)
        : rule.default !== undefined
          ? String(rule.default)
          : "");
    if (rule.type === "boolean") {
      inputs[key] = Boolean(raw);
    } else if (rule.type === "number") {
      const text = String(raw).trim();
      if (text === "") {
        if (rule.required && rule.default === undefined) {
          validationProblems.push({
            code: "invalid",
            text: "This input is required.",
            at: { field: key },
          });
        }
      } else {
        const num = Number(text);
        if (Number.isNaN(num)) {
          validationProblems.push({
            code: "invalid",
            text: "Must be a number.",
            at: { field: key },
          });
        } else {
          inputs[key] = num;
        }
      }
    } else {
      const text = String(raw);
      if (text === "") {
        if (rule.required && rule.default === undefined) {
          validationProblems.push({
            code: "invalid",
            text: "This input is required.",
            at: { field: key },
          });
        } else if (rule.default !== undefined) {
          inputs[key] = rule.default;
        }
      } else {
        inputs[key] = text;
      }
    }
  }

  return validationProblems.length > 0 ? { ok: false, problems: validationProblems } : ok(inputs);
}

function checkLocal(yaml: string): { parsed?: c.Pipeline; problems: c.Problem[] } {
  if (!yaml) return { problems: [] };
  const read = pipelineText.read(yaml);
  if (!read.ok) return { problems: read.problems };
  const compiled = pipelineText.compile(read.value);
  if (!compiled.ok) return { parsed: read.value, problems: compiled.problems };
  return { parsed: read.value, problems: [] };
}

export type PipelineHooks = {
  confirmWaiting?: () => boolean;
  onStarted?: (run: c.RunId) => void;
  onChecking?: (id: string) => void;
};

export function openPipelineView(
  client: Parameters<
    OpenScreen<{ project: c.ProjectId; pipeline?: c.PipelineId }, PipelineScreen>
  >[0],
  _device: Parameters<
    OpenScreen<{ project: c.ProjectId; pipeline?: c.PipelineId }, PipelineScreen>
  >[1],
  target: { project: c.ProjectId; pipeline?: c.PipelineId },
  hooks?: PipelineHooks,
): PipelineScreen {
  let loading = Boolean(target.pipeline);
  let loadProblems: c.Problem[] = [];
  let pipelineId = target.pipeline;
  let name = target.pipeline ? "" : "New pipeline";
  let version: number | undefined;
  let yaml = target.pipeline ? "" : starterYaml;
  let savedYaml = "";
  let savedInputRules: Record<string, c.InputRule> = {};
  let inputValues: Record<string, string | boolean> = {};
  let savedInputs: { name: string; values: Record<string, c.Value>; complete: boolean }[] = [];
  let serverProblems: c.Problem[] = [];
  let changedMeanwhile = false;
  let saving = false;
  let savingInputs = false;
  let starting = false;
  let savedNote: string | undefined;
  let waitsFor: c.AskId | undefined;
  let problems: c.Problem[] = [];
  let closed = false;
  let checkSeq = 0;

  const computeState = () => {
    const local = loading ? { problems: [] as c.Problem[] } : checkLocal(yaml);
    const checkProblems = local.problems.length > 0 ? local.problems : serverProblems;
    const dirty = !loading && yaml !== savedYaml;
    const canSave = !loading && !saving && dirty && checkProblems.length === 0 && yaml.length > 0;
    const canStart = Boolean(pipelineId) && !loading && !dirty && !starting;
    return {
      loading,
      loadProblems,
      ...(pipelineId !== undefined && { pipelineId }),
      name,
      ...(version !== undefined && { version }),
      yaml,
      dirty,
      changedMeanwhile,
      checkProblems,
      inputRules: savedInputRules,
      inputValues,
      savedInputs,
      saving,
      savingInputs,
      starting,
      ...(savedNote !== undefined && { savedNote }),
      ...(waitsFor !== undefined && { waitsFor }),
      canSave,
      canStart,
      problems,
    };
  };

  const state = box(computeState());
  const update = () => {
    if (!closed) state.set(computeState());
  };

  const runServerCheck = () => {
    const seq = ++checkSeq;
    const local = checkLocal(yaml);
    if (loading || !yaml || local.problems.length > 0) {
      serverProblems = [];
      update();
      return;
    }
    void client
      .call("pipeline.check", { project: target.project, id: target.pipeline, yaml })
      .then((result) => {
        if (closed || seq !== checkSeq) return;
        serverProblems = result.ok ? result.value.problems : result.problems;
        update();
      });
  };

  if (target.pipeline) {
    void client.call("pipeline.get", { id: target.pipeline }).then((result) => {
      if (closed) return;
      loading = false;
      if (result.ok) {
        pipelineId = result.value.id;
        name = result.value.name;
        version = result.value.version;
        yaml = result.value.yaml;
        savedYaml = result.value.yaml;
        savedInputs = result.value.savedInputs;
        const read = pipelineText.read(result.value.yaml);
        savedInputRules = read.ok && read.value.inputs ? read.value.inputs : {};
        inputValues = buildInitialValues(savedInputRules, result.value.savedInputs[0]?.values);
      } else {
        loadProblems = result.problems;
      }
      update();
      runServerCheck();
    });
  } else {
    const read = pipelineText.read(starterYaml);
    savedInputRules = read.ok && read.value.inputs ? read.value.inputs : {};
    inputValues = buildInitialValues(savedInputRules);
    runServerCheck();
  }

  return {
    now: state.now,
    changed: state.changed,
    typeYaml(nextYaml) {
      yaml = nextYaml;
      savedNote = undefined;
      waitsFor = undefined;
      problems = [];
      update();
      runServerCheck();
    },
    setInput(key, value) {
      inputValues = { ...inputValues, [key]: value };
      problems = [];
      waitsFor = undefined;
      update();
    },
    pickPreset(presetName) {
      const preset = savedInputs.find((p) => p.name === presetName);
      if (!preset) return;
      inputValues = buildInitialValues(savedInputRules, preset.values);
      problems = [];
      update();
    },
    async saveInputs(presetName) {
      if (!pipelineId) {
        return { ok: false, problems: [{ code: "invalid", text: "Save this pipeline first." }] };
      }
      const trimmed = presetName.trim();
      if (!trimmed) {
        return { ok: false, problems: [{ code: "invalid", text: "Give this set a name." }] };
      }
      const built = collectInputValues(savedInputRules, inputValues);
      if (!built.ok) {
        problems = built.problems;
        update();
        return built;
      }
      savingInputs = true;
      problems = [];
      update();
      try {
        const result = await client.call("pipeline.save_inputs", {
          id: pipelineId,
          name: trimmed,
          values: built.value,
        });
        if (!result.ok) {
          problems = result.problems;
          return result;
        }
        savedInputs = result.value.savedInputs;
        return ok(null);
      } finally {
        savingInputs = false;
        update();
      }
    },
    async deleteInputs(presetName) {
      if (!pipelineId) {
        return { ok: false, problems: [{ code: "invalid", text: "Save this pipeline first." }] };
      }
      savingInputs = true;
      problems = [];
      update();
      try {
        const result = await client.call("pipeline.save_inputs", {
          id: pipelineId,
          name: presetName,
          values: null,
        });
        if (!result.ok) {
          problems = result.problems;
          return result;
        }
        savedInputs = result.value.savedInputs;
        return ok(null);
      } finally {
        savingInputs = false;
        update();
      }
    },
    async save() {
      saving = true;
      problems = [];
      savedNote = undefined;
      changedMeanwhile = false;
      const sentYaml = yaml;
      update();
      try {
        const result = await client.call("pipeline.save", {
          project: target.project,
          ...(pipelineId && { id: pipelineId }),
          ...(version !== undefined && { basedOn: version }),
          yaml: sentYaml,
        });
        if (!result.ok) {
          problems = result.problems;
          changedMeanwhile = result.problems.some((p) => p.code === "changed_meanwhile");
          return { ok: false, problems: result.problems };
        }
        pipelineId = result.value.id;
        version = result.value.version;
        name = result.value.name;
        savedYaml = sentYaml;
        const read = pipelineText.read(sentYaml);
        savedInputRules = read.ok && read.value.inputs ? read.value.inputs : {};
        inputValues = buildInitialValues(savedInputRules, result.value.savedInputs[0]?.values);
        savedInputs = result.value.savedInputs;
        savedNote = `Saved version ${result.value.version}.`;
        return ok(result.value.id);
      } finally {
        saving = false;
        update();
      }
    },
    async start() {
      const id = pipelineId;
      if (!id || yaml !== savedYaml) {
        return { ok: false, problems: [{ code: "invalid", text: "Save your changes first." }] };
      }
      starting = true;
      problems = [];
      waitsFor = undefined;
      update();
      try {
        const built = collectInputValues(savedInputRules, inputValues);
        if (!built.ok) {
          problems = built.problems;
          return built;
        }

        const result = await withWaitingConfirmation(
          (confirmWaiting) =>
            client.call("start.now", {
              pipeline: id,
              ...(version !== undefined && { version }),
              inputs: built.value,
              ...(confirmWaiting !== undefined && { confirmWaiting }),
            }),
          hooks?.confirmWaiting,
          () => closed,
        );
        if (!result) return ok({});
        if (!result.ok) {
          problems = result.problems;
          changedMeanwhile = result.problems.some((p) => p.code === "changed_meanwhile");
          return result;
        }
        if (!closed && result.value.checking) hooks?.onChecking?.(result.value.checking);
        if (!closed && result.value.run) hooks?.onStarted?.(result.value.run);
        if (result.value.waitsFor && !result.value.run) {
          waitsFor = result.value.waitsFor;
        }
        return ok(result.value);
      } finally {
        starting = false;
        update();
      }
    },
    close() {
      closed = true;
    },
  };
}

export type StartCheck = api.StartCheck;

export const openPipeline: OpenScreen<
  { project: c.ProjectId; pipeline?: c.PipelineId },
  PipelineScreen
> = (client, device, target) => openPipelineView(client, device, target);
