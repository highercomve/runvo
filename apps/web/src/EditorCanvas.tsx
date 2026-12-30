import type * as c from "@runvo/core";
import type { Drawing, EditorScreen } from "@runvo/screens";
import { checkRoundTitle, showHiddenChars } from "@runvo/screens";
import { Fragment, useEffect, useRef, useState } from "react";

export type DragSource =
  { kind: "new"; type: "script" | "approval" } | { kind: "step"; step: c.StepName; title: string };

function samePlace(a: c.Place, b: c.Place): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  if ("before" in a && "before" in b) return a.before === b.before;
  if ("after" in a && "after" in b) return a.after === b.after;
  if ("beside" in a && "beside" in b) return a.beside === b.beside;
  return false;
}

function placeKey(place: c.Place): string {
  if (typeof place === "string") return place;
  if ("before" in place) return `before:${place.before}`;
  if ("after" in place) return `after:${place.after}`;
  return `beside:${place.beside}`;
}

export function describePlace(place: c.Place): string {
  if (place === "first") return "First";
  if (place === "last") return "Last";
  if ("before" in place) return `Before ${place.before}`;
  if ("after" in place) return `After ${place.after}`;
  return `Beside ${place.beside} (at the same time)`;
}

function hasStep(drawing: Drawing, name: c.StepName): boolean {
  return drawing.rows.some((r) => r.steps.some((s) => s.name === name));
}

function stepPosition(drawing: Drawing, name: c.StepName): string {
  for (let r = 0; r < drawing.rows.length; r++) {
    const row = drawing.rows[r];
    if (!row) continue;
    const i = row.steps.findIndex((s) => s.name === name);
    if (i >= 0) return `${r}:${i}:${row.steps.length}`;
  }
  return "";
}

export function uniqueStepId(drawing: Drawing, prefix = "script"): c.StepName {
  const used = new Set(drawing.rows.flatMap((row) => row.steps.map((s) => s.name)));
  if (!used.has(prefix)) return prefix;
  let n = 2;
  while (used.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

export function makeScriptStep(drawing: Drawing): c.Step {
  return {
    id: uniqueStepId(drawing, "script"),
    type: "script",
    image: "alpine:3",
    run: "echo hello",
  };
}

export function makeApprovalStep(drawing: Drawing): c.Step {
  return { id: uniqueStepId(drawing, "approval"), type: "approval", message: "Go on?" };
}

function parsePlaceElement(el: Element): c.Place | undefined {
  const kind = el.getAttribute("data-place-kind");
  const target = el.getAttribute("data-place-target") ?? "";
  if (kind === "first") return "first";
  if (kind === "last") return "last";
  if (kind === "before" && target) return { before: target };
  if (kind === "after" && target) return { after: target };
  if (kind === "beside" && target) return { beside: target };
  return undefined;
}

export function EditorCanvas({
  pipelineName,
  drawing,
  picked,
  disabled,
  drag,
  setDrag,
  justDraggedRef,
  screen,
  onPick,
  onAnnounce,
  onClearNotice,
  onRemoved,
  removedNotice,
  onUndoRemove,
}: {
  pipelineName: string;
  drawing: Drawing;
  picked?: c.StepName;
  disabled: boolean;
  drag: DragSource | undefined;
  setDrag: (next: DragSource | undefined) => void;
  justDraggedRef: React.MutableRefObject<boolean>;
  screen: EditorScreen;
  onPick: (step?: c.StepName) => void;
  onAnnounce: (text: string) => void;
  onClearNotice: () => void;
  onRemoved: (name: c.StepName) => void;
  removedNotice?: string;
  onUndoRemove: () => void;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [hoverPlaceKey, setHoverPlaceKey] = useState<string | undefined>(undefined);
  const [ghostPos, setGhostPos] = useState<{ x: number; y: number } | undefined>(undefined);
  const [menuStep, setMenuStep] = useState<c.StepName | undefined>(undefined);
  const activeDragRef = useRef<
    | {
        pointerId: number;
        source: DragSource;
        startX: number;
        startY: number;
        lastY: number;
        started: boolean;
        target?: c.Place;
      }
    | undefined
  >(undefined);
  const scrollFrameRef = useRef<number | undefined>(undefined);
  const pendingFocusRef = useRef<{ step?: c.StepName } | undefined>(undefined);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = undefined;
    const el = pending.step
      ? canvasRef.current?.querySelector(`[data-step-card="${pending.step}"] .ed-card-main`)
      : canvasRef.current?.querySelector(".ed-start");
    if (el instanceof HTMLElement) el.focus();
  });

  const allowedPlaces = drag ? screen.places(drag.kind === "new" ? "new" : drag.step) : [];
  const isAllowed = (place: c.Place) => allowedPlaces.some((p) => samePlace(p, place));

  const stopScrollLoop = () => {
    if (scrollFrameRef.current !== undefined) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = undefined;
    }
  };

  const applyDrop = (source: DragSource, place: c.Place) => {
    onClearNotice();
    if (source.kind === "new") {
      const step =
        source.type === "approval"
          ? makeApprovalStep(screen.now().drawing)
          : makeScriptStep(screen.now().drawing);
      screen.edit({ do: "add", step, at: place });
      if (hasStep(screen.now().drawing, step.id)) {
        onPick(step.id);
        onAnnounce(`Added ${step.id} ${describePlace(place).toLowerCase()}.`);
      } else {
        onAnnounce(screen.now().problems[0]?.text ?? "Could not add step.");
      }
    } else {
      const beforePos = stepPosition(screen.now().drawing, source.step);
      screen.edit({ do: "move", step: source.step, at: place });
      const afterPos = stepPosition(screen.now().drawing, source.step);
      if (afterPos !== beforePos) {
        onPick(source.step);
        onAnnounce(`Moved ${source.step} ${describePlace(place).toLowerCase()}.`);
      } else if (screen.now().problems.length > 0) {
        onAnnounce(screen.now().problems[0]?.text ?? `Could not move ${source.step}.`);
      }
    }
  };

  useEffect(() => {
    const scrollTick = () => {
      const active = activeDragRef.current;
      if (!active?.started) {
        scrollFrameRef.current = undefined;
        return;
      }
      const edge = 64;
      if (active.lastY < edge) window.scrollBy(0, -10);
      else if (active.lastY > window.innerHeight - edge) window.scrollBy(0, 10);
      scrollFrameRef.current = requestAnimationFrame(scrollTick);
    };

    const finish = (commit: boolean, pointerId?: number) => {
      const active = activeDragRef.current;
      if (!active) return;
      if (pointerId !== undefined && pointerId !== active.pointerId) return;
      activeDragRef.current = undefined;
      stopScrollLoop();
      setDrag(undefined);
      setHoverPlaceKey(undefined);
      setGhostPos(undefined);
      if (active.started) {
        justDraggedRef.current = true;
        setTimeout(() => {
          justDraggedRef.current = false;
        }, 0);
        if (commit && active.target) applyDrop(active.source, active.target);
      }
    };

    const onMove = (e: PointerEvent) => {
      const active = activeDragRef.current;
      if (!active || e.pointerId !== active.pointerId) return;
      active.lastY = e.clientY;
      if (!active.started) {
        if (Math.hypot(e.clientX - active.startX, e.clientY - active.startY) < 6) return;
        active.started = true;
        setDrag(active.source);
        if (scrollFrameRef.current === undefined)
          scrollFrameRef.current = requestAnimationFrame(scrollTick);
      }
      e.preventDefault();
      setGhostPos({ x: e.clientX, y: e.clientY });

      const candidates = canvasRef.current?.querySelectorAll("[data-place-kind]") ?? [];
      let best: { el: Element; place: c.Place } | undefined;
      let bestDist = 72;
      for (const el of candidates) {
        const place = parsePlaceElement(el);
        if (!place) continue;
        const rect = el.getBoundingClientRect();
        const isGap = el.hasAttribute("data-gap");
        const cx = rect.left + rect.width / 2;
        const left = isGap ? cx - 105 : rect.left;
        const right = isGap ? cx + 105 : rect.right;
        const dx = Math.max(left - e.clientX, 0, e.clientX - right);
        const dy = Math.max(rect.top - e.clientY, 0, e.clientY - rect.bottom);
        const dist = Math.hypot(dx, dy);
        if (dist < bestDist) {
          bestDist = dist;
          best = { el, place };
        }
      }
      active.target = best?.place;
      setHoverPlaceKey(best ? placeKey(best.place) : undefined);
    };

    const onUp = (e: PointerEvent) => finish(true, e.pointerId);
    const onCancel = (e: PointerEvent) => finish(false, e.pointerId);
    const onBlur = () => finish(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (activeDragRef.current) finish(false);
        setMenuStep(undefined);
      }
    };

    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKey);
    return () => {
      stopScrollLoop();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKey);
    };
  });

  useEffect(() => {
    const onPaletteDown = (e: PointerEvent) => {
      if (disabled || e.button !== 0 || activeDragRef.current) return;
      const target =
        e.target instanceof Element
          ? e.target.closest('[data-ed-palette="script"], [data-ed-palette="approval"]')
          : null;
      if (!target) return;
      activeDragRef.current = {
        pointerId: e.pointerId,
        source: {
          kind: "new",
          type: target.getAttribute("data-ed-palette") === "approval" ? "approval" : "script",
        },
        startX: e.clientX,
        startY: e.clientY,
        lastY: e.clientY,
        started: false,
      };
    };
    document.addEventListener("pointerdown", onPaletteDown);
    return () => document.removeEventListener("pointerdown", onPaletteDown);
  }, [disabled]);

  const startDrag = (e: React.PointerEvent, source: DragSource, fromHandle: boolean) => {
    if (disabled || e.button !== 0 || activeDragRef.current) return;
    if (e.pointerType === "touch" && !fromHandle) return;
    activeDragRef.current = {
      pointerId: e.pointerId,
      source,
      startX: e.clientX,
      startY: e.clientY,
      lastY: e.clientY,
      started: false,
    };
  };

  const addAt = (place: c.Place) => {
    if (disabled) return;
    onClearNotice();
    const step = makeScriptStep(screen.now().drawing);
    screen.edit({ do: "add", step, at: place });
    if (hasStep(screen.now().drawing, step.id)) {
      onPick(step.id);
      onAnnounce(`Added ${step.id} ${describePlace(place).toLowerCase()}.`);
    } else {
      onAnnounce(screen.now().problems[0]?.text ?? "Could not add step.");
    }
  };

  const removeStep = (name: c.StepName, restoreFocus: boolean) => {
    if (disabled) return;
    const flat = screen.now().drawing.rows.flatMap((r) => r.steps.map((s) => s.name));
    const idx = flat.indexOf(name);
    const nextFocus = idx >= 0 ? (flat[idx + 1] ?? flat[idx - 1]) : undefined;
    screen.edit({ do: "remove", step: name });
    if (!hasStep(screen.now().drawing, name)) {
      if (restoreFocus) pendingFocusRef.current = nextFocus ? { step: nextFocus } : {};
      onRemoved(name);
      onAnnounce(`Removed ${name}.`);
    } else {
      onClearNotice();
      onAnnounce(screen.now().problems[0]?.text ?? `Could not remove ${name}.`);
    }
  };

  const gapProps = (place: c.Place) => {
    const allowed = drag ? isAllowed(place) : false;
    const key = placeKey(place);
    const kind = typeof place === "string" ? place : "before" in place ? "before" : "after";
    const target =
      typeof place === "string"
        ? ""
        : "before" in place
          ? place.before
          : "after" in place
            ? place.after
            : "";
    return {
      "data-gap": "true",
      ...(drag && allowed ? { "data-place-kind": kind, "data-place-target": target } : {}),
      className: `ed-gap${drag && allowed ? " ed-drop-active" : ""}${drag && hoverPlaceKey === key ? " ed-over" : ""}`,
    };
  };

  const sideProps = (stepName: c.StepName) => {
    const place: c.Place = { beside: stepName };
    const allowed = drag ? isAllowed(place) : false;
    const key = placeKey(place);
    return {
      ...(drag && allowed ? { "data-place-kind": "beside", "data-place-target": stepName } : {}),
      className: `ed-side${drag && allowed ? " ed-drop-active" : ""}${drag && hoverPlaceKey === key ? " ed-over" : ""}`,
    };
  };

  const renderCard = (step: Drawing["rows"][number]["steps"][number]) => {
    const selected = picked === step.name;
    const isDraggingThis = drag?.kind === "step" && drag.step === step.name;
    const movePlaces = menuStep === step.name ? screen.places(step.name) : [];
    const typeClass =
      step.type === "script" ? "ed-script" : step.type === "agent" ? "ed-agent" : "ed-approval";

    return (
      <div key={step.name} className={`ed-card-wrap${selected ? " ed-card-wrap-picked" : ""}`}>
        <div
          data-step-card={step.name}
          className={`ed-card ${typeClass}${selected ? " ed-card-selected" : ""}${isDraggingThis ? " ed-dragging-card" : ""}${step.changed ? " ed-changed" : ""}`}
          onPointerDown={(e) => {
            if (
              e.target instanceof Element &&
              (e.target.closest(".ed-rm") ||
                e.target.closest(".ed-move-btn") ||
                e.target.closest(".ed-handle"))
            )
              return;
            startDrag(e, { kind: "step", step: step.name, title: step.title }, false);
          }}
        >
          <button
            type="button"
            className="ed-card-main"
            aria-pressed={selected}
            onClick={() => {
              if (justDraggedRef.current) return;
              onPick(step.name);
            }}
            onKeyDown={(e) => {
              if (e.key === "Delete" || e.key === "Backspace") {
                e.preventDefault();
                removeStep(step.name, true);
              }
            }}
          >
            <b className="ed-card-title">{showHiddenChars(step.title)}</b>
            <small className="ed-card-sub">
              {step.type === "agent" ? "Agent" : step.type === "script" ? "Script" : "Approval"}
            </small>
            {step.changed ? <small className="ed-card-sub font-semibold">Changed</small> : null}
            {step.problems.length > 0 ? (
              <small className="ed-card-warn">
                {step.problems.length > 1
                  ? `${step.problems.length} problems`
                  : showHiddenChars(step.problems[0]?.text ?? "Problem")}
              </small>
            ) : null}
          </button>
          <button
            type="button"
            className="ed-rm"
            aria-label={`Remove ${step.name}`}
            title="Remove"
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              removeStep(step.name, false);
            }}
          >
            −
          </button>
          <span
            className="ed-handle"
            title="Drag to move"
            aria-hidden="true"
            onPointerDown={(e) => {
              e.stopPropagation();
              startDrag(e, { kind: "step", step: step.name, title: step.title }, true);
            }}
          >
            ⠿
          </span>
          <div className="ed-move-slot">
            <button
              type="button"
              className="ed-move-btn"
              aria-expanded={menuStep === step.name}
              aria-label={`Move ${step.name} to`}
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                setMenuStep((cur) => (cur === step.name ? undefined : step.name));
              }}
            >
              Move to…
            </button>
          </div>
        </div>
        {menuStep === step.name ? (
          <div role="menu" aria-label={`Move ${step.name}`} className="ed-move-menu">
            {movePlaces.map((place) => (
              <button
                key={placeKey(place)}
                type="button"
                role="menuitem"
                className="ed-move-item"
                onClick={() => {
                  setMenuStep(undefined);
                  onClearNotice();
                  const beforePos = stepPosition(screen.now().drawing, step.name);
                  screen.edit({ do: "move", step: step.name, at: place });
                  if (stepPosition(screen.now().drawing, step.name) !== beforePos) {
                    onPick(step.name);
                    onAnnounce(`Moved ${step.name} ${describePlace(place).toLowerCase()}.`);
                  } else if (screen.now().problems.length > 0) {
                    onAnnounce(screen.now().problems[0]?.text ?? `Could not move ${step.name}.`);
                  }
                }}
              >
                {describePlace(place)}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div ref={canvasRef} className={`ed-cv${drag ? " ed-is-dragging" : ""}`}>
      <div className="ed-row">
        <button
          type="button"
          className="ed-card ed-start"
          aria-pressed={!picked}
          onClick={() => onPick(undefined)}
        >
          <b className="ed-card-title">{showHiddenChars(pipelineName)}</b>
          <small className="ed-card-sub">Pipeline settings</small>
        </button>
      </div>

      <div {...gapProps("first")}>
        <button
          type="button"
          className="ed-gap-btn"
          aria-label="Add a step first"
          disabled={disabled}
          onClick={() => addAt("first")}
        >
          +
        </button>
      </div>

      {drawing.rows.length === 0 ? (
        <div className="ed-empty">
          <p>No steps yet. Drag Script here or press +.</p>
        </div>
      ) : null}

      {drawing.rows.map((row, rowIndex) => {
        const isGroup = Boolean(row.group) || row.steps.length > 1;
        const firstStep = row.steps[0];
        const nextRowFirst = drawing.rows[rowIndex + 1]?.steps[0];
        const afterPlace: c.Place = nextRowFirst ? { before: nextRowFirst.name } : "last";
        const afterLabel = nextRowFirst
          ? `Add a step before ${nextRowFirst.name}`
          : "Add a step at the end";
        const rowHasPicked = row.steps.some((s) => s.name === picked);

        return (
          <div key={row.group ?? firstStep?.name ?? `row-${rowIndex}`}>
            <div className={`ed-row${rowHasPicked ? " ed-row-picked" : ""}`}>
              {isGroup ? (
                <div className="ed-grp">
                  <button
                    type="button"
                    className="ed-grp-label"
                    aria-pressed={picked === row.group}
                    onClick={() => onPick(row.group)}
                  >
                    {showHiddenChars(row.group ?? "at the same time")}
                  </button>
                  <div className="ed-grp-cards">
                    {row.steps.map((step) => (
                      <Fragment key={step.name}>
                        {renderCard(step)}
                        <div {...sideProps(step.name)}>
                          <button
                            type="button"
                            className="ed-side-btn"
                            aria-label={`Add a step beside ${step.name}`}
                            title={`Add beside ${step.name}`}
                            disabled={disabled}
                            onClick={() => addAt({ beside: step.name })}
                          >
                            +
                          </button>
                        </div>
                      </Fragment>
                    ))}
                  </div>
                </div>
              ) : firstStep ? (
                <>
                  <span className="ed-side-spacer" aria-hidden="true" />
                  {renderCard(firstStep)}
                  <div {...sideProps(firstStep.name)}>
                    <button
                      type="button"
                      className="ed-side-btn"
                      aria-label={`Add a step beside ${firstStep.name}`}
                      title={`Add beside ${firstStep.name}`}
                      disabled={disabled}
                      onClick={() => addAt({ beside: firstStep.name })}
                    >
                      +
                    </button>
                  </div>
                </>
              ) : null}
            </div>

            {row.fixes?.map(({ name, rounds }) => (
              <ul
                key={name}
                className="ml-4 my-1 text-xs space-y-1"
                style={{ color: "var(--muted)" }}
              >
                {[1, 2, 3].slice(0, rounds).map((round) => (
                  <li key={round}>
                    Fix {round} · {checkRoundTitle(round)}
                  </li>
                ))}
              </ul>
            ))}

            <div {...gapProps(afterPlace)}>
              <button
                type="button"
                className="ed-gap-btn"
                aria-label={afterLabel}
                disabled={disabled}
                onClick={() => addAt(afterPlace)}
              >
                +
              </button>
            </div>
          </div>
        );
      })}

      {removedNotice ? (
        <div role="status" className="ed-msg">
          <span>Removed {showHiddenChars(removedNotice)}.</span>
          <button type="button" className="btn ed-btn-sm" onClick={onUndoRemove}>
            Undo
          </button>
        </div>
      ) : null}

      {drag && ghostPos ? (
        <div
          className="ed-ghost ed-card ed-script"
          style={{ left: ghostPos.x - 48, top: ghostPos.y - 22 }}
          aria-hidden="true"
        >
          <b className="ed-card-title">
            {drag.kind === "new"
              ? drag.type === "approval"
                ? "Approval"
                : "Script"
              : showHiddenChars(drag.title)}
          </b>
        </div>
      ) : null}
    </div>
  );
}
