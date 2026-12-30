import type { PipelineExample, PipelineProposal } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openEditor, showHiddenChars } from "@runvo/screens";
import { useBlocker } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { PageShell, ProblemsList, ProjectName } from "./components";
import {
  type DragSource,
  EditorCanvas,
  makeApprovalStep,
  makeScriptStep,
  uniqueStepId,
} from "./EditorCanvas";
import { EditorFields } from "./EditorFields";
import { HiddenYamlChars, ProposalDifference } from "./PipelineProposals";
import { AgentDefinition } from "./SavedAgentsPage";
import { useScreen, useWatched } from "./useScreen";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

function readPipelineNameFromYaml(yaml: string): string | undefined {
  const match = yaml.match(/^name:\s*(.+)$/m);
  if (!match?.[1]) return undefined;
  return match[1].trim().replace(/^["']|["']$/g, "");
}

function findEarlierSteps(
  drawing: { rows: { steps: { name: c.StepName }[] }[] },
  picked?: c.StepName,
): c.StepName[] {
  if (!picked) return [];
  const rowIndex = drawing.rows.findIndex((r) => r.steps.some((s) => s.name === picked));
  if (rowIndex <= 0) return [];
  return drawing.rows.slice(0, rowIndex).flatMap((r) => r.steps.map((s) => s.name));
}

export type EditorPageProps = {
  client: Client;
  device: Device;
  projectId: c.ProjectId;
  pipelineId?: c.PipelineId;
  copyId?: c.PipelineId;
  proposal?: PipelineProposal;
  example?: PipelineExample;
  onHome: () => void;
  onBackToProject: () => void;
  onBack?: () => void;
  onSaved: (id: c.PipelineId) => void;
  onOpenAgents?: () => void;
};

export function EditorPage({
  client,
  device,
  projectId,
  pipelineId,
  copyId,
  proposal,
  example: initialExample,
  onHome,
  onBackToProject,
  onBack = onBackToProject,
  onSaved,
  onOpenAgents,
}: EditorPageProps) {
  const [example] = useState(initialExample);
  const { screen, state } = useScreen(
    () =>
      openEditor(client, device, {
        project: projectId,
        ...(pipelineId && { pipeline: pipelineId }),
        ...(copyId && { copy: copyId }),
        ...(example && { example: example.name, yaml: example.yaml }),
        ...(proposal && { proposal: true, proposalId: proposal.id, yaml: proposal.yaml }),
      }),
    [
      client,
      device,
      projectId,
      pipelineId,
      copyId,
      proposal?.id,
      proposal?.yaml,
      example?.name,
      example?.yaml,
    ],
  );
  const liveState = useWatched(client.live.state);
  const offline = liveState !== "connected";
  const [view, setView] = useState<"drawing" | "yaml">("drawing");
  const [drag, setDrag] = useState<DragSource | undefined>(undefined);
  const [liveMessage, setLiveMessage] = useState("");
  const [removedNotice, setRemovedNotice] = useState<string | undefined>(undefined);
  const [savedYaml, setSavedYaml] = useState<string | undefined>(undefined);
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [secretChoices, setSecretChoices] = useState<string[]>([]);
  const [agentChoices, setAgentChoices] = useState<{ id: string; name: string }[]>([]);
  const [definitions, setDefinitions] = useState<c.SavedTool[]>([]);
  const [toolChoices, setToolChoices] = useState<{ tool: c.ToolName; name: string }[]>([]);
  const [connectionChoices, setConnectionChoices] = useState<string[]>([]);
  const allowNextNavigateRef = useRef(false);
  const justDraggedRef = useRef(false);
  useEffect(() => {
    let active = true;
    void Promise.all([
      client.call("secret.list", {}),
      client.call("connection.list", {}),
      client.call("tool.list", {}),
      client.call("agent.list", {}),
      client.call("tool.definitions", {}),
    ]).then(([secrets, connections, tools, agents, definitions]) => {
      if (!active) return;
      if (agents.ok)
        setAgentChoices(
          agents.value
            .filter((row) => row.state === "ready")
            .map((row) => ({ id: row.agent, name: row.name })),
        );
      if (secrets.ok)
        setSecretChoices(
          secrets.value
            .filter((row) => row.on && (!row.project || row.project === projectId))
            .map((row) => row.name),
        );
      if (definitions.ok) setDefinitions(definitions.value);
      if (tools.ok) setToolChoices(tools.value.filter((row) => row.projects.includes(projectId)));
      if (connections.ok)
        setConnectionChoices(connections.value.filter((row) => row.on).map((row) => row.name));
    });
    return () => {
      active = false;
    };
  }, [client, projectId]);

  const loaded = state !== undefined && !state.loading;
  useEffect(() => {
    if (loaded && savedYaml === undefined && state) {
      setSavedYaml(state.yaml);
    }
  }, [loaded, savedYaml, state]);

  const dirty = loaded && savedYaml !== undefined && state.yaml !== savedYaml;

  useBlocker({
    shouldBlockFn: () => {
      if (!dirty || allowNextNavigateRef.current) {
        allowNextNavigateRef.current = false;
        return false;
      }
      return !window.confirm("You have unsaved changes. Leave without saving?");
    },
    enableBeforeUnload: dirty,
  });

  // Global Ctrl+Z / Ctrl+Shift+Z outside text inputs.
  useEffect(() => {
    if (!screen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key === "z" && e.shiftKey) {
        e.preventDefault();
        setRemovedNotice(undefined);
        screen.redo();
      } else if (key === "z") {
        e.preventDefault();
        setRemovedNotice(undefined);
        screen.undo();
      } else if (key === "y") {
        e.preventDefault();
        setRemovedNotice(undefined);
        screen.redo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [screen]);

  const confirmLeave = (next: () => void) => {
    if (dirty && !window.confirm("You have unsaved changes. Leave without saving?")) return;
    allowNextNavigateRef.current = true;
    next();
  };

  if (!state || !screen || state.loading) {
    return (
      <PageShell
        wide
        onHome={() => confirmLeave(onHome)}
        offline={offline}
        breadcrumbs={
          <>
            <span>/</span>
            <button
              type="button"
              onClick={() => confirmLeave(onBackToProject)}
              className="cursor-pointer hover:underline"
            >
              <ProjectName client={client} id={projectId} />
            </button>
          </>
        }
        right={
          <button type="button" className="btn text-sm" onClick={() => confirmLeave(onBack)}>
            Back
          </button>
        }
      >
        <div className="space-y-4" role="status" aria-busy="true" aria-label="Loading editor">
          <div
            className="h-10 w-64 rounded-md animate-pulse"
            style={{ backgroundColor: "var(--surface-alt)" }}
          />
          <div
            className="h-[420px] w-full rounded-xl animate-pulse"
            style={{ backgroundColor: "var(--surface-alt)" }}
          />
        </div>
      </PageShell>
    );
  }

  const nameField = !state.picked ? state.fields.find((f) => f.name === "name")?.value : undefined;
  const pipelineName =
    typeof nameField === "string" && nameField.trim()
      ? nameField
      : readPipelineNameFromYaml(state.yaml) || "New pipeline";
  const pickedRow = state.picked
    ? state.drawing.rows.find(
        (r) => r.group === state.picked || r.steps.some((s) => s.name === state.picked),
      )
    : undefined;
  const pickedStep = state.picked
    ? pickedRow?.steps.find((s) => s.name === state.picked)
    : undefined;
  const isGroupPicked = Boolean(state.picked && pickedRow?.group === state.picked);
  const savedVersion = state.savedAgentVersion;
  const earlierSteps = findEarlierSteps(state.drawing, state.picked);
  const panelTitle = isGroupPicked
    ? "At the same time"
    : pickedStep
      ? pickedStep.title
      : "Pipeline";
  const panelSubtitle = isGroupPicked ? "Group" : pickedStep ? pickedStep.type : undefined;
  const stepProblems = state.picked
    ? state.problems.filter((p) => p.at?.step === state.picked)
    : [];

  const saveReason = state.saving
    ? "Saving…"
    : state.changedMeanwhile
      ? "Changed elsewhere"
      : state.yamlBroken
        ? "Fix YAML first"
        : state.commentsAtRisk.length > 0
          ? "Confirm comments first"
          : state.problems.length > 0
            ? state.problems.length > 1
              ? `${state.problems.length} problems`
              : "1 problem"
            : !dirty
              ? "No changes"
              : undefined;

  const proposalClosed = proposal !== undefined && proposal.state !== "open";
  const handleSave = async () => {
    if (proposalClosed) return;
    setSaveError(undefined);
    const sentYaml = screen.now().yaml;
    const result = await screen.save();
    if (result.ok) {
      setSavedYaml(sentYaml);
      if (screen.now().yaml === sentYaml) {
        allowNextNavigateRef.current = true;
        onSaved(result.value);
      } else {
        setLiveMessage("Saved earlier changes. Newer edits are still unsaved.");
      }
    } else if (!screen.now().changedMeanwhile) {
      setSaveError(result.problems[0]?.text ?? "Could not save.");
    }
  };

  const handleTakeNewer = async () => {
    setSaveError(undefined);
    setRemovedNotice(undefined);
    const result = await screen.takeNewerVersion();
    if (result.ok) {
      setSavedYaml(screen.now().yaml);
      setLiveMessage("Loaded the newer version.");
    }
  };

  const handleSaveAnyway = async () => {
    setSaveError(undefined);
    if (proposal) {
      const reviewed = await screen.reviewNewerVersion();
      if (!reviewed.ok)
        setSaveError(reviewed.problems[0]?.text ?? "Could not load the newer version.");
      return;
    }
    const sentYaml = screen.now().yaml;
    const result = await screen.saveAnyway();
    if (result.ok) {
      setSavedYaml(sentYaml);
      if (screen.now().yaml === sentYaml) {
        allowNextNavigateRef.current = true;
        onSaved(result.value);
      } else {
        setLiveMessage("Saved earlier changes. Newer edits are still unsaved.");
      }
    } else {
      setSaveError(result.problems[0]?.text ?? "Could not save.");
    }
  };

  return (
    <PageShell
      wide
      onHome={() => confirmLeave(onHome)}
      offline={offline}
      breadcrumbs={
        <>
          <span>/</span>
          <button
            type="button"
            onClick={() => confirmLeave(onBackToProject)}
            className="cursor-pointer hover:underline"
          >
            <ProjectName client={client} id={projectId} />
          </button>
          <span>/</span>
          <span className="font-semibold truncate" style={{ color: "var(--ink)" }}>
            {showHiddenChars(pipelineName)}
          </span>
        </>
      }
      right={
        <button type="button" className="btn text-sm" onClick={() => confirmLeave(onBack)}>
          Back
        </button>
      }
    >
      <div className="space-y-4">
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {liveMessage}
        </div>

        {state.draft ? (
          <div role="status" className="ed-banner ed-banner-asks">
            <span>You have unsaved changes from before.</span>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn ed-btn-sm btn-primary"
                onClick={() => {
                  setRemovedNotice(undefined);
                  screen.restoreDraft();
                  setLiveMessage("Draft restored.");
                }}
              >
                Restore
              </button>
              <button
                type="button"
                className="btn ed-btn-sm"
                onClick={() => {
                  screen.discardDraft();
                  setLiveMessage("Draft discarded.");
                }}
              >
                Discard
              </button>
            </div>
          </div>
        ) : null}

        {state.commentsAtRisk.length > 0 ? (
          <div role="alert" className="ed-banner ed-banner-asks">
            <div className="min-w-0">
              <p className="font-semibold">
                This change would remove{" "}
                {state.commentsAtRisk.length === 1
                  ? "a comment"
                  : `${state.commentsAtRisk.length} comments`}{" "}
                from the YAML.
              </p>
              <p className="text-xs font-mono mt-1 truncate">{state.commentsAtRisk.join(" · ")}</p>
            </div>
            <div className="flex gap-2 shrink-0">
              <button
                type="button"
                className="btn ed-btn-sm btn-danger"
                onClick={() => screen.confirmCommentLoss(true)}
              >
                Remove comments
              </button>
              <button
                type="button"
                className="btn ed-btn-sm"
                onClick={() => screen.confirmCommentLoss(false)}
              >
                Keep them
              </button>
            </div>
          </div>
        ) : null}

        {state.changedMeanwhile ? (
          <div role="alert" className="ed-banner ed-banner-asks">
            <span className="font-semibold">
              Someone else saved a newer version of this pipeline.
            </span>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn ed-btn-sm"
                onClick={() => void handleTakeNewer()}
              >
                Take the newer version
              </button>
              <button
                type="button"
                className="btn ed-btn-sm btn-primary"
                onClick={() => void handleSaveAnyway()}
              >
                {proposal ? "Review the newer version" : "Save mine anyway"}
              </button>
            </div>
          </div>
        ) : null}

        {saveError && !state.problems.some((p) => p.text === saveError) ? (
          <div role="alert" className="ed-banner ed-banner-bad">
            <span>{showHiddenChars(saveError)}</span>
          </div>
        ) : null}

        {proposalClosed ? (
          <p className="text-sm" role="status">
            This proposal is {proposal.state}. Your draft is still available here.
          </p>
        ) : null}
        {state.reviewBase ? (
          <section className="space-y-2" aria-label="Proposal review">
            <h2 className="text-sm font-semibold">
              Pipeline version {state.reviewBase.version} and your proposed YAML
            </h2>
            <ProposalDifference before={state.reviewBase.yaml} after={state.yaml} />
          </section>
        ) : null}
        {!state.changedMeanwhile && state.problems.length > 0 && view === "drawing" ? (
          <ProblemsList problems={state.problems} title="Problems" />
        ) : null}

        <div className="ed">
          <div className="ed-bar">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-ed-palette="script"
                className="ed-pal ed-script"
                title="Drag into the pipeline, or press to add at the end"
                disabled={Boolean(state.yamlBroken)}
                onClick={() => {
                  if (justDraggedRef.current) return;
                  setRemovedNotice(undefined);
                  const step = makeScriptStep(state.drawing);
                  screen.edit({ do: "add", step, at: "last" });
                  if (
                    screen.now().drawing.rows.some((r) => r.steps.some((s) => s.name === step.id))
                  ) {
                    screen.pick(step.id);
                    setLiveMessage(`Added ${step.id} last.`);
                  } else {
                    setLiveMessage(screen.now().problems[0]?.text ?? "Could not add step.");
                  }
                }}
              >
                + Script
              </button>
              <select
                className="ed-pal ed-agent max-w-full"
                aria-label="Add agent step"
                value=""
                disabled={
                  Boolean(state.yamlBroken) ||
                  agentChoices.length + state.savedAgentChoices.length === 0
                }
                title={
                  agentChoices.length + state.savedAgentChoices.length === 0
                    ? "Sign in to an agent first"
                    : undefined
                }
                onChange={(event) => {
                  const [kind, picked = ""] = event.target.value.split("/");
                  const step = {
                    id: uniqueStepId(state.drawing, "agent"),
                    type: "agent" as const,
                    ...(kind === "use"
                      ? { use: picked }
                      : { agent: picked, prompt: "Say what this agent should do." }),
                  };
                  setRemovedNotice(undefined);
                  screen.edit({ do: "add", step, at: "last" });
                  if (
                    screen
                      .now()
                      .drawing.rows.some((row) => row.steps.some((item) => item.name === step.id))
                  ) {
                    screen.pick(step.id);
                    setLiveMessage(`Added ${step.id} last.`);
                  } else setLiveMessage(screen.now().problems[0]?.text ?? "Could not add step.");
                }}
              >
                <option value="">+ Agent</option>
                {agentChoices.map(({ id, name }) => (
                  <option key={id} value={`cli/${id}`}>
                    {showHiddenChars(name)}
                  </option>
                ))}
                {state.savedAgentChoices.length > 0 ? (
                  <optgroup label="Saved agents">
                    {state.savedAgentChoices.map(({ id, name }) => (
                      <option key={id} value={`use/${id}`}>
                        {name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
              <button
                type="button"
                data-ed-palette="approval"
                className="ed-pal ed-approval"
                title="Drag into the pipeline, or press to add at the end"
                disabled={Boolean(state.yamlBroken)}
                onClick={() => {
                  if (justDraggedRef.current) return;
                  setRemovedNotice(undefined);
                  const step = makeApprovalStep(state.drawing);
                  screen.edit({ do: "add", step, at: "last" });
                  if (
                    screen
                      .now()
                      .drawing.rows.some((row) => row.steps.some((item) => item.name === step.id))
                  ) {
                    screen.pick(step.id);
                    setLiveMessage(`Added ${step.id} last.`);
                  } else setLiveMessage(screen.now().problems[0]?.text ?? "Could not add step.");
                }}
              >
                + Approval
              </button>
            </div>

            <div className="flex-1" />

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="btn ed-btn-sm"
                aria-label="Undo"
                title="Undo (Ctrl+Z)"
                disabled={!state.canUndo}
                onClick={() => {
                  setRemovedNotice(undefined);
                  screen.undo();
                  setLiveMessage("Undone.");
                }}
              >
                Undo
              </button>
              <button
                type="button"
                className="btn ed-btn-sm"
                aria-label="Redo"
                title="Redo (Ctrl+Shift+Z)"
                disabled={!state.canRedo}
                onClick={() => {
                  setRemovedNotice(undefined);
                  screen.redo();
                  setLiveMessage("Redone.");
                }}
              >
                Redo
              </button>
              <fieldset className="ed-seg p-0" aria-label="Editor view">
                <button
                  type="button"
                  aria-pressed={view === "drawing"}
                  onClick={() => setView("drawing")}
                >
                  Drawing
                </button>
                <button
                  type="button"
                  data-testid="editor-yaml-tab"
                  aria-pressed={view === "yaml"}
                  onClick={() => setView("yaml")}
                >
                  YAML
                </button>
              </fieldset>
              <button
                type="button"
                className="btn btn-primary ed-btn-sm"
                disabled={!state.canSave || proposalClosed}
                title={saveReason}
                onClick={() => void handleSave()}
              >
                {state.saving ? "Saving…" : "Save"}
              </button>
              {!state.canSave && saveReason ? (
                <span className="text-xs" style={{ color: "var(--muted)" }}>
                  {saveReason}
                </span>
              ) : null}
            </div>
          </div>

          <div className="ed-split">
            <EditorCanvas
              pipelineName={pipelineName}
              drawing={state.drawing}
              {...(state.picked && { picked: state.picked })}
              disabled={Boolean(state.yamlBroken)}
              drag={drag}
              setDrag={setDrag}
              justDraggedRef={justDraggedRef}
              screen={screen}
              onPick={(step) => {
                screen.pick(step);
                if (view === "yaml" && window.innerWidth > 700) setView("drawing");
              }}
              onAnnounce={setLiveMessage}
              onClearNotice={() => setRemovedNotice(undefined)}
              onRemoved={(name) => setRemovedNotice(name)}
              {...(removedNotice !== undefined && { removedNotice })}
              onUndoRemove={() => {
                setRemovedNotice(undefined);
                screen.undo();
                setLiveMessage("Restored removed step.");
              }}
            />

            <aside className="ed-pn" aria-label={view === "yaml" ? "YAML editor" : "Details"}>
              {view === "yaml" ? (
                <div className="space-y-2">
                  <label htmlFor="editor-yaml" className="block text-sm font-semibold">
                    Pipeline YAML
                  </label>
                  <textarea
                    id="editor-yaml"
                    className="textarea textarea-code"
                    rows={Math.min(34, Math.max(18, state.yaml.split("\n").length + 2))}
                    spellCheck={false}
                    aria-invalid={Boolean(state.yamlBroken)}
                    value={state.yaml}
                    onChange={(e) => {
                      setRemovedNotice(undefined);
                      screen.typeYaml(e.target.value);
                    }}
                  />
                  <HiddenYamlChars yaml={state.yaml} />
                  {state.yamlBroken ? (
                    <div role="alert" className="ed-banner ed-banner-bad text-xs">
                      <span>
                        {state.yamlBroken.at?.line !== undefined
                          ? `Line ${state.yamlBroken.at.line}: `
                          : ""}
                        {showHiddenChars(state.yamlBroken.text)}
                      </span>
                    </div>
                  ) : (
                    <p className="text-xs font-medium" style={{ color: "var(--good)" }}>
                      Valid YAML
                    </p>
                  )}
                </div>
              ) : (
                <EditorFields
                  client={client}
                  picked={state.picked}
                  title={panelTitle}
                  {...(panelSubtitle !== undefined && { subtitle: panelSubtitle })}
                  fields={state.fields}
                  earlierSteps={earlierSteps}
                  screen={screen}
                  stepProblems={stepProblems}
                  onMutate={() => setRemovedNotice(undefined)}
                  secretChoices={secretChoices}
                  toolChoices={toolChoices}
                  toolDefinitions={definitions}
                  connectionChoices={connectionChoices}
                  {...(onOpenAgents && { onOpenAgents })}
                >
                  {savedVersion ? (
                    <details className="ed-details p-2" open>
                      <summary className="cursor-pointer font-semibold">
                        Saved definition · Version {savedVersion.version}
                      </summary>
                      {state.savedAgentNotice ? (
                        <p className="ed-help">{state.savedAgentNotice}</p>
                      ) : null}
                      <AgentDefinition version={savedVersion} />
                    </details>
                  ) : null}
                </EditorFields>
              )}
            </aside>
          </div>
        </div>
      </div>
    </PageShell>
  );
}
