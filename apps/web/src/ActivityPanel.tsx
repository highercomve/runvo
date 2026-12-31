import type * as api from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import {
  type Device,
  openActivity,
  safeActivityKind,
  showHiddenChars,
  type TimelineCall,
  type TimelineRow,
  timelineRows,
} from "@runvo/screens";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CallRow, GroupLine, Row, TurnProvider, useOpened } from "./Timeline";
import { useScreen } from "./useScreen";

const WORKING: api.StepView["state"][] = ["starting", "running", "waiting_input", "collecting"];
const ROW_HEIGHT = 44;
const OVERSCAN = 12;

const KIND_LABELS: Record<c.ActivityKind, string> = {
  message: "Message",
  thinking: "Thinking",
  tool_call: "Tool",
  mcp_call: "MCP",
  command: "Command",
  file_edit: "Edit",
  search: "Search",
  subagent: "Subagent",
  permission: "Permission",
  question: "Question",
  memory: "Memory",
  plan: "Plan",
  usage: "Usage",
  error: "Error",
  unknown: "Other",
};

const FILTER_KINDS: c.ActivityKind[] = [
  "message",
  "thinking",
  "command",
  "file_edit",
  "tool_call",
  "mcp_call",
  "search",
  "subagent",
  "permission",
  "question",
  "memory",
  "plan",
  "usage",
  "error",
  "unknown",
];

/**
 * One line of the list. The calls of an open group are lines of their own, so that a group of
 * thousands stays fast.
 */
type Line = { key: string } & (
  | { row: TimelineRow }
  | { group: TimelineCall[]; open: boolean }
  | { call: TimelineCall }
);

const groupKey = (calls: TimelineCall[]) => `group:${calls[0]?.activity.id}`;

function linesOf(rows: TimelineRow[], isOpen: (key: string) => boolean | undefined): Line[] {
  return rows.flatMap((row): Line[] => {
    if (row.is === "calls" && row.calls.length > 1) {
      const key = groupKey(row.calls);
      const open = isOpen(key) ?? row.calls.some(({ activity }) => isOpen(activity.id));
      return [
        { key, group: row.calls, open },
        ...(open ? row.calls.map((call) => ({ key: call.activity.id, call })) : []),
      ];
    }
    return [
      {
        key:
          row.is === "calls"
            ? (row.calls[0]?.activity.id ?? row.key)
            : row.is === "line"
              ? row.activity.id
              : row.key,
        row,
      },
    ];
  });
}

/** It tells its height whenever that changes: what is inside a call can grow by itself. */
function MeasuredRow({
  id,
  top,
  measure,
  children,
}: {
  id: string;
  top: number;
  measure(id: string, height: number): void;
  children: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const tell = useRef(measure);
  tell.current = measure;
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    const read = () => tell.current(id, Math.ceil(element.getBoundingClientRect().height));
    read();
    const sizes = new ResizeObserver(read);
    sizes.observe(element);
    return () => sizes.disconnect();
  }, [id]);
  return (
    <div
      data-activity-row={id}
      ref={row}
      style={{
        position: "absolute",
        top,
        left: 0,
        right: 0,
        borderBottom: "1px solid var(--line)",
      }}
    >
      {children}
    </div>
  );
}

export function ActivityPanel({
  client,
  device,
  step,
}: {
  client: Client;
  device: Device;
  step: api.StepView;
}) {
  const attempt = step.attempt;
  if (!attempt) {
    return (
      <div className="card p-6 text-center text-sm" style={{ color: "var(--muted)" }}>
        This agent step has not started yet.
      </div>
    );
  }
  return (
    <ActivityPanelInner
      key={attempt}
      client={client}
      device={device}
      attempt={attempt}
      step={step}
    />
  );
}

function ActivityPanelInner({
  client,
  device,
  attempt,
  step,
}: {
  client: Client;
  device: Device;
  attempt: c.AttemptId;
  step: api.StepView;
}) {
  const { screen, state } = useScreen(
    () => openActivity(client, device, attempt),
    [client, device, attempt],
  );
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(460);
  const [measuredHeights, setMeasuredHeights] = useState<Map<string, number>>(() => new Map());
  const containerRef = useRef<HTMLDivElement>(null);

  const items = state?.items ?? [];
  const totalCount = state?.total ?? 0;
  const follow = state?.follow ?? true;
  const filtering = state?.filtering ?? false;
  const groups = useOpened();
  const rows = useMemo(
    // What is found stands for itself, not inside of what it belongs to.
    () =>
      timelineRows(
        items.map(({ activity, held }) => ({
          is: "activity",
          activity: filtering ? { ...activity, parent: undefined } : activity,
          ...(held && { held }),
        })),
        true,
      ),
    [items, filtering],
  );
  const opened = useMemo(
    () => new Map(items.map(({ activity, open }) => [activity.id, open])),
    [items],
  );
  const isOpen = (key: string) => opened.get(key) ?? groups.isOpen(key);
  const lines = linesOf(rows, isOpen);
  const layout = lines.map(({ key }) => key).join("\n");

  // Build prefix-sum offsets from measured heights so 5000+ rows touch cleanly with no holes.
  const { offsets, totalHeight } = useMemo(() => {
    let y = 0;
    const offsets = layout.split("\n").map((key) => {
      const top = y;
      y += measuredHeights.get(key) ?? ROW_HEIGHT;
      return top;
    });
    return { offsets, totalHeight: y };
  }, [layout, measuredHeights]);

  const measureRow = (key: string, h: number) => {
    if (h <= 0) return;
    setMeasuredHeights((prev) => {
      if (prev.get(key) === h) return prev;
      const next = new Map(prev);
      next.set(key, h);
      return next;
    });
  };

  const findStartIndex = (y: number): number => {
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((offsets[mid] ?? 0) < y) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - OVERSCAN);
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => setViewHeight(el.clientHeight || 460);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (follow && el && items.length > 0) {
      el.scrollTop = el.scrollHeight;
      setScrollTop(el.scrollTop);
    }
  }, [items.length, follow]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    if (!follow || !screen) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 40) screen.setFollow(false);
  };

  const startIndex = lines.length > 0 ? findStartIndex(scrollTop) : 0;
  let endIndex = startIndex;
  const maxBottom = scrollTop + viewHeight + OVERSCAN * ROW_HEIGHT;
  while (endIndex < lines.length && (offsets[endIndex] ?? 0) <= maxBottom) endIndex++;
  const visible = lines.slice(startIndex, endIndex);

  const selectedKind = state?.only?.[0];

  return (
    <section className="card overflow-hidden flex flex-col" aria-label="Agent activity">
      <div className="p-3 border-b space-y-2" style={{ borderColor: "var(--line)" }}>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {step.model ? (
              <span>
                <span style={{ color: "var(--muted)" }}>Model: </span>
                <span className="font-semibold font-mono">{showHiddenChars(step.model)}</span>
              </span>
            ) : null}
            {step.calls !== undefined ? (
              <span>
                <span style={{ color: "var(--muted)" }}>Tool calls: </span>
                <span className="font-semibold tabular-nums">
                  {step.calls}
                  {step.callLimit !== undefined ? ` of ${step.callLimit}` : ""}
                </span>
              </span>
            ) : null}
            <span style={{ color: "var(--muted)" }}>
              {items.length}
              {items.length !== totalCount ? ` of ${totalCount}` : ""} items
            </span>
          </div>
          <button
            type="button"
            className="btn text-xs min-h-[44px] sm:min-h-[32px] px-2.5"
            aria-pressed={follow}
            onClick={() => screen?.setFollow(!follow)}
          >
            {follow ? "Following" : "Follow"}
          </button>
        </div>

        <div className="flex flex-col sm:flex-row gap-2 min-w-0">
          <div className="flex-1 min-w-0">
            <input
              type="search"
              aria-label="Search activity"
              className="input text-sm min-h-[44px] sm:min-h-[36px]"
              placeholder="Search activity..."
              value={state?.query ?? ""}
              onChange={(e) => screen?.search(e.target.value)}
            />
          </div>
          <div className="sm:w-40 shrink-0">
            <select
              aria-label="Filter by kind"
              className="input text-sm min-h-[44px] sm:min-h-[36px]"
              value={selectedKind ?? ""}
              onChange={(e) =>
                screen?.show(e.target.value ? [safeActivityKind(e.target.value)] : undefined)
              }
            >
              <option value="">All kinds</option>
              {FILTER_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {KIND_LABELS[kind]}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className="btn text-sm min-h-[44px] sm:min-h-[36px] shrink-0"
            aria-pressed={Boolean(state?.errorsOnly)}
            style={
              state?.errorsOnly
                ? {
                    backgroundColor: "var(--bad-soft)",
                    borderColor: "var(--bad)",
                    color: "var(--bad)",
                  }
                : undefined
            }
            onClick={() => screen?.errorsOnly(!(state?.errorsOnly ?? false))}
          >
            Errors only
          </button>
        </div>
      </div>

      {state?.problems && state.problems.length > 0 ? (
        <div
          role="alert"
          className="px-3 py-2 text-xs border-b"
          style={{
            backgroundColor: "var(--bad-soft)",
            borderColor: "var(--bad)",
            color: "var(--bad)",
          }}
        >
          {state.problems.map((p) => showHiddenChars(p.text)).join(" ")}
        </div>
      ) : null}

      <section
        ref={containerRef}
        onScroll={handleScroll}
        className="overflow-y-auto max-h-[460px] lg:max-h-[max(460px,calc(100vh-20rem))]"
        style={{ backgroundColor: "var(--surface-alt)" }}
        aria-label="Activity list"
      >
        {state?.loading && items.length === 0 ? (
          <div className="p-4 text-sm" style={{ color: "var(--muted)" }}>
            Loading activity...
          </div>
        ) : items.length === 0 ? (
          <div className="p-4 text-sm" style={{ color: "var(--muted)" }}>
            {totalCount > 0 ? "No items match these filters." : "Waiting for activity..."}
          </div>
        ) : (
          <TurnProvider
            value={{
              over: !WORKING.includes(step.state),
              isOpen,
              toggle: (key, open) =>
                opened.has(key) ? screen?.toggle(key) : groups.toggle(key, open),
              whole: (id) => screen?.whole(id) ?? Promise.reject(new Error("The page is closed.")),
              ahead: 0,
              mail: true,
            }}
          >
            <div className="activity-lines" style={{ height: totalHeight, position: "relative" }}>
              {visible.map((line, place) => (
                <MeasuredRow
                  key={line.key}
                  id={line.key}
                  top={offsets[startIndex + place] ?? 0}
                  measure={measureRow}
                >
                  {"row" in line ? (
                    <Row row={line.row} />
                  ) : "group" in line ? (
                    <GroupLine name={line.key} calls={line.group} open={line.open} />
                  ) : (
                    <div className="call-inside">
                      <CallRow call={line.call} />
                    </div>
                  )}
                </MeasuredRow>
              ))}
            </div>
          </TurnProvider>
        )}
      </section>
    </section>
  );
}
