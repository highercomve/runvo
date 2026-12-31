import type * as api from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import type * as c from "@runvo/core";
import {
  builtInTool,
  modelChoiceKey,
  modelLevels,
  ok,
  pipelineEdit,
  pipelineText,
  refuse,
  savedAgentFields,
  toolReference,
  WORKSPACE_LOGIN_WARNING,
  withSavedAgent,
} from "@runvo/core";
import { refreshStaleUsage } from "./agents";
import { box } from "./box";
import {
  agentFields,
  approvalFields,
  common,
  fixedChoices,
  fixFields,
  groupFields,
  pipelineFields,
  scriptFields,
} from "./editorFields";
import type { Device, Drawing, EditorScreen, Field } from "./interfaces";

export type EditorInput = {
  project: c.ProjectId;
  pipeline?: c.PipelineId;
  copy?: c.PipelineId;
  example?: string;
  yaml?: string;
  proposal?: boolean;
  proposalId?: c.ProposalId;
};

function selected(pipeline: c.Pipeline, picked?: c.StepName): c.Step | c.Group | c.Pipeline {
  if (!picked) return pipeline;
  for (const item of pipeline.steps) {
    if (item.id === picked) return item;
    if ("parallel" in item) {
      const member = item.parallel.find((step) => step.id === picked);
      if (member) return member;
    }
  }
  return pipeline;
}

const fixOf = (item: ReturnType<typeof selected> | undefined) =>
  item && "fix" in item ? item.fix : undefined;

const canFix = (item: ReturnType<typeof selected>) =>
  "parallel" in item
    ? item.parallel.every(({ type }) => type === "script")
    : "type" in item && item.type === "script";

const directModelFields = ["agent", "model", "effort", "use"] as const;

type ModelSettings = Pick<
  c.AgentStep,
  (typeof directModelFields)[number] | "pick_from" | "other_maker_than" | "on_limit"
>;

function earlierAgents(pipeline: c.Pipeline, picked: c.StepName | undefined): api.Choice[] {
  const row = pipeline.steps.findIndex(
    (item) =>
      item.id === picked || ("parallel" in item && item.parallel.some(({ id }) => id === picked)),
  );
  return pipeline.steps
    .slice(0, Math.max(row, 0))
    .flatMap((item) =>
      ("parallel" in item ? item.parallel : [item]).flatMap((step) =>
        step.type === "agent" ? [{ id: step.id, name: step.id }] : [],
      ),
    );
}

type PickFrom = ModelSettings["pick_from"];
type ChoiceDraft = { levels: c.ModelLevels; unchecked: string[]; source?: string };
type ModelDraft = { direct?: ModelSettings; automatic?: ModelSettings; choices?: ChoiceDraft };

const levelKeys = (levels: c.ModelLevels) =>
  JSON.stringify(levels.filter((level) => level.length).map((level) => level.map(modelChoiceKey)));

const checkedLevels = ({ levels, unchecked }: ChoiceDraft) =>
  levels
    .map((level) => level.filter((choice) => !unchecked.includes(modelChoiceKey(choice))))
    .filter((level) => level.length);

function atPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = Object.entries(current).find(([key]) => key === part)?.[1];
  }
  return current;
}

function setPath(value: Record<string, unknown>, path: string, next: unknown): void {
  const parts = path.split(".");
  const head = parts.shift();
  if (!head) return;
  if (parts.length === 0) {
    if (next === undefined) delete value[head];
    else value[head] = next;
    return;
  }
  const child = value[head];
  const copy: Record<string, unknown> =
    typeof child === "object" && child !== null && !Array.isArray(child) ? { ...child } : {};
  setPath(copy, parts.join("."), next);
  if (Object.keys(copy).length === 0) delete value[head];
  else value[head] = copy;
}

function normalize(value: unknown): unknown {
  return value === "" || value === null ? undefined : value;
}

function conditionChoices(pipeline: c.Pipeline, picked?: c.StepName): api.Choice[] {
  const choices: api.Choice[] = Object.keys(pipeline.inputs ?? {}).map((name) => ({
    id: `inputs.${name}`,
    name: `Input: ${name}`,
  }));
  const index = pipeline.steps.findIndex(
    (item) =>
      item.id === picked ||
      ("parallel" in item && item.parallel.some((step) => step.id === picked)),
  );
  for (const item of pipeline.steps.slice(0, Math.max(index, 0))) {
    for (const step of "parallel" in item ? item.parallel : [item]) {
      choices.push(
        { id: `steps.${step.id}.status`, name: `${step.id} status` },
        { id: `steps.${step.id}.output`, name: `${step.id} result` },
      );
    }
  }
  return choices;
}

const initialYaml = `version: 1\nname: New pipeline\nsteps:\n  - id: first\n    type: script\n    image: alpine:3\n    run: echo Hello\n`;

const draftKey = (input: EditorInput, id?: c.PipelineId) =>
  `runvo:editor:${input.project}:${input.proposalId ? `proposal:${input.proposalId}` : (id ?? input.pipeline ?? (input.copy ? `copy:${input.copy}` : input.example ? `example:${input.example}` : "new"))}`;

type Draft = { yaml: string; basedOn?: number };

function readDraft(raw: string | undefined): Draft | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const yaml = Object.entries(value).find(([key]) => key === "yaml")?.[1];
    const basedOn = Object.entries(value).find(([key]) => key === "basedOn")?.[1];
    if (
      typeof yaml !== "string" ||
      (basedOn !== undefined &&
        (!Number.isInteger(basedOn) || typeof basedOn !== "number" || basedOn < 1))
    )
      return undefined;
    return { yaml, ...(typeof basedOn === "number" && { basedOn }) };
  } catch {
    return undefined;
  }
}

export function openEditor(client: Client, device: Device, input: EditorInput): EditorScreen {
  const tools = client.watch("tool.definitions", {});
  let yaml = input.yaml ?? (input.pipeline || input.copy ? "" : initialYaml);
  let pipeline: c.Pipeline | undefined;
  let picked: c.StepName | undefined;
  let drawing: Drawing = { rows: [] };
  let yamlBroken: c.Problem | undefined;
  let localProblems: c.Problem[] = [];
  let actionProblems: c.Problem[] = [];
  let lostComments: string[] = [];
  let commentsAtRisk: string[] = [];
  let draft: Draft | undefined;
  let loading = Boolean(input.pipeline || input.copy);
  let saving = false;
  let changedMeanwhile = false;
  let id = input.pipeline;
  let version: number | undefined;
  let savedYaml = input.pipeline ? yaml : "";
  let proposalBase: c.Pipeline | undefined;
  let closed = false;
  type Snapshot = {
    yaml: string;
    pipeline?: c.Pipeline;
    yamlBroken?: c.Problem;
    lostComments: string[];
    drafts: Map<c.StepName, ModelDraft>;
    picked?: c.StepName;
  };
  const snapshot = (): Snapshot => ({
    yaml,
    ...(pipeline && { pipeline }),
    ...(yamlBroken && { yamlBroken }),
    lostComments,
    drafts: new Map(modelDrafts),
    picked,
  });
  const history: Snapshot[] = [];
  let future: Snapshot[] = [];
  let coalescing: string | undefined;
  type PipelineChange = { key?: string; apply?: () => void; selection?: { picked?: c.StepName } };
  let pendingCommentChange: { next: c.Pipeline; change: PipelineChange } | undefined;
  let agents: api.AgentView[] = [];
  let agentChoices: Loaded<api.Choice[]> = { is: "loading" };
  let modelChoices: Loaded<api.Choice[]> = { is: "loading" };
  let agentsLoaded = false;
  let agentsPending = false;
  let loadedLogin: c.LoginId | undefined;
  let choicesSeq = 0;
  const refreshedUsage = new Set<c.LoginId>();
  const catalog = client.watch("agent.saved", {});
  const lists = client.watch("agent.model_lists", {});
  let modelDrafts = new Map<c.StepName, ModelDraft>();

  const savedVersions = () => {
    const found = catalog.now();
    if (found.is !== "ready") return found;
    return {
      ...found,
      value: found.value.flatMap((agent) =>
        agent.versions.map((version) => ({
          id: `${agent.name}@${version.version}`,
          name: `${agent.name} (version ${version.version})${agent.archived ? " · archived" : ""}`,
          archived: agent.archived,
          version,
          newest: agent.versions[0]?.version,
        })),
      ),
    };
  };

  const savedSelection = (ref: unknown, found = savedVersions()) => {
    return found.is === "ready" ? found.value.find(({ id }) => id === ref) : undefined;
  };

  const usesNamedList = (versions: ReturnType<typeof savedVersions>) => {
    const named = (settings: ModelSettings | undefined) =>
      typeof (
        settings?.pick_from ??
        (settings?.use
          ? savedSelection(settings.use, versions)?.version.definition.pick_from
          : undefined)
      ) === "string";
    const stepUsesList = (step: c.Step) => named(step.type === "agent" ? step : fixOf(step));
    return (
      pipeline?.steps.some((item) =>
        "parallel" in item
          ? named(item.fix) || item.parallel.some(stepUsesList)
          : stepUsesList(item),
      ) ?? false
    );
  };

  const listLevels = (choices: Loaded<c.ModelList[]>, name: string) =>
    choices.is === "ready" ? choices.value.find((list) => list.name === name)?.levels : undefined;

  const choiceDraft = (
    value: PickFrom,
    draft: ChoiceDraft | undefined,
    choices = lists.now(),
  ): ChoiceDraft | undefined => {
    const levels = typeof value === "string" ? listLevels(choices, value) : value;
    if (!levels) return;
    if (
      draft &&
      (typeof value !== "string" || value === draft.source) &&
      levelKeys(checkedLevels(draft)) === levelKeys(levels)
    )
      return draft;
    return {
      levels: levels.filter((level) => level.length),
      unchecked: [],
      ...(typeof value === "string" && { source: value }),
    };
  };
  const problems = () => [...localProblems, ...actionProblems];
  const fields = (versions: ReturnType<typeof savedVersions>): Field[] => {
    if (!pipeline) return [];
    const target = selected(pipeline, picked);
    const group = "parallel" in target;
    const descriptions =
      target === pipeline
        ? pipelineFields
        : group
          ? groupFields
          : "type" in target
            ? [
                ...common,
                ...(target.type === "agent"
                  ? agentFields
                  : target.type === "script"
                    ? scriptFields
                    : approvalFields),
              ]
            : pipelineFields;
    const fix = fixOf(target);
    const memberOfFix = pipeline.steps.some(
      (item) =>
        "parallel" in item && item.fix && item.parallel.some((member) => member.id === picked),
    );
    const fixes =
      (canFix(target) && !memberOfFix) || fix
        ? fixFields.filter(
            ({ name }) =>
              name === "fix" ||
              (fix &&
                !(
                  fix.pick_from
                    ? directModelFields.map((field) => `fix.${field}`)
                    : [
                        "fix.other_maker_than",
                        ...(fix.use ? ["fix.agent", "fix.model", "fix.effort"] : []),
                      ]
                ).includes(name)),
          )
        : [];
    const currentPipeline = pipeline;
    const saved = "type" in target && target.type === "agent" && target.use !== undefined;
    const picks = "type" in target && target.type === "agent" && target.pick_from;
    const hidden: readonly string[] = picks
      ? directModelFields
      : [
          "other_maker_than",
          ...(saved ? savedAgentFields.filter((name) => name !== "pick_from") : []),
        ];
    const inheritedKnowledge =
      saved && "use" in target
        ? savedSelection(target.use, versions)?.version.definition.knowledge
        : undefined;
    return [...descriptions, ...fixes]
      .filter((d) => !hidden.includes(d.name))
      .map((d) => {
        let choices: Loaded<api.Choice[]> | undefined;
        const fixed = fixedChoices(d.name);
        if (fixed) choices = { is: "ready", value: fixed, old: false };
        if (d.name.endsWith("other_maker_than"))
          choices = { is: "ready", value: earlierAgents(currentPipeline, picked), old: false };
        if (d.kind === "condition")
          choices = { is: "ready", value: conditionChoices(currentPipeline, picked), old: false };
        if (d.name === "use" || d.name === "fix.use") {
          const current = atPath(target, d.name);
          choices =
            versions.is === "ready"
              ? {
                  ...versions,
                  value: versions.value.filter(({ archived, id }) => !archived || id === current),
                }
              : versions;
        }
        if (d.name === "agent" || d.name === "fix.agent") choices = agentChoices;
        if (d.name === "model" || d.name === "fix.model") choices = modelChoices;
        if (d.name === "effort" || d.name === "fix.effort") {
          const model = atPath(target, d.name.replace(/effort$/, "model"));
          const models = modelChoices.is === "ready" ? modelChoices.value : [];
          const match = models.find((choice) => choice.id === model);
          choices =
            modelChoices.is === "ready"
              ? {
                  is: "ready",
                  value: (match?.efforts ?? []).map((effort) => ({ id: effort, name: effort })),
                  old: false,
                }
              : modelChoices;
        }
        const problem =
          problems().find(
            (p) =>
              p.at?.step === picked &&
              (p.at?.field === d.name || p.at?.field?.startsWith(`${d.name}.`)),
          ) ??
          (target === pipeline
            ? problems().find(
                (p) => p.at?.field === d.name || p.at?.field?.startsWith(`${d.name}.`),
              )
            : undefined);
        const value =
          d.name === "workspace" && target !== pipeline
            ? atPath(target, d.name) === "none"
            : d.name === "fix"
              ? Boolean(fix)
              : d.name === "fix.rounds"
                ? (fix?.rounds ?? 2)
                : atPath(target, d.name);
        const inherits =
          d.name === "tools" &&
          Array.isArray(value) &&
          value.some((entry) => {
            const ref = toolReference.safeParse(entry).data;
            const name = typeof ref === "string" ? ref : ref?.use;
            const known = tools.now();
            return (
              builtInTool.safeParse(name).success ||
              (known.is === "ready" && known.value.some(({ id, login }) => id === name && login))
            );
          }) &&
          atPath(target, "workspace") !== "none";
        const help = inherits ? WORKSPACE_LOGIN_WARNING : d.help;
        const base = {
          name: d.name,
          label: d.label,
          help,
          inGroup: d.inGroup,
          ...(problem && { problem: problem.text }),
        };
        if (d.kind === "model-pick") {
          const choices = lists.now();
          const value = d.name === "fix.pick_from" ? fix?.pick_from : picks || undefined;
          const draft = choiceDraft(
            value,
            picked ? modelDrafts.get(picked)?.choices : undefined,
            choices,
          );
          return {
            ...base,
            kind: d.kind,
            value,
            draft,
            onLimit:
              d.name === "fix.pick_from"
                ? fix?.on_limit
                : atPath(target, "on_limit") === "next"
                  ? "next"
                  : undefined,
            choices,
            canEnable: Boolean(
              (picked && modelDrafts.get(picked)?.automatic?.pick_from) ||
                (choices.is === "ready" && choices.value.length),
            ),
          };
        }
        if (d.kind === "condition") {
          const conditionValue: Record<string, unknown> | undefined =
            typeof value === "object" && value !== null && !Array.isArray(value)
              ? { ...value }
              : undefined;
          return {
            ...base,
            kind: d.kind,
            value: conditionValue,
            choices: choices ?? { is: "ready", value: [], old: false },
          };
        }
        if (d.kind === "choice")
          return {
            ...base,
            kind: d.kind,
            value:
              typeof value === "string"
                ? value
                : d.name === "knowledge"
                  ? (inheritedKnowledge ?? "read")
                  : undefined,
            choices: choices ?? { is: "ready", value: [], old: false },
          };
        if (d.kind === "inputs")
          return {
            ...base,
            kind: d.kind,
            value:
              typeof value === "object" && value !== null && !Array.isArray(value)
                ? { ...value }
                : undefined,
            choices: choices ?? { is: "ready", value: [], old: false },
          };
        if (d.kind === "pairs")
          return {
            ...base,
            kind: d.kind,
            value:
              typeof value === "object" && value !== null && !Array.isArray(value)
                ? { ...value }
                : undefined,
          };
        if (d.kind === "list")
          return { ...base, kind: d.kind, value: Array.isArray(value) ? [...value] : undefined };
        if (d.kind === "switch")
          return { ...base, kind: d.kind, value: typeof value === "boolean" ? value : undefined };
        return { ...base, kind: d.kind, value };
      });
  };

  // A refused move, removal or save changes nothing, so it can be tried again; a refused field
  // value must be corrected first.
  const blocked = () =>
    localProblems.length > 0 || actionProblems.some((p) => p.at?.field !== undefined);

  const readState = () => {
    const found = savedVersions();
    const target = pipeline && selected(pipeline, picked);
    const saved = target && "use" in target ? savedSelection(target.use, found) : undefined;
    return {
      drawing,
      savedAgentChoices:
        found.is === "ready" ? found.value.filter(({ archived }) => !archived) : [],
      ...(saved && { savedAgentVersion: saved.version }),
      ...(!saved?.archived &&
        saved?.newest !== undefined &&
        saved.newest > saved.version.version && {
          savedAgentNotice: `Version ${saved.newest} is available.`,
        }),
      ...(picked && { picked }),
      fields: fields(found),
      yaml,
      ...(yamlBroken && { yamlBroken }),
      canUndo: history.length > 0,
      canRedo: future.length > 0,
      canSave:
        !loading &&
        !saving &&
        !changedMeanwhile &&
        !yamlBroken &&
        commentsAtRisk.length === 0 &&
        !blocked() &&
        (yaml !== savedYaml || usesNamedList(found) || input.proposalId !== undefined),
      saving,
      changedMeanwhile,
      ...(input.proposalId &&
        version !== undefined && { reviewBase: { yaml: savedYaml, version } }),
      problems: problems(),
      lostComments,
      commentsAtRisk,
      ...(draft && { draft: draft.yaml }),
      loading,
    };
  };
  const state = box(readState());
  const update = () => {
    if (!closed) state.set(readState());
  };
  const stopCatalog = catalog.changed(update);
  const clearAvailableLists = () => {
    const available = lists.now();
    if (available.is === "ready") {
      actionProblems = actionProblems.filter(
        (problem) =>
          !["pick_from", "fix.pick_from"].includes(problem.at?.field ?? "") ||
          !available.value.some(
            ({ name }) => problem.text === `There is no model list named "${name}".`,
          ),
      );
    }
    update();
  };
  const stopLists = lists.changed(clearAvailableLists);
  const stopTools = tools.changed(update);
  const rememberDraft = () => {
    const untouchedNew = !id && !input.copy && !input.yaml && yaml === initialYaml;
    device.remember.set(
      draftKey(input, id),
      yaml === savedYaml || untouchedNew
        ? ""
        : JSON.stringify({ yaml, ...(version !== undefined && { basedOn: version }) }),
    );
  };

  const renderPipeline = (next: c.Pipeline) => {
    pipeline = next;
    yamlBroken = undefined;
    const checked = pipelineText.compile(next);
    localProblems = checked.ok ? [] : checked.problems;
    const changed =
      proposalBase && input.proposal
        ? new Set(
            pipelineEdit
              .difference(proposalBase, next)
              .map((d) => d.step)
              .filter((s) => s !== undefined),
          )
        : undefined;
    const rows: Drawing["rows"] = [];
    for (const item of next.steps) {
      const steps = "parallel" in item ? item.parallel : [item];
      const fixes = (fixOf(item) ? [item] : steps).flatMap((target) => {
        const fix = fixOf(target);
        return fix ? [{ name: target.id, rounds: fix.rounds ?? 2 }] : [];
      });
      rows.push({
        ...("parallel" in item && { group: item.id }),
        ...(fixes.length > 0 && { fixes }),
        steps: steps.map((step) => ({
          name: step.id,
          type: step.type,
          title: step.id,
          problems: localProblems.filter(
            (p) => p.at?.step === step.id || ("parallel" in item && p.at?.step === item.id),
          ),
          ...((changed?.has(step.id) || ("parallel" in item && changed?.has(item.id))) && {
            changed: true,
          }),
        })),
      });
    }
    drawing = { rows };
    if (picked && selected(next, picked) === next) picked = undefined;
  };

  const inspect = (keepLast = true) => {
    const read = pipelineText.read(yaml, input.example ? { draft: true } : undefined);
    if (!read.ok) {
      yamlBroken = read.problems[0];
      localProblems = read.problems;
      if (!keepLast) {
        pipeline = undefined;
        drawing = { rows: [] };
      }
      return;
    }
    renderPipeline(read.value);
  };

  // Core's read checks references too. A form edit may temporarily have a broken reference,
  // so keep its structurally valid pipeline and show compile problems on its cards.
  const commitPipeline = (next: c.Pipeline, change: PipelineChange = {}, confirmed = false) => {
    const { key, apply, selection } = change;
    const written = pipelineText.write(next, yaml);
    if (written.yaml === yaml) {
      apply?.();
      update();
      return;
    }
    if (written.lostComments.length > 0 && !confirmed) {
      pendingCommentChange = { next, change };
      commentsAtRisk = written.lostComments;
      update();
      return;
    }
    pendingCommentChange = undefined;
    commentsAtRisk = [];
    if (coalescing !== key || key === undefined) history.push(snapshot());
    future = [];
    coalescing = key;
    apply?.();
    if (selection) picked = selection.picked;
    yaml = written.yaml;
    lostComments = written.lostComments;
    renderPipeline(next);
    actionProblems = [];
    rememberDraft();
    update();
  };

  const loadChoices = (again: boolean) => {
    const target = pipeline ? selected(pipeline, picked) : undefined;
    const workingAgent =
      target && "type" in target && target.type === "agent" ? target : fixOf(target);
    if (!workingAgent || workingAgent.use !== undefined) return;
    if (agentsPending && !again) return;
    const seq = ++choicesSeq;
    const loadModel = () => {
      const current = pipeline ? selected(pipeline, picked) : undefined;
      const agent =
        current && "type" in current && current.type === "agent"
          ? current.agent
          : fixOf(current)?.agent;
      const login = agents.find((a) => a.agent === agent && a.state === "ready")?.login;
      if (!login) {
        modelChoices = { is: "ready", value: [], old: false };
        loadedLogin = undefined;
        update();
        return;
      }
      if (!again && loadedLogin === login && modelChoices.is !== "loading") return;
      loadedLogin = login;
      modelChoices = { is: "loading" };
      update();
      void client.call("agent.choices", { login, askAgain: again }).then((choices) => {
        if (closed || seq !== choicesSeq) return;
        modelChoices = choices.ok
          ? { is: "ready", value: choices.value.models, old: false }
          : { is: "failed", problems: choices.problems };
        update();
      });
    };
    if (agentsLoaded && !again) {
      loadModel();
      return;
    }
    agentsPending = true;
    if (agentChoices.is !== "ready") agentChoices = { is: "loading" };
    update();
    void client.call("agent.list", {}).then((result) => {
      if (closed || seq !== choicesSeq) return;
      agentsPending = false;
      if (!result.ok) {
        agentChoices = { is: "failed", problems: result.problems };
        modelChoices = agentChoices;
        update();
        return;
      }
      agents = result.value;
      agentsLoaded = true;
      const stateNote: Partial<Record<api.AgentView["state"], string>> = {
        signed_out: "Not signed in",
        quota: "Quota used up",
        checking: "Checking sign-in",
        other_account: "New account waiting",
      };
      agentChoices = {
        is: "ready",
        value: agents.map((a) => {
          const note = stateNote[a.state];
          return {
            id: a.agent,
            name: note ? `${a.name} (${note.toLowerCase()})` : a.name,
            ...(note && { description: note }),
          };
        }),
        old: false,
      };
      loadModel();
      update();
    });
  };

  if (!loading) {
    inspect(false);
    const remembered = readDraft(device.remember.get(draftKey(input)));
    if (remembered && remembered.yaml !== yaml) draft = remembered;
    update();
  } else {
    const source = input.pipeline ?? input.copy;
    if (source)
      void client.call("pipeline.get", { id: source }).then((result) => {
        if (closed) return;
        loading = false;
        if (result.ok) {
          yaml = result.value.yaml;
          savedYaml = input.copy ? "" : yaml;
          if (!input.copy) {
            id = result.value.id;
            version = result.value.version;
          }
          inspect(false);
          if (input.proposal) {
            proposalBase = pipeline;
            if (input.yaml) {
              yaml = input.yaml;
              inspect();
            }
          }
          const remembered = readDraft(device.remember.get(draftKey(input, id)));
          if (remembered && remembered.yaml !== yaml && (!id || remembered.basedOn !== undefined))
            draft = remembered;
        } else actionProblems = result.problems;
        update();
      });
  }

  const changeYaml = (next: string, key?: string) => {
    if (next === yaml) return;
    pendingCommentChange = undefined;
    commentsAtRisk = [];
    if (coalescing !== key || key === undefined) history.push(snapshot());
    future = [];
    coalescing = key;
    yaml = next;
    lostComments = [];
    actionProblems = [];
    inspect();
    if (pipeline && !yamlBroken) {
      for (const [step, draft] of modelDrafts) {
        const target = selected(pipeline, step);
        const settings = "type" in target && target.type === "agent" ? target : fixOf(target);
        if (target === pipeline) modelDrafts.delete(step);
        else if (
          settings?.pick_from &&
          draft.choices &&
          choiceDraft(settings.pick_from, draft.choices) !== draft.choices
        ) {
          modelDrafts.set(step, { ...draft, choices: undefined });
        }
      }
      loadChoices(false);
    }
    rememberDraft();
    update();
  };

  const performSave = async (): Promise<c.Result<c.PipelineId>> => {
    if (saving) return refuse("invalid", "A save is already in progress.");
    if (!readState().canSave)
      return refuse(
        "invalid",
        changedMeanwhile
          ? "Choose how to handle the newer version first."
          : "Fix the problems before saving.",
      );
    saving = true;
    actionProblems = [];
    const sentYaml = yaml;
    update();
    try {
      const basedOn = version;
      const result = input.proposalId
        ? await client
            .call("pipeline.decide_proposal", {
              id: input.proposalId,
              decision: "save",
              yaml: sentYaml,
              basedOn,
            })
            .then((answer) => {
              if (!answer.ok) return answer;
              const { savedPipeline, savedVersion } = answer.value;
              return savedPipeline && savedVersion
                ? ok({ id: savedPipeline, version: savedVersion })
                : refuse("unavailable", "The proposal could not be saved.");
            })
        : await client.call("pipeline.save", {
            project: input.project,
            ...(id && { id }),
            ...(basedOn !== undefined && { basedOn }),
            yaml: sentYaml,
          });
      if (!result.ok) {
        actionProblems = result.problems;
        changedMeanwhile = result.problems.some((p) => p.code === "changed_meanwhile");
        clearAvailableLists();
        return result;
      }
      const oldDraftKey = draftKey(input, id);
      id = result.value.id;
      version = result.value.version;
      savedYaml = sentYaml;
      changedMeanwhile = false;
      device.remember.set(oldDraftKey, "");
      rememberDraft();
      return ok(id);
    } finally {
      saving = false;
      update();
    }
  };

  function changeModel(
    field: string,
    value: unknown,
    current: ModelSettings,
    step: c.StepName,
  ): { fields: Record<string, unknown>; draft?: ModelDraft } | undefined {
    if (field.endsWith("other_maker_than")) return { fields: { other_maker_than: value } };
    const draft = { ...modelDrafts.get(step) };
    if (field.endsWith("model_mode")) {
      if (value === "automatic" && !current.pick_from) {
        const available = lists.now();
        const pick =
          draft.automatic?.pick_from ??
          (available.is === "ready" ? available.value[0]?.name : undefined);
        if (!pick) return;
        draft.direct = {
          agent: current.agent,
          model: current.model,
          effort: current.effort,
          use: current.use,
          other_maker_than: current.other_maker_than,
        };
        return {
          fields: {
            agent: undefined,
            model: undefined,
            effort: undefined,
            use: undefined,
            pick_from: pick,
            other_maker_than: draft.automatic?.other_maker_than,
            on_limit: draft.automatic?.on_limit,
          },
          draft,
        };
      }
      if (value === "one" && current.pick_from) {
        draft.automatic = {
          pick_from: current.pick_from,
          other_maker_than: current.other_maker_than,
          on_limit: current.on_limit,
        };
        return {
          fields: {
            pick_from: undefined,
            other_maker_than: undefined,
            on_limit: undefined,
            ...draft.direct,
          },
          draft,
        };
      }
      return;
    }
    if (typeof value === "string")
      return {
        fields: { pick_from: value, on_limit: undefined },
        draft: { ...draft, choices: undefined },
      };
    const parsed = modelLevels.safeParse(
      field.endsWith("model_levels") ? atPath(value, "levels") : value,
    );
    if (!parsed.success) return;
    if (!field.endsWith("model_levels"))
      return { fields: { pick_from: parsed.data }, draft: { ...draft, choices: undefined } };
    const unchecked = atPath(value, "unchecked");
    if (
      !Array.isArray(unchecked) ||
      !unchecked.every((key): key is string => typeof key === "string")
    )
      return;
    const source = choiceDraft(current.pick_from, draft.choices)?.source;
    const choices = { levels: parsed.data, unchecked, source };
    const active = checkedLevels(choices);
    if (!active.length) return;
    const original = source ? listLevels(lists.now(), source) : undefined;
    const named = original && levelKeys(original) === levelKeys(active) ? source : undefined;
    const listsNow = lists.now();
    const inherited =
      source && listsNow.is === "ready"
        ? listsNow.value.find(({ name }) => name === source)?.onLimit
        : undefined;
    return {
      fields: {
        pick_from: named ?? active,
        on_limit: named ? undefined : (current.on_limit ?? inherited),
      },
      draft: { ...draft, choices },
    };
  }

  const editPipeline = (edit: Parameters<EditorScreen["edit"]>[0], key?: string) => {
    if (!pipeline || yamlBroken) return;
    const result = pipelineEdit.apply(pipeline, edit);
    if (!result.ok) {
      actionProblems = result.problems;
      update();
      return;
    }
    if (edit.do !== "rename" && edit.do !== "remove") {
      commitPipeline(result.value, { key });
      return;
    }
    const nextPicked = picked !== edit.step ? picked : edit.do === "rename" ? edit.to : undefined;
    commitPipeline(result.value, {
      key,
      selection: { picked: nextPicked },
      apply: () => {
        const draft = modelDrafts.get(edit.step);
        modelDrafts.delete(edit.step);
        if (draft && edit.do === "rename") modelDrafts.set(edit.to, draft);
        for (const [step, draft] of modelDrafts) {
          if (draft.automatic?.other_maker_than === edit.step) {
            modelDrafts.set(step, {
              ...draft,
              automatic: {
                ...draft.automatic,
                other_maker_than: edit.do === "rename" ? edit.to : undefined,
              },
            });
          }
        }
      },
    });
  };

  return {
    now: state.now,
    changed: state.changed,
    edit: editPipeline,
    pick(step) {
      picked = step;
      coalescing = undefined;
      update();
      loadChoices(false);
    },
    set(field, raw) {
      if (!pipeline || yamlBroken) return;
      const value =
        field === "workspace" && typeof raw === "boolean"
          ? raw
            ? "none"
            : undefined
          : normalize(raw);
      if (picked) {
        const target = selected(pipeline, picked);
        if (target === pipeline) return;
        if (field === "id" && !("parallel" in target)) {
          editPipeline({ do: "rename", step: picked, to: String(value ?? "") }, "field:id");
          return;
        }
        const modelEdit = /(?:^|\.)(pick_from|model_levels|model_mode|other_maker_than)$/.test(
          field,
        );
        const settings = field.startsWith("fix.")
          ? fixOf(target)
          : "type" in target && target.type === "agent"
            ? target
            : undefined;
        const modelChange =
          modelEdit && settings ? changeModel(field, value, settings, picked) : undefined;
        if (modelEdit && !modelChange) return;
        const changes = modelChange?.fields;
        const stepId = picked;
        const nextDraft = modelChange?.draft;
        const apply = nextDraft ? () => modelDrafts.set(stepId, nextDraft) : undefined;
        if (field === "fix" || field.startsWith("fix.")) {
          if (!canFix(target) && !fixOf(target)) return;
          const fix = { ...fixOf(target) };
          if (changes) {
            for (const [name, next] of Object.entries(changes)) setPath(fix, name, next);
          } else if (field !== "fix") setPath(fix, field.slice(4), value);
          if (field === "fix.use" && value) {
            delete fix.agent;
            delete fix.model;
            delete fix.effort;
          }
          const updateFix = <T extends c.Step | c.Group>(item: T): T =>
            item.id === picked
              ? { ...item, fix: field === "fix" && !value ? undefined : fix }
              : item;
          const steps = pipeline.steps.map((item) =>
            "parallel" in item
              ? updateFix({ ...item, parallel: item.parallel.map(updateFix) })
              : updateFix(item),
          );
          commitPipeline({ ...pipeline, steps }, { key: `${picked}:${field}`, apply });
          if (
            field === "fix" ||
            field === "fix.agent" ||
            field === "fix.use" ||
            field === "fix.model_mode"
          )
            loadChoices(false);
          return;
        }
        if ("parallel" in target) {
          if (field === "id") {
            actionProblems = [
              {
                code: "invalid",
                text: "Group names cannot be changed here.",
                at: { step: picked, field },
              },
            ];
            update();
            return;
          }
          const steps = pipeline.steps.map((item) => (item.id === picked ? { ...item } : item));
          const group = steps.find((item) => item.id === picked);
          if (!group || !("parallel" in group)) return;
          setPath(group, field, value);
          commitPipeline({ ...pipeline, steps }, { key: `group:${picked}:${field}` });
          return;
        }
        const fields: Record<string, unknown> = changes ?? { [field]: value };
        if (field === "use" && "type" in target && target.type === "agent") {
          if (value !== undefined) {
            for (const name of savedAgentFields) fields[name] = undefined;
          } else if (target.use) {
            const saved = savedSelection(target.use);
            if (saved) {
              const {
                id: _id,
                type: _type,
                ...direct
              } = withSavedAgent(target, saved.version.definition);
              Object.assign(fields, direct);
            }
          }
        }
        const result = pipelineEdit.apply(pipeline, { do: "change", step: picked, fields });
        if (!result.ok) {
          if (field !== "type") {
            const incomplete = {
              ...pipeline,
              steps: pipeline.steps.map((item) =>
                "parallel" in item
                  ? {
                      ...item,
                      parallel: item.parallel.map((member) =>
                        member.id === picked ? { ...member } : member,
                      ),
                    }
                  : item.id === picked
                    ? { ...item }
                    : item,
              ),
            };
            const step = selected(incomplete, picked);
            if (step !== incomplete && !("parallel" in step)) {
              for (const [name, next] of Object.entries(fields)) setPath(step, name, next);
              commitPipeline(incomplete, { key: `field:${picked}:${field}`, apply });
              if (field === "model_mode") loadChoices(false);
              return;
            }
          }
          actionProblems = result.problems;
          update();
          return;
        }
        commitPipeline(result.value, { key: `field:${picked}:${field}`, apply });
        if (field === "agent" || field === "use" || field === "model_mode") loadChoices(false);
      } else {
        const settings: Record<string, unknown> = {};
        settings[field] = value;
        const root = field.split(".")[0];
        if (!root) return;
        if (field.includes(".")) {
          const original = atPath(pipeline, root);
          const merged: Record<string, unknown> =
            typeof original === "object" && original !== null && !Array.isArray(original)
              ? { ...original }
              : {};
          setPath(merged, field.slice(root.length + 1), value);
          settings[root] = Object.keys(merged).length > 0 ? merged : undefined;
        }
        const result = pipelineEdit.apply(pipeline, { do: "settings", fields: settings });
        if (!result.ok) {
          if (field !== "steps" && field !== "version") {
            const incomplete = { ...pipeline };
            setPath(incomplete, field, value);
            commitPipeline(incomplete, { key: `pipeline:${field}` });
            return;
          }
          actionProblems = result.problems;
          update();
          return;
        }
        commitPipeline(result.value, { key: `pipeline:${field}` });
      }
    },
    typeYaml(next) {
      changeYaml(next, "yaml");
    },
    undo() {
      pendingCommentChange = undefined;
      commentsAtRisk = [];
      const previous = history.pop();
      if (previous === undefined) return;
      future.push(snapshot());
      yaml = previous.yaml;
      modelDrafts = previous.drafts;
      if (previous.pipeline && picked && selected(previous.pipeline, picked) === previous.pipeline)
        picked = previous.picked;
      coalescing = undefined;
      if (previous.pipeline && !previous.yamlBroken) renderPipeline(previous.pipeline);
      else inspect();
      actionProblems = [];
      lostComments = previous.lostComments;
      rememberDraft();
      update();
      loadChoices(false);
    },
    redo() {
      pendingCommentChange = undefined;
      commentsAtRisk = [];
      const next = future.pop();
      if (next === undefined) return;
      history.push(snapshot());
      yaml = next.yaml;
      modelDrafts = next.drafts;
      if (next.pipeline && picked && selected(next.pipeline, picked) === next.pipeline)
        picked = next.picked;
      coalescing = undefined;
      if (next.pipeline && !next.yamlBroken) renderPipeline(next.pipeline);
      else inspect();
      actionProblems = [];
      lostComments = next.lostComments;
      rememberDraft();
      update();
      loadChoices(false);
    },
    places(step) {
      return pipeline && !yamlBroken ? pipelineEdit.places(pipeline, step) : [];
    },
    insertResultOf(step, field) {
      if (!pipeline || !picked || yamlBroken) return;
      const before = pipeline.steps.findIndex(
        (item) =>
          item.id === picked ||
          ("parallel" in item && item.parallel.some((member) => member.id === picked)),
      );
      const source = pipeline.steps.findIndex(
        (item) =>
          item.id === step ||
          ("parallel" in item && item.parallel.some((member) => member.id === step)),
      );
      if (source < 0 || source >= before) return;
      const target = selected(pipeline, picked);
      const existing = atPath(target, field);
      if (typeof existing !== "string" && existing !== undefined) return;
      this.set(field, `${existing ?? ""}\${{ steps.${step}.output }}`);
    },
    refreshUsage(login) {
      if (refreshedUsage.has(login)) return;
      refreshedUsage.add(login);
      refreshStaleUsage(client, login);
    },
    askChoicesAgain() {
      loadChoices(true);
    },
    restoreDraft() {
      if (!draft) return;
      const remembered = draft;
      draft = undefined;
      if (!input.proposalId && id && version !== undefined && remembered.basedOn !== undefined) {
        changedMeanwhile = version > remembered.basedOn;
        version = remembered.basedOn;
      }
      coalescing = undefined;
      changeYaml(remembered.yaml);
    },
    discardDraft() {
      draft = undefined;
      device.remember.set(draftKey(input, id), "");
      update();
    },
    confirmCommentLoss(yes) {
      const pending = pendingCommentChange;
      pendingCommentChange = undefined;
      commentsAtRisk = [];
      if (yes && pending) {
        commitPipeline(pending.next, pending.change, true);
        loadChoices(false);
      } else update();
    },
    async takeNewerVersion() {
      if (!id) return refuse("invalid", "There is no saved pipeline to load.");
      if (saving) return refuse("invalid", "A save is already in progress.");
      const result = await client.call("pipeline.get", { id });
      if (!result.ok) {
        actionProblems = result.problems;
        update();
        return result;
      }
      version = result.value.version;
      savedYaml = result.value.yaml;
      changedMeanwhile = false;
      actionProblems = [];
      coalescing = undefined;
      changeYaml(result.value.yaml);
      rememberDraft();
      update();
      return ok(null);
    },
    async reviewNewerVersion() {
      if (!input.proposalId || !id || saving)
        return refuse("invalid", "There is no pipeline version to review.");
      saving = true;
      update();
      try {
        const latest = await client.call("pipeline.get", { id });
        if (!latest.ok) {
          actionProblems = latest.problems;
          return latest;
        }
        savedYaml = latest.value.yaml;
        version = latest.value.version;
        const current = pipelineText.read(savedYaml);
        proposalBase = current.ok ? current.value : undefined;
        inspect();
        changedMeanwhile = false;
        actionProblems = [];
        rememberDraft();
        return ok(null);
      } finally {
        saving = false;
        update();
      }
    },
    async saveAnyway() {
      if (input.proposalId)
        return refuse("invalid", "Review the newer pipeline version before saving.");
      if (!changedMeanwhile || !id)
        return refuse("invalid", "There is no newer version to save over.");
      if (saving) return refuse("invalid", "A save is already in progress.");
      saving = true;
      update();
      let latest: c.Result<api.PipelineView & { yaml: string }>;
      try {
        latest = await client.call("pipeline.get", { id });
      } finally {
        saving = false;
      }
      if (!latest.ok) {
        actionProblems = latest.problems;
        update();
        return latest;
      }
      version = latest.value.version;
      changedMeanwhile = false;
      actionProblems = [];
      update();
      return performSave();
    },
    save: performSave,
    close() {
      closed = true;
      stopCatalog();
      stopLists();
      catalog.close();
      lists.close();
      stopTools();
      tools.close();
    },
  };
}
