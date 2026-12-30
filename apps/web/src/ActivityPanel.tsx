import type * as api from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { buildTree, type Device, formatDuration, type InlinePart, openActivity, parseSafeMarkdown, safeActivityKind, showHiddenChars, simpleDiff } from "@runvo/screens";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useScreen } from "./useScreen";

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

function statusStyle(status: c.Activity["status"]): { label: string; bg: string; color: string; border: string } {
  if (status === "running") return { label: "Running", bg: "var(--busy-soft)", color: "var(--busy)", border: "var(--busy)" };
  if (status === "failed") return { label: "Failed", bg: "var(--bad-soft)", color: "var(--bad)", border: "var(--bad)" };
  return { label: "Done", bg: "var(--good-soft)", color: "var(--good)", border: "var(--good)" };
}

function renderInline(parts: InlinePart[]) {
  return parts.map((part, idx) => {
    const key = `${part.kind}-${idx}`;
    if (part.kind === "strong") return <strong key={key}>{part.text}</strong>;
    if (part.kind === "em") return <em key={key}>{part.text}</em>;
    if (part.kind === "code") {
      return (
        <code key={key} className="font-mono text-xs px-1 py-0.5 rounded" style={{ backgroundColor: "var(--surface)" }}>
          {part.text}
        </code>
      );
    }
    if (part.kind === "link") {
      const showRealUrl = part.label !== part.href;
      return (
        <span key={key} className="inline">
          <a href={part.href} target="_blank" rel="noopener noreferrer" className="underline break-all" style={{ color: "var(--brand)" }}>
            {part.label}
          </a>
          {showRealUrl ? (
            <span className="text-xs ml-1 break-all" style={{ color: "var(--muted)" }}>
              ({part.href})
            </span>
          ) : null}
        </span>
      );
    }
    return <Fragment key={key}>{part.text}</Fragment>;
  });
}

function partKey(parts: InlinePart[]): string {
  return parts.map((p) => (p.kind === "link" ? `${p.href}:${p.label}` : p.text)).join("|");
}

export function SafeMarkdown({ text, scrollCode, webLinksOnly }: { text: string; scrollCode?: boolean; webLinksOnly?: boolean }) {
  const blocks = useMemo(() => parseSafeMarkdown(text, webLinksOnly), [text, webLinksOnly]);
  return (
    <div className="space-y-2 text-sm break-words">
      {blocks.map((block, idx) => {
        const key = `${block.kind}-${idx}`;
        if (block.kind === "heading") {
          const Tag = block.level <= 2 ? "h3" : "h4";
          return (
            <Tag key={key} className={block.level <= 2 ? "font-bold text-sm" : "font-semibold text-sm"}>
              {renderInline(block.parts)}
            </Tag>
          );
        }
        if (block.kind === "code") {
          return (
            <pre
              key={key}
              className={`font-mono text-xs p-2 rounded border overflow-x-auto ${scrollCode ? "whitespace-pre" : "whitespace-pre-wrap break-words"}`}
              style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}
            >
              {block.text}
            </pre>
          );
        }
        if (block.kind === "quote") {
          return (
            <blockquote key={key} className="border-l-2 pl-3 italic" style={{ borderColor: "var(--line)", color: "var(--muted)" }}>
              {renderInline(block.parts)}
            </blockquote>
          );
        }
        if (block.kind === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          const seen = new Map<string, number>();
          return (
            <ListTag key={key} className={block.ordered ? "list-decimal pl-5 space-y-1" : "list-disc pl-5 space-y-1"}>
              {block.items.map((item) => {
                const base = partKey(item);
                const count = (seen.get(base) ?? 0) + 1;
                seen.set(base, count);
                return <li key={`${key}-${base}-${count}`}>{renderInline(item)}</li>;
              })}
            </ListTag>
          );
        }
        return (
          <p key={key} className="whitespace-pre-wrap">
            {renderInline(block.parts)}
          </p>
        );
      })}
    </div>
  );
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : undefined;
}

function asText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function DiffBlock({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => simpleDiff(before, after), [before, after]);
  const seen = new Map<string, number>();
  return (
    <pre className="font-mono text-xs rounded border overflow-x-auto" style={{ borderColor: "var(--line)", backgroundColor: "var(--surface)" }}>
      {lines.map((line) => {
        const base = `${line.kind}:${line.text}`;
        const count = (seen.get(base) ?? 0) + 1;
        seen.set(base, count);
        return (
          <div
            key={`${base}:${count}`}
            className="px-2 py-0.5 whitespace-pre"
            style={
              line.kind === "add" ? { backgroundColor: "var(--good-soft)", color: "var(--good)" } : line.kind === "remove" ? { backgroundColor: "var(--bad-soft)", color: "var(--bad)" } : undefined
            }
          >
            <span className="inline-block w-4 select-none">{line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}</span>
            {showHiddenChars(line.text)}
          </div>
        );
      })}
    </pre>
  );
}

function ActivityDetail({ activity, webLinksOnly }: { activity: c.Activity; webLinksOnly?: boolean }) {
  const kind = safeActivityKind(activity.kind);
  const inputObj = asObject(activity.input);
  const resultObj = asObject(activity.result);

  if (kind === "message") {
    const body =
      typeof activity.result === "string"
        ? activity.result
        : typeof activity.input === "string"
          ? activity.input
          : typeof resultObj?.text === "string"
            ? resultObj.text
            : typeof inputObj?.text === "string"
              ? inputObj.text
              : asText(activity.result ?? activity.input);
    return <SafeMarkdown text={body || activity.title} webLinksOnly={webLinksOnly} />;
  }

  if (kind === "file_edit") {
    const path = typeof inputObj?.path === "string" ? inputObj.path : typeof inputObj?.file_path === "string" ? inputObj.file_path : undefined;
    const before =
      typeof inputObj?.old === "string" ? inputObj.old : typeof inputObj?.old_string === "string" ? inputObj.old_string : typeof inputObj?.before === "string" ? inputObj.before : undefined;
    const after = typeof inputObj?.new === "string" ? inputObj.new : typeof inputObj?.new_string === "string" ? inputObj.new_string : typeof inputObj?.after === "string" ? inputObj.after : undefined;
    return (
      <div className="space-y-2">
        {path ? (
          <div className="font-mono text-xs font-semibold break-all" style={{ color: "var(--muted)" }}>
            {showHiddenChars(path)}
          </div>
        ) : null}
        {before !== undefined || after !== undefined ? (
          <DiffBlock before={before ?? ""} after={after ?? ""} />
        ) : (
          <pre className="font-mono text-xs p-2 rounded border overflow-x-auto whitespace-pre-wrap break-words" style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}>
            {showHiddenChars(asText(activity.input))}
          </pre>
        )}
        {activity.result !== undefined ? (
          <pre className="font-mono text-xs p-2 rounded border overflow-x-auto whitespace-pre-wrap break-words" style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}>
            {showHiddenChars(asText(activity.result))}
          </pre>
        ) : null}
      </div>
    );
  }

  if (kind === "command") {
    const cmd = typeof inputObj?.command === "string" ? inputObj.command : typeof activity.input === "string" ? activity.input : undefined;
    const stdout = typeof resultObj?.stdout === "string" ? resultObj.stdout : undefined;
    const stderr = typeof resultObj?.stderr === "string" ? resultObj.stderr : undefined;
    const exitCode = typeof resultObj?.exitCode === "number" ? resultObj.exitCode : undefined;
    return (
      <div className="space-y-2">
        {cmd ? (
          <pre className="font-mono text-xs p-2 rounded border overflow-x-auto whitespace-pre-wrap break-words font-semibold" style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}>
            $ {showHiddenChars(cmd)}
          </pre>
        ) : null}
        {stdout !== undefined || stderr !== undefined ? (
          <div className="space-y-1">
            {stdout ? (
              <pre className="font-mono text-xs p-2 rounded border overflow-x-auto whitespace-pre-wrap break-words" style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}>
                {showHiddenChars(stdout)}
              </pre>
            ) : null}
            {stderr ? (
              <pre
                className="font-mono text-xs p-2 rounded border overflow-x-auto whitespace-pre-wrap break-words"
                style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)", color: "var(--bad)" }}
              >
                {showHiddenChars(stderr)}
              </pre>
            ) : null}
            {exitCode !== undefined ? (
              <p className="text-xs font-mono" style={{ color: exitCode === 0 ? "var(--good)" : "var(--bad)" }}>
                Exit code {exitCode}
              </p>
            ) : null}
          </div>
        ) : activity.result !== undefined ? (
          <pre className="font-mono text-xs p-2 rounded border overflow-x-auto whitespace-pre-wrap break-words" style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}>
            {showHiddenChars(asText(activity.result))}
          </pre>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {activity.input !== undefined ? (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wide mb-1" style={{ color: "var(--muted)" }}>
            Input
          </div>
          <pre className="font-mono text-xs p-2 rounded border overflow-x-auto whitespace-pre-wrap break-words" style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}>
            {showHiddenChars(asText(activity.input))}
          </pre>
        </div>
      ) : null}
      {activity.result !== undefined ? (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wide mb-1" style={{ color: "var(--muted)" }}>
            Result
          </div>
          <pre className="font-mono text-xs p-2 rounded border overflow-x-auto whitespace-pre-wrap break-words" style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}>
            {showHiddenChars(asText(activity.result))}
          </pre>
        </div>
      ) : null}
      {activity.input === undefined && activity.result === undefined ? (
        <p className="text-xs" style={{ color: "var(--muted)" }}>
          No details recorded.
        </p>
      ) : null}
    </div>
  );
}

function ActivityRow({ activity, depth, open, toggle, webLinksOnly }: { activity: c.Activity; depth: number; open: boolean; toggle(): void; webLinksOnly?: boolean }) {
  const kind = safeActivityKind(activity.kind);
  const status = statusStyle(activity.status);
  const paddingLeft = 12 + depth * 18;
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        className="w-full min-h-[44px] px-3 flex items-center gap-2 text-left cursor-pointer hover:opacity-90"
        style={{ paddingLeft, backgroundColor: open ? "var(--surface)" : "transparent" }}
        onClick={toggle}
      >
        <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded border shrink-0" style={{ borderColor: "var(--line)", backgroundColor: "var(--surface)", color: "var(--muted)" }}>
          {KIND_LABELS[kind]}
        </span>
        <span className="text-sm truncate flex-1 min-w-0">{showHiddenChars(activity.title || KIND_LABELS[kind])}</span>
        <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded-full border shrink-0" style={{ backgroundColor: status.bg, color: status.color, borderColor: status.border }}>
          {status.label}
        </span>
        <span className="text-[11px] tabular-nums shrink-0" style={{ color: "var(--muted)" }}>
          {formatItemTime(activity)}
        </span>
      </button>
      {open ? (
        <div className="px-3 pb-3 pt-1" style={{ paddingLeft, backgroundColor: "var(--surface)" }}>
          <ActivityDetail activity={activity} webLinksOnly={webLinksOnly} />
        </div>
      ) : null}
    </>
  );
}

function formatItemTime(activity: c.Activity): string {
  if (activity.end !== undefined) return formatDuration(activity.begin, activity.end);
  return new Date(activity.begin).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function ActivityPanel({ client, device, step }: { client: Client; device: Device; step: api.StepView }) {
  const attempt = step.attempt;
  if (!attempt) {
    return (
      <div className="card p-6 text-center text-sm" style={{ color: "var(--muted)" }}>
        This agent step has not started yet.
      </div>
    );
  }
  return <ActivityPanelInner key={attempt} client={client} device={device} attempt={attempt} step={step} />;
}

function ActivityPanelInner({ client, device, attempt, step }: { client: Client; device: Device; attempt: c.AttemptId; step: api.StepView }) {
  const { screen, state } = useScreen(() => openActivity(client, device, attempt), [client, device, attempt]);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(460);
  const [measuredHeights, setMeasuredHeights] = useState<Map<string, number>>(() => new Map());
  const containerRef = useRef<HTMLDivElement>(null);

  const items = state?.items ?? [];
  const totalCount = state?.total ?? 0;
  const follow = state?.follow ?? true;

  // Build prefix-sum offsets from measured heights so 5000+ rows touch cleanly with no holes.
  const { offsets, totalHeight } = useMemo(() => {
    const offs = new Array<number>(items.length);
    let y = 0;
    for (let i = 0; i < items.length; i++) {
      offs[i] = y;
      const entry = items[i];
      if (!entry) continue;
      const key = `${entry.activity.id}:${entry.open ? "open" : "closed"}`;
      const h = measuredHeights.get(key) ?? ROW_HEIGHT;
      y += h;
    }
    return { offsets: offs, totalHeight: y };
  }, [items, measuredHeights]);

  const measureRow = (key: string, el: HTMLDivElement | null) => {
    if (!el) return;
    const h = Math.ceil(el.getBoundingClientRect().height);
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
    const ro = new ResizeObserver(() => {
      update();
      setMeasuredHeights((prev) => (prev.size > 0 ? new Map() : prev));
    });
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

  const startIndex = items.length > 0 ? findStartIndex(scrollTop) : 0;
  let endIndex = startIndex;
  const maxBottom = scrollTop + viewHeight + OVERSCAN * ROW_HEIGHT;
  while (endIndex < items.length && (offsets[endIndex] ?? 0) <= maxBottom) endIndex++;
  const visible = items.slice(startIndex, endIndex);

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
          <button type="button" className="btn text-xs min-h-[44px] sm:min-h-[32px] px-2.5" aria-pressed={follow} onClick={() => screen?.setFollow(!follow)}>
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
              onChange={(e) => screen?.show(e.target.value ? [safeActivityKind(e.target.value)] : undefined)}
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
            style={state?.errorsOnly ? { backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)", color: "var(--bad)" } : undefined}
            onClick={() => screen?.errorsOnly(!(state?.errorsOnly ?? false))}
          >
            Errors only
          </button>
        </div>
      </div>

      {state?.problems && state.problems.length > 0 ? (
        <div role="alert" className="px-3 py-2 text-xs border-b" style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)", color: "var(--bad)" }}>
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
          <div style={{ height: totalHeight, position: "relative" }}>
            {visible.map((entry, offsetIdx) => {
              const index = startIndex + offsetIdx;
              const top = offsets[index] ?? 0;
              const rowKey = `${entry.activity.id}:${entry.open ? "open" : "closed"}`;
              return (
                <div
                  key={entry.activity.id}
                  data-activity-row={entry.activity.id}
                  ref={(el) => measureRow(rowKey, el)}
                  style={{ position: "absolute", top, left: 0, right: 0, borderBottom: "1px solid var(--line)" }}
                >
                  <ActivityRow activity={entry.activity} depth={entry.depth} open={entry.open} toggle={() => screen?.toggle(entry.activity.id)} />
                </div>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}

export function ChatActivity({ items }: { items: c.Activity[] }) {
  const [opened, setOpened] = useState<string[]>([]);
  return (
    <details className="card min-w-0 text-sm">
      <summary className="p-2 cursor-pointer">Activity ({items.length})</summary>
      {buildTree(items).map(({ activity, depth }) => {
        const open = opened.includes(activity.id);
        return (
          <div key={activity.id} className="border-t border-[var(--line)] min-w-0">
            <ActivityRow activity={activity} depth={depth} open={open} webLinksOnly toggle={() => setOpened(open ? opened.filter((id) => id !== activity.id) : [...opened, activity.id])} />
          </div>
        );
      })}
    </details>
  );
}
