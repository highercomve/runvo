import type * as c from "@runvo/core";
import { ok, pipelineText } from "@runvo/core";
import { box } from "./box";
import type { OpenScreen, PipelineScreen } from "./interfaces";

const starterYaml = `version: 1
name: Build the site
inputs:
  branch:
    type: string
    default: main
steps:
  - id: prepare
    type: script
    image: oven/bun:1
    run: bun install
  - id: test
    type: script
    image: oven/bun:1
    run: bun test
`;

function buildInitialValues(rules: Record<string, c.InputRule>, preset?: Record<string, c.Value>): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const [key, rule] of Object.entries(rules)) {
    const val = preset?.[key] ?? rule.default;
    if (rule.type === "boolean") out[key] = Boolean(val);
    else out[key] = val !== undefined ? String(val) : "";
  }
  return out;
}

function checkLocal(yaml: string): { parsed?: c.Pipeline; problems: c.Problem[] } {
  if (!yaml) return { problems: [] };
  const read = pipelineText.read(yaml);
  if (!read.ok) return { problems: read.problems };
  const compiled = pipelineText.compile(read.value);
  if (!compiled.ok) return { parsed: read.value, problems: compiled.problems };
  return { parsed: read.value, problems: [] };
}

export const openPipeline: OpenScreen<{ project: c.ProjectId; pipeline?: c.PipelineId }, PipelineScreen> = (client, _device, target) => {
  let loading = Boolean(target.pipeline);
  let loadProblems: c.Problem[] = [];
  let pipelineId = target.pipeline;
  let name = target.pipeline ? "" : "New pipeline";
  let version: number | undefined;
  let yaml = target.pipeline ? "" : starterYaml;
  let savedYaml = target.pipeline ? "" : starterYaml;
  let savedInputRules: Record<string, c.InputRule> = {};
  let inputValues: Record<string, string | boolean> = {};
  let savedInputs: { name: string; values: Record<string, c.Value>; complete: boolean }[] = [];
  let serverProblems: c.Problem[] = [];
  let changedMeanwhile = false;
  let saving = false;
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
    const canSave = !loading && !saving && checkProblems.length === 0 && yaml.length > 0;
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
    void client.call("pipeline.check", { project: target.project, yaml }).then((result) => {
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
    async save() {
      saving = true;
      problems = [];
      savedNote = undefined;
      changedMeanwhile = false;
      update();
      try {
        const result = await client.call("pipeline.save", {
          project: target.project,
          ...(pipelineId && { id: pipelineId }),
          ...(version !== undefined && { basedOn: version }),
          yaml,
        });
        if (!result.ok) {
          problems = result.problems;
          changedMeanwhile = result.problems.some((p) => p.code === "changed_meanwhile");
          return { ok: false, problems: result.problems };
        }
        pipelineId = result.value.id;
        version = result.value.version;
        name = result.value.name;
        savedYaml = yaml;
        const read = pipelineText.read(yaml);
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
      if (!pipelineId || yaml !== savedYaml) {
        return { ok: false, problems: [{ code: "invalid", text: "Save your changes first." }] };
      }
      starting = true;
      problems = [];
      waitsFor = undefined;
      update();
      try {
        const inputs: Record<string, c.Value> = {};
        const validationProblems: c.Problem[] = [];

        for (const [key, rule] of Object.entries(savedInputRules)) {
          const raw = inputValues[key] ?? (rule.type === "boolean" ? Boolean(rule.default) : rule.default !== undefined ? String(rule.default) : "");
          if (rule.type === "boolean") {
            inputs[key] = Boolean(raw);
          } else if (rule.type === "number") {
            const text = String(raw).trim();
            if (text === "") {
              if (rule.required && rule.default === undefined) {
                validationProblems.push({ code: "invalid", text: "This input is required.", at: { field: key } });
              }
            } else {
              const num = Number(text);
              if (Number.isNaN(num)) {
                validationProblems.push({ code: "invalid", text: "Must be a number.", at: { field: key } });
              } else {
                inputs[key] = num;
              }
            }
          } else {
            const text = String(raw);
            if (text === "") {
              if (rule.required && rule.default === undefined) {
                validationProblems.push({ code: "invalid", text: "This input is required.", at: { field: key } });
              } else if (rule.default !== undefined) {
                inputs[key] = rule.default;
              }
            } else {
              inputs[key] = text;
            }
          }
        }

        if (validationProblems.length > 0) {
          problems = validationProblems;
          return { ok: false, problems: validationProblems };
        }

        const result = await client.call("start.now", { pipeline: pipelineId, inputs });
        if (!result.ok) {
          problems = result.problems;
          return result;
        }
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
};
