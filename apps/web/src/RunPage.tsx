import type * as api from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import {
  artifactPreviewKind,
  artifactUrl,
  type Device,
  describeSkip,
  explainButton,
  formatBytes,
  formatDuration,
  localTimes,
  logLineTone,
  MAX_TEXT_PREVIEW_BYTES,
  openLog,
  openRunView,
  showHiddenChars,
  words,
  workspaceUrl,
} from "@runvo/screens";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityPanel } from "./ActivityPanel";
import { AskCard } from "./AskCard";
import {
  AskPill,
  breakableName,
  CheckingBanner,
  ConfirmBox,
  DrawingView,
  localTime,
  PageShell,
  ProblemsList,
  ProjectName,
  ProjectPauseBanner,
  StateBadge,
  useStartChecking,
} from "./components";
import { FailureExplanation } from "./FailureExplanation";
import { FailureRepair } from "./FailureRepair";
import { FreeUpSpace } from "./FreeUpSpace";
import { GivenPanel } from "./GivenPanel";
import { RunRelations } from "./RunRelations";
import { StartedWith } from "./StartedWith";
import { StepInDoubt } from "./StepInDoubt";
import { StepTabs } from "./StepTabs";
import { useScreen, useWatch, useWatched } from "./useScreen";
import { confirmWaitingStart, WaitingStarts } from "./WaitingStarts";

const ROW_HEIGHT = 20;
const OVERSCAN = 20;
const FINAL_STATES = new Set(["succeeded", "failed", "stopped", "replaced", "lost", "skipped"]);

function ApprovalPanel({
  client,
  step,
  onDecided,
}: {
  client: Client;
  step: api.StepView;
  onDecided?: (text: string) => void;
}) {
  const approval = step.approval;
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [whole, setWhole] = useState<
    { message: string; shown: { name: string; value: string }[] } | undefined
  >();
  if (!approval) return null;
  const { message, shown } = whole ?? approval;
  const showAll = async () => {
    const result = await client.call("inbox.get", { id: approval.id });
    if (result.ok) setWhole(result.value);
    setError(result.ok ? undefined : (result.problems[0]?.text ?? "Could not load the texts."));
  };

  const decide = async (approve: boolean) => {
    if (!approval.basis || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.call("inbox.approve", {
        id: approval.id,
        basis: approval.basis,
        approve,
        ...(comment.trim() && { comment: comment.trim() }),
      });
      if (result.ok) onDecided?.(`${step.name}: ${approve ? "approved" : "rejected"}.`);
      else setError(result.problems[0]?.text ?? "Could not save the decision.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card p-4 space-y-3" aria-label={`Approval for ${step.name}`}>
      <h3 className="text-base font-semibold">Approval</h3>
      <p className="text-sm whitespace-pre-wrap break-words">{showHiddenChars(message)}</p>
      {shown.map((item) => (
        <div
          key={item.name}
          className="rounded border p-2 text-sm"
          style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}
        >
          <span className="font-medium">{showHiddenChars(item.name)}</span>
          <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-xs">
            {showHiddenChars(item.value)}
          </pre>
        </div>
      ))}
      {approval.shortened && !whole ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>Long texts are cut here.</span>
          <button type="button" className="btn min-h-11" onClick={() => void showAll()}>
            Show everything
          </button>
        </div>
      ) : null}
      <dl className="text-sm space-y-1">
        {(approval.facts ?? []).map((fact) => (
          <div key={fact.name} className="flex gap-2">
            <dt className="font-semibold shrink-0">{fact.name}</dt>
            <dd className="break-all">{showHiddenChars(fact.value)}</dd>
          </div>
        ))}
      </dl>
      {approval.until !== undefined ? (
        <p className="text-xs" style={{ color: "var(--muted)" }}>
          Expires {new Date(approval.until).toLocaleString()}
        </p>
      ) : null}
      {approval.answer ? (
        <p className="text-sm">
          {approval.answer === "approved" ? "Approved" : "Rejected"} by{" "}
          {showHiddenChars(approval.by ?? "a person")}
          {approval.at !== undefined ? ` · ${new Date(approval.at).toLocaleString()}` : ""}
          {approval.comment ? ` · ${showHiddenChars(approval.comment)}` : ""}
        </p>
      ) : step.state === "waiting_input" ? (
        <>
          <label htmlFor={`approval-comment-${approval.id}`} className="block text-sm font-medium">
            Comment (optional)
          </label>
          <textarea
            id={`approval-comment-${approval.id}`}
            className="textarea w-full"
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-primary min-h-11"
              disabled={busy || !approval.basis}
              onClick={() => void decide(true)}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn-danger min-h-11"
              disabled={busy || !approval.basis}
              onClick={() => void decide(false)}
            >
              Reject
            </button>
          </div>
        </>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm" style={{ color: "var(--bad)" }}>
          {showHiddenChars(error)}
        </p>
      ) : null}
    </section>
  );
}

function LogPanel({
  client,
  device,
  executionId,
  step,
  ended,
}: {
  client: Client;
  device: Device;
  executionId: c.ExecutionId;
  step: api.StepView;
  ended: boolean;
}) {
  const { screen, state } = useScreen(
    () => openLog(client, device, executionId),
    [client, device, executionId],
  );
  const [query, setQuery] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(420);
  const containerRef = useRef<HTMLDivElement>(null);
  const lines = state?.lines ?? [];
  const linesCount = lines.length;
  const firstPosition = lines[0]?.position;
  const hasEarlier = firstPosition !== undefined && firstPosition > 0;
  const found = state?.found ?? [];
  const matchIndex = state?.matchIndex ?? -1;
  const activeLineIndex = matchIndex >= 0 ? found[matchIndex] : undefined;

  useEffect(() => {
    screen?.setEnded(ended);
  }, [screen, ended]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // The box grows when the log arrives, and with the window.
    const size = new ResizeObserver(() => setViewHeight(el.clientHeight));
    size.observe(el);
    return () => size.disconnect();
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (state?.follow && el && linesCount > 0) {
      el.scrollTop = el.scrollHeight;
      setScrollTop(el.scrollTop);
    }
  }, [linesCount, state?.follow]);

  useEffect(() => {
    const el = containerRef.current;
    if (activeLineIndex === undefined || !el) return;
    const targetTop = Math.max(0, activeLineIndex * ROW_HEIGHT - Math.floor(el.clientHeight / 2));
    el.scrollTop = targetTop;
    setScrollTop(targetTop);
  }, [activeLineIndex]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    if (!state?.follow || !screen) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 32) {
      screen.follow(false);
    }
  };

  const totalHeight = linesCount * ROW_HEIGHT;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const endIndex = Math.min(
    linesCount,
    Math.ceil((scrollTop + viewHeight) / ROW_HEIGHT) + OVERSCAN,
  );
  const visibleLines = lines.slice(startIndex, endIndex);
  const foundSet = new Set(found);

  return (
    <div className="card overflow-hidden flex flex-col">
      <div className="p-3 border-b flex flex-col gap-2" style={{ borderColor: "var(--line)" }}>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <input
            type="search"
            aria-label="Search log"
            className="input text-sm flex-1 py-1"
            placeholder="Search log..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              screen?.search(e.target.value);
            }}
          />
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {!(ended || state?.over) ? (
              <button
                type="button"
                className="btn text-xs py-1 px-2.5"
                onClick={() => screen?.follow(!(state?.follow ?? true))}
              >
                {state?.follow ? "Following" : "Follow"}
              </button>
            ) : null}
            {hasEarlier ? (
              <button
                type="button"
                className="btn text-xs py-1 px-2.5"
                onClick={() => screen?.earlier()}
              >
                Load earlier ({firstPosition} before)
              </button>
            ) : null}
          </div>
        </div>
        {query.trim() ? (
          <div className="flex items-center gap-2 text-xs" style={{ color: "var(--muted)" }}>
            <span>{found.length > 0 ? `${matchIndex + 1} of ${found.length}` : "0 matches"}</span>
            {found.length > 0 ? (
              <>
                <button
                  type="button"
                  className="btn text-xs py-0.5 px-2"
                  aria-label="Previous match"
                  onClick={() => screen?.prevMatch()}
                >
                  Prev
                </button>
                <button
                  type="button"
                  className="btn text-xs py-0.5 px-2"
                  aria-label="Next match"
                  onClick={() => screen?.nextMatch()}
                >
                  Next
                </button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {state?.missing ? (
        <div
          role="alert"
          className="px-3 py-2 text-sm border-b font-medium"
          style={{
            backgroundColor: "var(--asks-soft)",
            borderColor: "var(--asks)",
            color: "var(--asks-ink)",
          }}
        >
          {state.missing}
        </div>
      ) : null}

      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="px-3 py-2 font-mono text-xs overflow-x-auto max-h-[420px] lg:max-h-[max(420px,calc(100vh-20rem))] overflow-y-auto"
        style={{ backgroundColor: "var(--surface-alt)" }}
        role="log"
        aria-live={state?.follow ? "polite" : "off"}
      >
        {firstPosition === 0 && linesCount > 0 ? (
          <div
            className="pb-1 mb-1 border-b text-[11px]"
            style={{ borderColor: "var(--line)", color: "var(--muted)" }}
          >
            Start of log
          </div>
        ) : null}
        {state && linesCount === 0 ? (
          <div style={{ color: "var(--muted)" }}>
            {state.over || ended
              ? "This step ended without output."
              : state.loadedTail
                ? "Waiting for output..."
                : "Loading log..."}
          </div>
        ) : (
          <div style={{ height: totalHeight, position: "relative" }}>
            <div style={{ position: "absolute", top: startIndex * ROW_HEIGHT, left: 0, right: 0 }}>
              {visibleLines.map((line, offset) => {
                const index = startIndex + offset;
                const isActive = index === activeLineIndex;
                const tone = logLineTone(line.stream, step, foundSet.has(index));
                return (
                  <div
                    key={line.position}
                    className={`whitespace-pre px-1.5 rounded ${tone === "match" ? "log-line-match" : ""}`}
                    style={{
                      height: ROW_HEIGHT,
                      lineHeight: `${ROW_HEIGHT}px`,
                      ...(isActive ? { outline: "2px solid var(--brand)" } : {}),
                      ...(tone === "error" ? { color: "var(--bad)" } : {}),
                    }}
                  >
                    <span
                      className="inline-block w-[5ch] text-right tabular-nums select-none shrink-0"
                      style={{ color: "var(--muted)" }}
                    >
                      {line.position + 1}
                    </span>
                    <span className="inline-block w-3 text-center select-none">
                      {line.stream === "err" ? (
                        <span
                          role="img"
                          aria-label="Error stream"
                          className="inline-block size-1 rounded-full align-middle"
                          style={{ backgroundColor: "var(--muted)" }}
                        />
                      ) : null}
                    </span>
                    <span>{showHiddenChars(line.text)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const isStopButton = (button: c.Button) =>
  button.name === "stop_run" || button.name === "stop_step";

const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_IMAGE_PREVIEW_BYTES = 20_000_000;

async function imagePreview(response: Response): Promise<Blob | undefined> {
  if (!response.body) return;
  if (Number(response.headers.get("content-length")) > MAX_IMAGE_PREVIEW_BYTES) {
    await response.body.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE_PREVIEW_BYTES) {
        await reader.cancel();
        return;
      }
      chunks.push(value.slice());
    }
  } finally {
    reader.releaseLock();
  }
  const image = new Blob(chunks);
  const header = new Uint8Array(await image.slice(0, 12).arrayBuffer());
  const startsWith = (bytes: number[], offset = 0) =>
    bytes.every((byte, index) => header[offset + index] === byte);
  if (startsWith([137, 80, 78, 71, 13, 10, 26, 10])) return image.slice(0, image.size, "image/png");
  if (startsWith([255, 216, 255])) return image.slice(0, image.size, "image/jpeg");
  if (startsWith([82, 73, 70, 70]) && startsWith([87, 69, 66, 80], 8))
    return image.slice(0, image.size, "image/webp");
}

function ActionButton({
  button,
  compiled,
  disabled,
  label,
  onPress,
}: {
  button: c.Button;
  compiled: api.RunView["compiled"];
  disabled?: boolean;
  label?: string;
  onPress: (button: c.Button, el: HTMLButtonElement) => void;
}) {
  const info = explainButton(button, compiled);
  const isDanger = isStopButton(button);
  return (
    <button
      type="button"
      className={`btn max-w-full text-left break-words ${isDanger ? "btn-danger" : ""}`}
      title={info.explains}
      disabled={disabled}
      onClick={(e) => onPress(button, e.currentTarget)}
    >
      <span className="min-w-0 break-words">{breakableName(label ?? info.label)}</span>
    </button>
  );
}

type RunFile = api.Outputs["run.files"][number];
const artifactAnchor = (file: RunFile) => `artifact-${file.step}-${encodeURIComponent(file.name)}`;

function ArtifactsPanel({ filesView }: { filesView: ReturnType<typeof useWatch<RunFile[]>> }) {
  const [previewFile, setPreviewFile] = useState<RunFile | undefined>(undefined);
  const [previewKind, setPreviewKind] = useState<"text" | "image" | undefined>(undefined);
  const [previewText, setPreviewText] = useState<string | undefined>(undefined);
  const [previewImage, setPreviewImage] = useState<Blob>();
  const [previewUrl, setPreviewUrl] = useState<string>();
  const [previewError, setPreviewError] = useState<string | undefined>(undefined);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const previewRequestRef = useRef(0);
  const scrolledToArtifact = useRef(false);

  const files = filesView.is === "ready" ? filesView.value : undefined;
  const loadProblems = filesView.is === "failed" ? filesView.problems : [];

  useEffect(() => {
    if (!files || scrolledToArtifact.current || !location.hash.startsWith("#artifact-")) return;
    const target = document.getElementById(location.hash.slice(1));
    if (!target) return;
    target.scrollIntoView({ block: "center" });
    scrolledToArtifact.current = true;
  }, [files]);

  useEffect(() => {
    if (!previewImage) {
      setPreviewUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(previewImage);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [previewImage]);

  const closePreview = () => {
    previewRequestRef.current += 1;
    setPreviewFile(undefined);
    setPreviewKind(undefined);
    setPreviewText(undefined);
    setPreviewImage(undefined);
    setPreviewError(undefined);
    setLoadingPreview(false);
  };

  const openPreview = async (file: RunFile) => {
    const safeKind = artifactPreviewKind(file);
    if (safeKind === "none") return;
    const seq = ++previewRequestRef.current;
    setPreviewFile(file);
    setPreviewKind(safeKind);
    setPreviewText(undefined);
    setPreviewImage(undefined);
    setPreviewError(undefined);
    setLoadingPreview(true);
    try {
      const response = await fetch(artifactUrl(file.id), { credentials: "same-origin" });
      if (seq !== previewRequestRef.current) return;
      if (!response.ok) {
        setPreviewError(`Could not load preview (HTTP ${response.status}).`);
        return;
      }
      const contentType =
        (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (
        contentType.includes("text/html") ||
        contentType.includes("image/svg") ||
        contentType.includes("xhtml")
      ) {
        setPreviewError("Preview blocked for safety. Download this file instead.");
        return;
      }
      if (safeKind === "image") {
        if (
          (contentType &&
            contentType !== "application/octet-stream" &&
            !ALLOWED_IMAGE_TYPES.has(contentType)) ||
          (file.size ?? 0) > MAX_IMAGE_PREVIEW_BYTES
        ) {
          void response.body?.cancel();
          setPreviewError("Preview needs a PNG, JPEG or WebP image up to 20 MB.");
          return;
        }
        const image = await imagePreview(response);
        if (seq !== previewRequestRef.current) return;
        if (image) setPreviewImage(image);
        else setPreviewError("Preview needs a PNG, JPEG or WebP image up to 20 MB.");
      } else {
        const text = await response.text();
        if (seq !== previewRequestRef.current) return;
        setPreviewText(text);
      }
    } catch {
      if (seq !== previewRequestRef.current) return;
      setPreviewError("Could not load preview.");
    } finally {
      if (seq === previewRequestRef.current) setLoadingPreview(false);
    }
  };

  return (
    <section className="card p-4 space-y-3" aria-label="Artifacts">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold uppercase tracking-wide" style={{ color: "var(--muted)" }}>
          Artifacts
        </h2>
        {files ? (
          <span className="text-xs" style={{ color: "var(--muted)" }}>
            {files.length} {files.length === 1 ? "file" : "files"}
          </span>
        ) : null}
      </div>

      {loadProblems.length > 0 ? (
        <ProblemsList problems={loadProblems} title="Could not load artifacts" />
      ) : null}

      {files === undefined && loadProblems.length === 0 ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Loading artifacts...
        </p>
      ) : files && files.length === 0 ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          No artifacts yet.
        </p>
      ) : files ? (
        <div className="divide-y" style={{ borderColor: "var(--line)" }}>
          {files.map((file) => {
            const safeKind = artifactPreviewKind(file);
            const tooLarge = file.preview === "text" && file.size > MAX_TEXT_PREVIEW_BYTES;
            return (
              <div
                key={file.id}
                id={artifactAnchor(file)}
                className="py-2.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
                style={{ borderColor: "var(--line)" }}
              >
                <div className="min-w-0">
                  <div className="text-sm font-semibold break-words">
                    {showHiddenChars(file.name)}
                  </div>
                  <div className="text-xs" style={{ color: "var(--muted)" }}>
                    {showHiddenChars(file.step)} · {formatBytes(file.size)}
                    {tooLarge
                      ? " · Too large to preview (over 1 MB)"
                      : file.preview !== "none" && safeKind === "none"
                        ? " · Preview blocked for safety"
                        : ""}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 shrink-0">
                  {safeKind !== "none" ? (
                    <button
                      type="button"
                      data-testid="preview-artifact"
                      className="btn text-xs py-1 px-2.5"
                      onClick={() => void openPreview(file)}
                    >
                      Preview
                    </button>
                  ) : null}
                  <a
                    href={artifactUrl(file.id)}
                    download={file.name}
                    className="btn text-xs py-1 px-2.5 no-underline"
                  >
                    Download
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {previewFile ? (
        <section
          className="rounded-lg border p-3 space-y-2"
          style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}
          aria-label={`Preview of ${previewFile.name}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold break-words min-w-0">
              {showHiddenChars(previewFile.name)}
            </span>
            <button
              type="button"
              className="btn text-xs py-0.5 px-2 shrink-0"
              onClick={closePreview}
            >
              Close
            </button>
          </div>
          {loadingPreview ? (
            <p className="text-xs" style={{ color: "var(--muted)" }}>
              Loading preview...
            </p>
          ) : previewError ? (
            <p className="text-xs font-medium" style={{ color: "var(--bad)" }}>
              {showHiddenChars(previewError)}
            </p>
          ) : previewKind === "image" ? (
            previewUrl && (
              <div className="max-h-96 overflow-auto">
                <img
                  key={previewUrl}
                  src={previewUrl}
                  alt={previewFile.name}
                  className="max-w-full rounded border"
                  style={{ borderColor: "var(--line)" }}
                  onError={() => {
                    setPreviewImage(undefined);
                    setPreviewError("Could not open this image.");
                  }}
                />
              </div>
            )
          ) : (
            <pre
              className="text-xs font-mono p-2 rounded border overflow-x-auto max-h-80 whitespace-pre-wrap break-words"
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}
            >
              {showHiddenChars(previewText ?? "")}
            </pre>
          )}
        </section>
      ) : null}
    </section>
  );
}

function DiskUseCard({ run, files }: { run: api.RunView; files: RunFile[] }) {
  const fileTotal = files.reduce((sum, f) => sum + f.size, 0);
  const shownBytes = run.diskBytes ?? fileTotal;
  const isEstimate = run.diskBytes === undefined;

  return (
    <section className="card p-4 space-y-1" aria-label="Disk use">
      <h2 className="text-sm font-bold uppercase tracking-wide" style={{ color: "var(--muted)" }}>
        Disk use
      </h2>
      <p className="text-sm">
        {run.filesDeleted ? (
          <span style={{ color: "var(--muted)" }}>Files deleted.</span>
        ) : (
          <>
            <span className="font-semibold">{formatBytes(shownBytes)}</span>
            {isEstimate ? (
              <span className="text-xs ml-1.5" style={{ color: "var(--muted)" }}>
                (artifacts only)
              </span>
            ) : null}
          </>
        )}
      </p>
    </section>
  );
}

export function RunPage({
  client,
  device,
  runId,
  step,
  onHome,
  onOpenProject,
  onOpenPipeline,
  onOpenIdea,
  onOpenRun,
  onReview,
  onOpenAgents,
  onOpenTools,
}: {
  client: Client;
  device: Device;
  runId: c.RunId;
  /** The step to show first. */
  step?: c.StepName | undefined;
  onHome: () => void;
  onOpenProject?: (id: c.ProjectId) => void;
  onOpenIdea?: (idea: { id: c.KnowledgeId; project: c.ProjectId | null }) => void;
  onOpenPipeline?: (project: c.ProjectId, pipeline: c.PipelineId) => void;
  onOpenRun?: (id: c.RunId) => void;
  onReview?: (id: string) => void;
  onOpenAgents?: () => void;
  onOpenTools?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const restartPressedAt = useRef(0);
  const onOpenRunRef = useRef(onOpenRun);
  onOpenRunRef.current = onOpenRun;
  const stepPanelRef = useRef<HTMLElement>(null);
  const lastButtonRef = useRef<HTMLButtonElement | null>(null);
  const handleRestarted = useCallback((newRunId: c.RunId) => {
    onOpenRunRef.current?.(newRunId);
  }, []);
  const restartCheck = useStartChecking(client, handleRestarted);

  const { screen, state } = useScreen(
    () =>
      openRunView(client, device, runId, {
        onNewRun: (id) => restartCheck.started(id, restartPressedAt.current),
        onChecking: (id) => restartCheck.start(id, restartPressedAt.current),
        confirmWaiting: confirmWaitingStart,
        onReview,
        onBusy: setBusy,
        onStopping: setStopping,
      }),
    [client, device, runId],
  );
  const filesView = useWatch(() => client.watch("run.files", { id: runId }), [client, runId]);
  const files = filesView.is === "ready" ? filesView.value : [];
  const inboxView = useWatch(() => client.watch("inbox.list", {}), [client]);
  const runAsks =
    inboxView.is === "ready"
      ? inboxView.value.items.filter((ask) => ask.run === runId && ask.kind !== "approval")
      : [];
  const pipelineIdForProject = state?.run.is === "ready" ? state.run.value.pipeline : undefined;
  const [projectId, setProjectId] = useState<c.ProjectId | undefined>(undefined);
  useEffect(() => {
    if (!pipelineIdForProject) return;
    let active = true;
    void client.call("pipeline.get", { id: pipelineIdForProject }).then((result) => {
      if (active && result.ok) setProjectId(result.value.project);
    });
    return () => {
      active = false;
    };
  }, [client, pipelineIdForProject]);
  const liveState = useWatched(client.live.state);
  const problemRef = useRef<HTMLDivElement>(null);
  const [decided, setDecided] = useState<string | undefined>();
  const decidedRef = useRef<HTMLParagraphElement>(null);
  // The approval that had the focus is gone: tell what was decided, and keep the place on the page.
  useEffect(() => {
    if (decided) decidedRef.current?.focus();
  }, [decided]);
  const lastTargetRef = useRef<"run" | "step">("run");
  const [earlierAttempt, setEarlierAttempt] = useState<c.AttemptId>();
  const [modelMenu, setModelMenu] = useState<c.AttemptId>();

  const hasProblems = (state?.problems.length ?? 0) > 0;
  useEffect(() => {
    if (hasProblems) {
      problemRef.current?.scrollIntoView({ block: "nearest" });
      problemRef.current?.focus();
    }
  }, [hasProblems]);

  const isReady = state?.run.is === "ready";
  useEffect(() => {
    if (!isReady || !step) return;
    screen?.pick(step);
    requestAnimationFrame(() => stepPanelRef.current?.scrollIntoView({ block: "start" }));
  }, [isReady, step, screen]);

  const offline = liveState !== "connected" || (state?.run.is === "ready" && state.run.old);

  if (!state || state.run.is === "loading") {
    return (
      <PageShell wide onHome={onHome} offline={offline}>
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Loading run...
        </p>
      </PageShell>
    );
  }

  if (state.run.is === "failed") {
    return (
      <PageShell wide onHome={onHome} offline={offline}>
        <ProblemsList problems={state.run.problems} title="Could not load run" />
      </PageShell>
    );
  }

  const run = state.run.value;
  const pickedName = state.picked;
  const pickedStep = run.steps.find((s) => s.name === pickedName);
  const pickedAttempt = pickedStep?.attempt;
  const modelMenuOpen = pickedAttempt !== undefined && modelMenu === pickedAttempt;
  const quotaTime = pickedStep?.quotaExpiresAt ?? pickedStep?.quotaUntil;
  const quotaReset = quotaTime === undefined ? undefined : localTime(quotaTime, ["en-GB"]);
  const earlier = pickedStep?.quotaChanges?.find(({ attempt }) => attempt === earlierAttempt);
  const shownAttempt = earlier?.attempt ?? pickedAttempt;
  const executionId = earlier ? earlier.execution : pickedStep?.currentExecution;
  const shownStep: api.StepView | undefined =
    pickedStep && earlier
      ? { ...pickedStep, attempt: earlier.attempt, state: "replaced", model: earlier.from }
      : pickedStep;
  const stepEnded = pickedStep ? FINAL_STATES.has(pickedStep.state) : false;
  const pickedCompiled = pickedStep
    ? run.compiled.steps.find((s) => s.step.id === pickedStep.name)
    : undefined;
  const stepKind = pickedCompiled?.step.type;
  const hasAnswerInDoubt = (step: api.StepView | undefined) =>
    Boolean(step?.inDoubt?.some((d) => d.kind === "answer"));
  const anyRunAnswerInDoubt = run.steps.some((s) => s.state === "lost" && hasAnswerInDoubt(s));
  const runButtons = run.buttons.filter(
    (b) => !b.step && !(b.name === "resume_run" && anyRunAnswerInDoubt),
  );
  const repairButton = run.buttons.find(
    (b) => b.name === "fix_failure" && b.step === pickedStep?.name,
  );
  const stepButtons = pickedStep
    ? run.buttons.filter(
        (b) =>
          b.step === pickedStep.name &&
          b.name !== "fix_failure" &&
          !(b.name === "resume_step" && hasAnswerInDoubt(pickedStep)),
      )
    : [];
  const confirmForRun = state.confirm && !state.confirm.button.step ? state.confirm : undefined;
  const confirmForStep =
    state.confirm && state.confirm.button.step === pickedStep?.name ? state.confirm : undefined;

  const pressButton = (b: c.Button, el: HTMLButtonElement) => {
    lastTargetRef.current = b.step ? "step" : "run";
    lastButtonRef.current = el;
    if (b.name === "restart_run") restartPressedAt.current = Date.now();
    screen?.press(b, run.basis);
  };

  const cancelConfirm = () => {
    void screen?.confirm(false);
    lastButtonRef.current?.focus();
  };

  const stayHere = () => {
    if (pickedName !== undefined) screen?.pick(pickedName);
  };

  const pickStep = (name: c.StepName) => {
    setEarlierAttempt(undefined);
    setModelMenu(undefined);
    screen?.pick(name);
    const reduce =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame(() => {
      stepPanelRef.current?.scrollIntoView({
        behavior: reduce ? "auto" : "smooth",
        block: "start",
      });
    });
  };

  const problemBox = hasProblems ? (
    <div ref={problemRef} tabIndex={-1}>
      <ProblemsList problems={state.problems} title="Action refused" />
    </div>
  ) : null;

  return (
    <PageShell
      wide
      onHome={onHome}
      offline={offline}
      breadcrumbs={
        <>
          <span>/</span>
          {projectId && onOpenProject ? (
            <>
              <button
                type="button"
                onClick={() => onOpenProject(projectId)}
                className="cursor-pointer hover:underline"
              >
                <ProjectName client={client} id={projectId} />
              </button>
              <span>/</span>
            </>
          ) : null}
          <span className="font-semibold truncate" style={{ color: "var(--ink)" }}>
            {showHiddenChars(run.title ?? run.name)}
          </span>
        </>
      }
      right={
        <div className="flex items-center gap-2">
          {projectId && onOpenProject ? (
            <button type="button" className="btn text-sm" onClick={() => onOpenProject(projectId)}>
              Project
            </button>
          ) : null}
          <button type="button" className="btn text-sm" onClick={onHome}>
            Projects
          </button>
        </div>
      }
    >
      <div className="space-y-6">
        {projectId ? <ProjectPauseBanner client={client} projectId={projectId} /> : null}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-2xl font-bold tracking-tight break-words min-w-0">
                {breakableName(showHiddenChars(run.title ?? run.name))}
              </h1>
              <StateBadge state={run.ending === "couldnt_check" ? run.ending : run.state} />
            </div>
            {run.stop ? <p className="text-sm">{showHiddenChars(localTimes(run.stop))}</p> : null}
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              {run.title ? `${showHiddenChars(run.name)} · ` : ""}Started by{" "}
              {run.startedBy.startsWith("schedule ")
                ? `the ${showHiddenChars(run.startedBy)}`
                : showHiddenChars(run.startedBy)}{" "}
              · {words.time(run.begin, Date.now())}
              {run.end !== undefined ? ` · took ${formatDuration(run.begin, run.end)}` : ""} · v
              {run.version}
              {run.trust === "untrusted"
                ? " · From outside"
                : run.trust === "run_as_trusted"
                  ? " · Run as trusted"
                  : ""}
            </p>
          </div>
          {runButtons.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {runButtons.map((button) => (
                <ActionButton
                  key={button.name}
                  button={button}
                  compiled={run.compiled}
                  disabled={isStopButton(button) ? stopping : busy}
                  onPress={pressButton}
                />
              ))}
            </div>
          ) : null}
        </div>

        {run.outsideReason ? (
          <p className="text-sm break-words">{showHiddenChars(run.outsideReason)}</p>
        ) : null}

        {run.idea && onOpenIdea && (
          <button
            className="btn"
            type="button"
            onClick={() => {
              if (run.idea) onOpenIdea(run.idea);
            }}
          >
            Open idea
          </button>
        )}
        <RunRelations run={run} />
        <StartedWith run={run} device={device} />

        <WaitingStarts client={client} restartOf={runId} />
        <CheckingBanner
          run={restartCheck.run}
          checking={restartCheck.checking && restartCheck.offline}
          offline={restartCheck.offline}
          error={restartCheck.error}
          onRetry={() => restartCheck.clearError()}
        />

        {decided ? (
          <p ref={decidedRef} tabIndex={-1} role="status" className="text-sm font-semibold">
            {showHiddenChars(decided)}
          </p>
        ) : null}

        {run.steps
          .filter((step) => step.state === "waiting_input" && step.approval)
          .map((step) => (
            <ApprovalPanel
              key={step.approval?.id}
              client={client}
              step={step}
              onDecided={setDecided}
            />
          ))}

        {runAsks.length > 0 ? (
          <section className="space-y-3" aria-label="Waiting for your answer">
            {runAsks.map((ask) => (
              <AskCard
                key={ask.id}
                client={client}
                device={device}
                ask={ask}
                {...(onOpenAgents && { onOpenAgents })}
                {...(onOpenTools && { onOpenTools })}
                onResolved={(summary) => {
                  setDecided(summary);
                  void client.call("inbox.list", {});
                }}
              />
            ))}
          </section>
        ) : null}

        {run.state === "queued" || run.waitingFor ? (
          <div
            role="status"
            className="rounded-lg border px-4 py-3 text-sm flex flex-wrap items-center justify-between gap-2"
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
            <div>
              {run.waitingFor ? (
                <>
                  <span className="font-semibold">Waiting in line</span>
                  <span> for {showHiddenChars(run.waitingFor.name)}.</span>
                </>
              ) : (
                <span className="font-semibold">Waiting to start.</span>
              )}
            </div>
            {run.waitingFor && onOpenRun ? (
              <button
                type="button"
                className="btn text-xs py-1 px-2.5"
                onClick={() => {
                  if (run.waitingFor) onOpenRun(run.waitingFor.id);
                }}
              >
                Open {showHiddenChars(run.waitingFor.name)}
              </button>
            ) : null}
          </div>
        ) : null}

        {confirmForRun ? (
          <ConfirmBox
            text={confirmForRun.text}
            label={words.button(confirmForRun.button).label}
            disabled={isStopButton(confirmForRun.button) ? stopping : busy}
            sendAgainChoice={confirmForRun.button.name === "resume_run" && anyRunAnswerInDoubt}
            onConfirm={(sendAgain) => void screen?.confirm(true, sendAgain)}
            onCancel={cancelConfirm}
          />
        ) : null}
        {lastTargetRef.current === "run" ? problemBox : null}

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] xl:grid-cols-[460px_minmax(0,1fr)] gap-6">
          <section className="space-y-2.5 min-w-0" aria-label="Steps">
            <h2
              className="text-sm font-bold uppercase tracking-wide"
              style={{ color: "var(--muted)" }}
            >
              Steps
            </h2>
            <DrawingView drawing={state.drawing} run={run} picked={pickedName} onPick={pickStep} />
          </section>

          <section
            ref={stepPanelRef}
            className="space-y-3 min-w-0 scroll-mt-16"
            // Whoever reads or uses this step must not be taken to another one.
            onPointerDownCapture={stayHere}
            onWheelCapture={stayHere}
            onKeyDownCapture={stayHere}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <h2
                  className="text-sm font-bold tracking-wide break-words min-w-0"
                  style={{ color: "var(--muted)" }}
                >
                  {pickedStep ? breakableName(showHiddenChars(pickedStep.name)) : "Log"}
                </h2>
                {pickedStep ? (
                  <StateBadge
                    state={pickedStep.couldntCheck ? "couldnt_check" : pickedStep.state}
                  />
                ) : null}
                {pickedStep?.continuedAnyway ? <AskPill>Continued anyway</AskPill> : null}
              </div>
              {stepButtons.length > 0 ? (
                <div className="flex flex-wrap gap-2 max-w-full">
                  {stepButtons.map((button) =>
                    button.name === "next_model" ? (
                      <div key={button.name} className="max-w-full">
                        <button
                          type="button"
                          className="btn min-h-[44px]"
                          aria-expanded={modelMenuOpen}
                          disabled={offline || busy || stopping}
                          onClick={() => setModelMenu(modelMenuOpen ? undefined : pickedAttempt)}
                        >
                          Go on with another model
                        </button>
                        {modelMenuOpen ? (
                          <div className="space-y-2 py-2">
                            <p className="text-sm">
                              The step starts again on clean files and may repeat earlier work.
                            </p>
                            {button.models?.map((model) => (
                              <button
                                key={JSON.stringify(model)}
                                type="button"
                                className="btn block min-h-[44px] max-w-full whitespace-normal break-words"
                                disabled={busy || stopping || offline}
                                onClick={(event) => {
                                  lastTargetRef.current = "step";
                                  lastButtonRef.current = event.currentTarget;
                                  screen?.press(button, run.basis, undefined, model);
                                }}
                              >
                                Go on with{" "}
                                {showHiddenChars(
                                  [model.model, model.effort, model.agent]
                                    .filter(Boolean)
                                    .join(" · "),
                                )}{" "}
                                on clean files
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <ActionButton
                        key={`${button.name}-${button.step ?? ""}`}
                        button={button}
                        compiled={run.compiled}
                        {...(button.name === "try_now" &&
                          ((pickedStep?.modelPick && !pickedStep.modelPick.choice) ||
                            stepButtons.some(({ name }) => name === "next_model")) && {
                            label: "Try again",
                          })}
                        disabled={isStopButton(button) ? stopping : busy}
                        onPress={pressButton}
                      />
                    ),
                  )}
                </div>
              ) : null}
            </div>

            {stepButtons.some((b) => b.runsAgain.length > 0) ? (
              <div className="text-xs space-y-0.5" style={{ color: "var(--muted)" }}>
                {stepButtons
                  .filter((b) => b.runsAgain.length > 0)
                  .map((b) => {
                    const info = explainButton(b, run.compiled);
                    return (
                      <div key={`${b.name}-${b.step ?? ""}`}>
                        <span className="font-semibold">{info.label}:</span> {info.explains}
                      </div>
                    );
                  })}
              </div>
            ) : null}

            {confirmForStep ? (
              <ConfirmBox
                text={confirmForStep.text}
                label={words.button(confirmForStep.button).label}
                disabled={isStopButton(confirmForStep.button) ? stopping : busy}
                sendAgainChoice={
                  confirmForStep.button.name === "resume_step" && hasAnswerInDoubt(pickedStep)
                }
                onConfirm={(sendAgain) => void screen?.confirm(true, sendAgain)}
                onCancel={cancelConfirm}
              />
            ) : null}
            {lastTargetRef.current === "step" ? problemBox : null}

            {stepButtons.some((b) => b.warning) ? (
              <div
                className="rounded-lg border px-3 py-2 text-xs font-medium space-y-1"
                style={{
                  backgroundColor: "var(--asks-soft)",
                  borderColor: "var(--asks)",
                  color: "var(--asks-ink)",
                }}
              >
                {stepButtons
                  .filter((b) => Boolean(b.warning))
                  .map((b) => {
                    const info = explainButton(b, run.compiled);
                    return (
                      <div key={`${b.name}-${b.step ?? ""}`}>
                        <span className="font-semibold">{info.label}:</span>{" "}
                        {showHiddenChars(b.warning ?? "")}
                      </div>
                    );
                  })}
              </div>
            ) : null}

            {pickedStep?.state === "skipped" ? (
              <section className="card p-4 space-y-2" aria-label="Skip reason">
                <div className="text-sm font-semibold">
                  {showHiddenChars(describeSkip(pickedStep).summary)}
                </div>
                {describeSkip(pickedStep).seen.length > 0 ? (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                    {describeSkip(pickedStep).seen.map((entry) => (
                      <div key={entry.key} className="contents">
                        <dt className="font-mono" style={{ color: "var(--muted)" }}>
                          {showHiddenChars(entry.key)}
                        </dt>
                        <dd className="font-mono break-words">{showHiddenChars(entry.value)}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
              </section>
            ) : quotaReset ? (
              <div className="text-sm">
                <p>{showHiddenChars(pickedStep?.reason ?? "The usage limit is reached.")}</p>
                <p>
                  {pickedStep?.quotaExpiresAt !== undefined
                    ? "The quota wait expires at"
                    : pickedStep?.waitsFor?.length
                      ? "The quota wait ends at"
                      : pickedStep?.modelPick && !pickedStep.modelPick.choice
                        ? "Checks usage again at"
                        : "Goes on at"}{" "}
                  {quotaReset.time}
                  {quotaReset.sameDay
                    ? ""
                    : ` on ${quotaReset.date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`}
                  .
                </p>
              </div>
            ) : pickedStep?.reason ? (
              <p
                className="text-sm"
                style={{
                  color: pickedStep.couldntCheck
                    ? "var(--asks-ink)"
                    : pickedStep.state === "stopped" ||
                        pickedStep.state === "succeeded" ||
                        pickedStep.waitsFor?.some((wait) => wait.kind === "work_limit")
                      ? undefined
                      : "var(--bad)",
                }}
              >
                {pickedStep.words ? (
                  <span className="block font-semibold [overflow-wrap:anywhere]">
                    “{showHiddenChars(pickedStep.words)}”
                  </span>
                ) : null}
                {showHiddenChars(localTimes(pickedStep.reason))}
                {pickedStep.retryAt !== undefined ? (
                  <span className="block">
                    Tries again at {new Date(pickedStep.retryAt).toLocaleTimeString()}.
                  </span>
                ) : null}
              </p>
            ) : null}
            {pickedStep?.failureHelp ? (
              <p className="text-sm">{showHiddenChars(pickedStep.failureHelp)}</p>
            ) : null}
            {pickedStep?.quotaChanges?.map(({ attempt, from, to, started }) => (
              <p key={attempt} className="text-sm break-words" role="status">
                {showHiddenChars(from)} reached its usage limit. {showHiddenChars(to)}{" "}
                {started
                  ? "went on in a new attempt on clean files."
                  : "was selected for a new attempt on clean files."}
              </p>
            ))}
            {pickedStep?.fix?.why ? (
              <p className="text-sm break-words">{showHiddenChars(pickedStep.fix.why)}</p>
            ) : null}
            {pickedStep && pickedAttempt && screen && (pickedStep.explain || repairButton) ? (
              <FailureRepair
                key={pickedAttempt}
                client={client}
                step={pickedStep}
                basis={run.basis}
                button={repairButton}
                compiled={run.compiled}
                disabled={busy || stopping || offline}
                onPress={(basis, choice) => screen.repair(pickedStep.name, basis, choice)}
              >
                {(repair, dialog) =>
                  pickedStep.explain ? (
                    <FailureExplanation
                      view={pickedStep.explain}
                      device={device}
                      busy={busy || stopping}
                      repair={repair}
                      dialog={dialog}
                      onPress={(stop, accept) =>
                        screen.explain(pickedStep.name, pickedAttempt, stop, accept)
                      }
                    />
                  ) : (
                    <>
                      {repair}
                      {dialog}
                    </>
                  )
                }
              </FailureRepair>
            ) : null}
            {pickedStep?.inDoubt && pickedStep.inDoubt.length > 0 ? (
              <StepInDoubt
                key={pickedAttempt}
                client={client}
                run={runId}
                attempt={pickedAttempt}
                items={pickedStep.inDoubt}
                actions={(ready) => (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {run.buttons
                      .filter(
                        (b) =>
                          (b.name === "resume_step" && b.step === pickedStep.name) ||
                          (b.name === "resume_run" && !b.step),
                      )
                      .slice(0, 1)
                      .map((resumeBtn) => (
                        <div key={resumeBtn.name} className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            className="btn btn-primary min-h-[44px]"
                            disabled={busy || !ready}
                            onClick={() => screen?.press(resumeBtn, run.basis, true)}
                          >
                            Send my answer again
                          </button>
                          <button
                            type="button"
                            className="btn min-h-[44px]"
                            disabled={busy || !ready}
                            onClick={() => screen?.press(resumeBtn, run.basis, false)}
                          >
                            Go on without it
                          </button>
                        </div>
                      ))}
                  </div>
                )}
              />
            ) : null}

            {pickedStep?.approval && pickedStep.state !== "waiting_input" ? (
              <ApprovalPanel key={pickedStep.approval.id} client={client} step={pickedStep} />
            ) : null}
            {shownStep && (stepKind === "agent" || stepKind === "script") ? (
              <div className="space-y-3 min-w-0">
                {pickedStep?.memories?.length ? (
                  <p className="text-sm break-words">
                    <strong>Memories</strong> {pickedStep.memories.map(showHiddenChars).join(", ")}
                  </p>
                ) : null}
                {(stepKind === "agent" || stepKind === "script") &&
                  (pickedStep?.tools ?? (pickedStep?.tool ? [pickedStep.tool] : [])).map(
                    ({ name, login }) => (
                      <div key={name} className="text-sm">
                        <strong>Tool</strong> {name}
                        {login && ` · ${showHiddenChars(login)}`}
                      </div>
                    ),
                  )}
                {pickedStep?.skills?.length ? (
                  <p className="text-sm break-words">
                    <strong>Skills</strong> {pickedStep.skills.join(", ")}
                  </p>
                ) : null}
                {pickedStep?.quotaChanges?.length ? (
                  <label className="block text-sm space-y-1">
                    <span>Read an attempt</span>
                    <select
                      className="input w-full"
                      value={earlier?.attempt ?? ""}
                      onChange={(event) =>
                        setEarlierAttempt(
                          pickedStep.quotaChanges?.find(
                            ({ attempt }) => attempt === event.target.value,
                          )?.attempt,
                        )
                      }
                    >
                      <option value="">Current attempt</option>
                      {pickedStep.quotaChanges.map(({ attempt, from }) => (
                        <option key={attempt} value={attempt}>
                          {showHiddenChars(from)} reached its usage limit
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {earlier?.files ? (
                  <a
                    className="btn inline-flex min-h-[44px] items-center"
                    href={workspaceUrl(runId, earlier.attempt)}
                    download
                  >
                    Download this attempt’s workspace
                  </a>
                ) : null}
                <StepTabs
                  key={shownStep.name}
                  kind={stepKind}
                  activity={<ActivityPanel client={client} device={device} step={shownStep} />}
                  log={
                    executionId ? (
                      <LogPanel
                        key={executionId}
                        client={client}
                        device={device}
                        executionId={executionId}
                        step={shownStep}
                        ended={stepEnded || earlier !== undefined}
                      />
                    ) : shownStep.state === "skipped" ? null : (
                      <div
                        className="card p-6 text-center text-sm"
                        style={{ color: "var(--muted)" }}
                      >
                        {stepEnded
                          ? "This step ended without output."
                          : "This step has not started yet."}
                      </div>
                    )
                  }
                  given={
                    <GivenPanel
                      key={shownAttempt}
                      client={client}
                      device={device}
                      run={runId}
                      step={shownStep.name}
                      attempt={shownAttempt}
                    />
                  }
                />
              </div>
            ) : pickedStep?.state === "skipped" || pickedStep?.approval ? null : (
              <div className="card p-6 text-center text-sm" style={{ color: "var(--muted)" }}>
                {stepEnded ? "This step ended without output." : "This step has not started yet."}
              </div>
            )}

            <ArtifactsPanel filesView={filesView} />
            <DiskUseCard run={run} files={files} />
            <FreeUpSpace
              key={runId}
              client={client}
              run={run}
              disabled={offline}
              onOpenPipeline={onOpenPipeline && (() => onOpenPipeline(run.project, run.pipeline))}
            />
          </section>
        </div>
      </div>
    </PageShell>
  );
}
