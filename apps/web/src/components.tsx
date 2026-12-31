import type * as api from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import {
  type Drawing,
  scheduleAt,
  showHiddenChars,
  summarizeGroup,
  type TimerApi,
  words,
} from "@runvo/screens";
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useWatch } from "./useScreen";

export const browserTimers: TimerApi = {
  now: () => Date.now(),
  later: (ms, work) => {
    const id = setTimeout(work, ms);
    return () => clearTimeout(id);
  },
};

export type PauseBannerInfo = { since?: c.Time; until?: c.Time; note?: string };
export type StoppingInfo = { left: number; done: boolean; unclear?: number };

export const PauseContext = createContext<{
  paused?: PauseBannerInfo;
  stopping?: StoppingInfo;
  locked?: string;
  standby?: { backupAt?: c.Time; originals: string[]; recoveryMissing?: boolean };
  onOpenGoLive?: () => void;
  openChatCards?: number;
  onOpenChat?: () => void;
  onOpenInbox?: () => void;
  openAsks?: number;
  onOpenAgents?: () => void;
  problems?: string[];
  pauseError?: string;
  onResume?: () => void;
  onDismissPauseError?: () => void;
}>({});

export function localTime(ms: c.Time, locales: string[] = []) {
  const date = new Date(ms);
  const time = date.toLocaleTimeString(locales, { hour: "2-digit", minute: "2-digit" });
  return { date, time, sameDay: date.toDateString() === new Date().toDateString() };
}

export function formatPauseTime(ms: c.Time): string {
  const { date, time, sameDay } = localTime(ms);
  if (sameDay) return time;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

export function formatPauseText(
  paused?: PauseBannerInfo,
  stopping?: StoppingInfo,
  label = "Paused",
): string | undefined {
  if (!paused && !stopping) return undefined;
  const unclear = stopping?.unclear ?? 0;
  const unclearText =
    unclear > 0
      ? `${unclear} ${unclear === 1 ? "step is" : "steps are"} unclear, see the run`
      : undefined;
  let head = stopping ? (stopping.done ? "Stopped" : `Stopping… ${stopping.left} left`) : label;
  if (unclearText) head = `${head} (${unclearText})`;
  const details: string[] = [];
  if (paused?.since !== undefined) details.push(`since ${formatPauseTime(paused.since)}`);
  if (paused?.until !== undefined) details.push(`until ${formatPauseTime(paused.until)}`);
  const base = details.length > 0 ? `${head} (${details.join(", ")})` : head;
  return paused?.note ? `${base}: ${showHiddenChars(paused.note)}` : base;
}

/**
 * Shared banner shown on a project's pages (project, pipeline, run) while that project itself is
 * paused.
 */
export function ProjectPauseBanner({
  client,
  projectId,
}: {
  client: Client;
  projectId: c.ProjectId;
}) {
  const [refreshKey, setRefreshKey] = useState(0);
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const projects = useWatch(() => client.watch("project.list", {}), [client, refreshKey]);
  const project =
    projects.is === "ready" ? projects.value.find((entry) => entry.id === projectId) : undefined;
  const rawPause = project?.pause;
  const until = rawPause?.until;
  const expired = until !== undefined && Date.now() >= until;
  const projectPause = rawPause && !expired ? rawPause : undefined;

  useEffect(() => {
    if (until === undefined || expired) return;
    return scheduleAt(until, () => setRefreshKey((k) => k + 1), browserTimers);
  }, [until, expired]);

  const text = projectPause
    ? `${formatPauseText(projectPause, undefined, "This project is paused")}. Its schedules wait.`
    : undefined;
  if (!text) return null;

  const onGoOn = async () => {
    if (resuming) return;
    setError(undefined);
    setResuming(true);
    try {
      const result = await client.call("system.pause", { project: projectId, on: false });
      if (!result.ok) setError(result.problems[0]?.text ?? "Could not go on.");
    } finally {
      setResuming(false);
    }
  };

  return (
    <div
      role="status"
      className="rounded-lg border px-4 py-3 text-sm font-medium space-y-1.5"
      style={{
        backgroundColor: "var(--asks-soft)",
        borderColor: "var(--asks)",
        color: "var(--asks-ink)",
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-words">{text}</span>
        <button
          type="button"
          className="btn text-xs py-1 px-2.5 min-h-[44px] sm:min-h-[32px] shrink-0"
          disabled={resuming}
          onClick={() => void onGoOn()}
        >
          Go on
        </button>
      </div>
      {error ? (
        <div role="alert" className="text-xs font-semibold" style={{ color: "var(--bad)" }}>
          {showHiddenChars(error)}
        </div>
      ) : null}
    </div>
  );
}

export const toneStyles: Record<
  "quiet" | "busy" | "good" | "bad" | "asks",
  { bg: string; color: string; border: string }
> = {
  quiet: { bg: "var(--quiet-soft)", color: "var(--quiet)", border: "var(--line)" },
  busy: { bg: "var(--busy-soft)", color: "var(--busy)", border: "var(--busy)" },
  good: { bg: "var(--good-soft)", color: "var(--good)", border: "var(--good)" },
  bad: { bg: "var(--bad-soft)", color: "var(--bad)", border: "var(--bad)" },
  asks: { bg: "var(--asks-soft)", color: "var(--asks-ink)", border: "var(--asks)" },
};

export function Badge({ tone, children }: { tone: keyof typeof toneStyles; children: ReactNode }) {
  const style = toneStyles[tone];
  return (
    <span
      className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs 2xl:text-sm font-semibold whitespace-nowrap border"
      style={{ backgroundColor: style.bg, color: style.color, borderColor: style.border }}
    >
      {children}
    </span>
  );
}

export function StateBadge({
  state,
}: {
  state: api.StepView["state"] | c.RunState | "couldnt_check";
}) {
  const { tone, label } = words.state(state);
  return <Badge tone={tone}>{label}</Badge>;
}

/** Whether what the page shows is still news. */
export function LiveSign({ state }: { state: "connecting" | "connected" | "offline" }) {
  const color =
    state === "connected" ? "var(--good)" : state === "offline" ? "var(--bad)" : "var(--asks-ink)";
  return (
    <span
      data-connection={state}
      className="inline-flex items-center gap-1.5 text-sm font-medium"
      style={{ color }}
    >
      <span
        aria-hidden="true"
        className="inline-block w-2 h-2 rounded-full"
        style={{ backgroundColor: color }}
      />
      {state === "connected" ? "Live" : state === "offline" ? "Offline" : "Connecting"}
    </span>
  );
}

export function ProblemsList({
  problems,
  title = "Problems",
}: {
  problems: c.Problem[];
  title?: string;
}) {
  if (problems.length === 0) return null;
  return (
    <div
      role="alert"
      className="rounded-lg border p-3 text-sm"
      style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)", color: "var(--bad)" }}
    >
      <div className="font-semibold mb-1">{title}</div>
      <ul className="list-disc pl-5 space-y-1">
        {problems.map((p) => (
          <li
            key={`${p.code}-${p.at?.line ?? ""}-${p.at?.step ?? ""}-${p.at?.field ?? ""}-${p.text}`}
          >
            {p.at?.line !== undefined ? (
              <span className="font-mono mr-1">line {p.at.line}:</span>
            ) : null}
            {p.at?.step ? (
              <span className="font-semibold mr-1">{showHiddenChars(p.at.step)}</span>
            ) : null}
            {p.at?.field ? (
              <span className="font-mono mr-1">{showHiddenChars(p.at.field)}:</span>
            ) : null}
            {showHiddenChars(p.text)}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function BrandLogo({ height = 26 }: { height?: number }) {
  return (
    <span className="inline-flex items-center">
      <img src="/logo.svg" alt="Runvo" height={height} className="logo-light" style={{ height }} />
      <img
        src="/logo-dark.svg"
        alt="Runvo"
        height={height}
        className="logo-dark"
        style={{ height }}
      />
    </span>
  );
}

/**
 * True once something has lasted two seconds: a page that is only just connecting isn't offline.
 */
function useLasting(now: boolean): boolean {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!now) return setLasting(false);
    const timer = setTimeout(() => setLasting(true), 2000);
    return () => clearTimeout(timer);
  }, [now]);
  return now && lasting;
}

/** The name of a project; "Project" until it is known. */
export function ProjectName({ client, id }: { client: Client; id: c.ProjectId }) {
  const projects = useWatch(() => client.watch("project.list", {}), [client]);
  const project =
    projects.is === "ready" ? projects.value.find((entry) => entry.id === id) : undefined;
  return <>{project ? showHiddenChars(project.name) : "Project"}</>;
}

export function preparedDraft(): unknown {
  if (typeof window === "undefined") return;
  try {
    const draft = new URLSearchParams(window.location.search).get("draft");
    return draft ? JSON.parse(draft) : undefined;
  } catch {
    return;
  }
}

export function useTriggerTarget(items?: readonly { id: c.TriggerId }[]) {
  const target =
    typeof window === "undefined"
      ? undefined
      : items?.find(({ id }) => window.location.hash === `#trigger-${id}`)?.id;
  useEffect(() => {
    if (!target) return;
    const item = document.getElementById(`trigger-${target}`);
    item?.focus({ preventScroll: true });
    item?.scrollIntoView({ block: "start" });
  }, [target]);
}

export const SetupReturnContext = createContext<c.ProjectId | undefined>(undefined);

/**
 * `wide`: for pages with columns or a drawing. A page of text or forms stays narrow, so that its
 * lines can be read.
 */
export function PageShell({
  onHome,
  right,
  breadcrumbs,
  offline = false,
  wide = false,
  chat = false,
  children,
}: {
  onHome: () => void;
  right?: ReactNode;
  breadcrumbs?: ReactNode;
  offline?: boolean;
  wide?: boolean;
  chat?: boolean;
  children: ReactNode;
}) {
  const showOffline = useLasting(offline);
  const setupProject = useContext(SetupReturnContext);
  const pause = useContext(PauseContext);
  const pauseText = formatPauseText(pause.paused, pause.stopping);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const hasMenuItems = Boolean(pause.onOpenAgents || pause.onOpenChat || right);
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);
  return (
    <div className={chat ? "chat-shell flex flex-col" : "min-h-screen flex flex-col"}>
      <header
        className="sticky top-0 z-10 border-b"
        style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}
      >
        <div className="px-3 sm:px-4 lg:px-6 h-14 flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={onHome}
              className="flex items-center gap-2 rounded-md px-1 py-1 cursor-pointer hover:opacity-85 shrink-0 min-h-[44px]"
              aria-label="Runvo home"
            >
              <BrandLogo height={24} />
            </button>
            {breadcrumbs ? (
              <div
                className="text-sm truncate hidden sm:flex items-center gap-1.5"
                style={{ color: "var(--muted)" }}
              >
                <span>/</span>
                <button type="button" onClick={onHome} className="cursor-pointer hover:underline">
                  Overview
                </button>
                {breadcrumbs}
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {pause.onOpenInbox ? (
              <button
                type="button"
                className="btn text-sm min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-2.5 sm:px-3"
                onClick={pause.onOpenInbox}
              >
                <span>Inbox</span>
                {(pause.openAsks ?? 0) > 0 ? (
                  <span
                    className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-xs font-bold"
                    style={{ backgroundColor: "var(--asks)", color: "var(--on-asks)" }}
                  >
                    {pause.openAsks}
                  </span>
                ) : null}
              </button>
            ) : null}
            <div className="hidden sm:flex items-center gap-2">
              {pause.onOpenChat ? (
                <button
                  type="button"
                  className="btn text-sm min-h-[36px]"
                  onClick={pause.onOpenChat}
                >
                  Chat{pause.openChatCards ? ` (${pause.openChatCards})` : ""}
                </button>
              ) : null}
              {pause.onOpenAgents ? (
                <button
                  type="button"
                  className="btn text-sm min-h-[36px] inline-flex items-center"
                  onClick={pause.onOpenAgents}
                >
                  Agents
                </button>
              ) : null}
              {right}
            </div>
            {hasMenuItems ? (
              <div className="sm:hidden">
                <button
                  ref={menuButtonRef}
                  type="button"
                  className="btn text-sm min-h-[44px] min-w-[44px] px-2.5"
                  aria-label="Menu"
                  aria-controls="page-menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((open) => !open)}
                >
                  {menuOpen ? "Close" : "Menu"}
                </button>
              </div>
            ) : null}
          </div>
        </div>
        {menuOpen && hasMenuItems ? (
          <nav
            id="page-menu"
            aria-label="Page menu"
            className="sm:hidden border-t px-3 py-2.5 flex flex-wrap gap-2"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}
            onClick={(event) => {
              if (event.target instanceof Element && event.target.closest("button, a")) {
                setMenuOpen(false);
                menuButtonRef.current?.focus();
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setMenuOpen(false);
                menuButtonRef.current?.focus();
              }
            }}
          >
            {pause.onOpenChat ? (
              <button type="button" className="btn text-sm min-h-11" onClick={pause.onOpenChat}>
                Chat{pause.openChatCards ? ` (${pause.openChatCards})` : ""}
              </button>
            ) : null}
            {pause.onOpenAgents ? (
              <button
                type="button"
                className="btn text-sm min-h-[44px]"
                onClick={() => pause.onOpenAgents?.()}
              >
                Agents
              </button>
            ) : null}
            {right}
          </nav>
        ) : null}
        {showOffline ? (
          <div
            role="status"
            className="border-t px-4 py-1.5 text-xs font-semibold text-center"
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
            Offline. This may be out of date.
          </div>
        ) : null}
        {pause.standby ? (
          <div
            role="status"
            className="border-t px-4 py-2 text-sm font-medium"
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
            <div className="lg:px-2 flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words">
                This is a restored copy. Nothing runs until you go live.
              </span>
              {pause.onOpenGoLive ? (
                <button
                  type="button"
                  className="btn text-xs py-1 px-2.5 min-h-[44px] sm:min-h-[32px] shrink-0"
                  onClick={pause.onOpenGoLive}
                >
                  Go live
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {pause.locked ? (
          <div
            role="alert"
            className="border-t px-4 py-2 text-sm font-medium text-center"
            style={{
              backgroundColor: "var(--bad-soft)",
              borderColor: "var(--bad)",
              color: "var(--bad)",
            }}
          >
            Locked: {showHiddenChars(pause.locked)}
          </div>
        ) : null}
        {pause.problems?.map((problem) => (
          <div
            key={problem}
            role="alert"
            className="border-t px-4 py-2 text-sm font-medium text-center"
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
            {showHiddenChars(problem)}
          </div>
        ))}
        {pauseText ? (
          <div
            role="status"
            className="border-t px-4 py-2 text-sm font-medium space-y-1.5"
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
            <div className="lg:px-2 flex items-center justify-between gap-2">
              <span className="min-w-0 break-words">{pauseText}</span>
              {pause.onResume ? (
                <button
                  type="button"
                  className="btn text-xs py-1 px-2.5 min-h-[44px] sm:min-h-[32px] shrink-0"
                  onClick={pause.onResume}
                >
                  Go on
                </button>
              ) : null}
            </div>
            {pause.pauseError ? (
              <div
                role="alert"
                className="lg:px-2 flex items-center justify-between gap-2 text-xs font-semibold"
                style={{ color: "var(--bad)" }}
              >
                <span className="min-w-0 break-words">{showHiddenChars(pause.pauseError)}</span>
                {pause.onDismissPauseError ? (
                  <button
                    type="button"
                    className="underline shrink-0 cursor-pointer"
                    onClick={pause.onDismissPauseError}
                  >
                    Dismiss
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </header>
      <main
        className={
          chat ? "chat-main" : `flex-1 w-full px-4 lg:px-6 py-6 ${wide ? "" : "max-w-5xl mx-auto"}`
        }
      >
        {breadcrumbs ? (
          <button
            type="button"
            onClick={onHome}
            className="sm:hidden -mt-4 mb-1 text-sm underline min-h-11 cursor-pointer"
          >
            ‹ Overview
          </button>
        ) : null}
        {setupProject && (
          <a className="btn min-h-11 mb-4" href={`/projects/${setupProject}/setup`}>
            Back to project setup
          </a>
        )}
        {children}
      </main>
    </div>
  );
}

const barrierStyles: Record<
  "waiting" | "passed" | "blocked" | "unchecked" | "skipped",
  { bg: string; color: string; border: string }
> = {
  waiting: { bg: "var(--quiet-soft)", color: "var(--quiet)", border: "var(--line)" },
  passed: { bg: "var(--good-soft)", color: "var(--good)", border: "var(--good)" },
  blocked: { bg: "var(--bad-soft)", color: "var(--bad)", border: "var(--bad)" },
  unchecked: { bg: "var(--asks-soft)", color: "var(--asks-ink)", border: "var(--asks)" },
  skipped: { bg: "var(--quiet-soft)", color: "var(--muted)", border: "var(--line)" },
};

export const AskPill = ({ children }: { children: ReactNode }) => (
  <Badge tone="asks">{children}</Badge>
);

/** Allows long underscore-separated identifiers to wrap cleanly on underscore boundaries. */
export function breakableName(text: string): ReactNode {
  const parts = text.split("_");
  if (parts.length <= 1) return text;
  let offset = 0;
  return parts.map((part) => {
    const start = offset;
    offset += part.length + 1;
    return (
      <Fragment key={`${start}-${part}`}>
        {start > 0 ? (
          <>
            _<wbr />
          </>
        ) : null}
        {part}
      </Fragment>
    );
  });
}

/** Asks until the check of the code is over. Offline it goes on asking. */
export function useStartChecking(client: Client, onStarted: (runId: c.RunId) => void) {
  const [checkingId, setCheckingId] = useState<string | undefined>(undefined);
  const [pendingId, setPendingId] = useState<string | undefined>(undefined);
  const [offline, setOffline] = useState(false);
  const [reason, setReason] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!checkingId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const answer = await client.call("start.get", { id: checkingId });
      if (!active) return;
      const lost = !answer.ok && answer.problems[0]?.code === "unavailable";
      setOffline(lost);
      if (lost || (answer.ok && answer.value.state === "checking")) {
        setReason(answer.ok ? answer.value.reason : undefined);
        timer = setTimeout(() => void poll(), 1000);
        return;
      }
      setCheckingId(undefined);
      setPendingId(undefined);
      setReason(undefined);
      if (!answer.ok) setError(answer.problems[0]?.text ?? "Could not check the code.");
      else if (answer.value.run) onStarted(answer.value.run);
      else setError(answer.value.problem ?? "Could not start this run.");
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [client, checkingId, onStarted]);

  return {
    checking: checkingId !== undefined,
    waitingStopped: pendingId !== undefined && checkingId === undefined,
    offline,
    reason,
    error,
    start(id: string) {
      setError(undefined);
      setOffline(false);
      setPendingId(id);
      setCheckingId(id);
    },
    stop() {
      setCheckingId(undefined);
      setOffline(false);
    },
    lookAgain() {
      if (pendingId) setCheckingId(pendingId);
    },
    clearError() {
      setError(undefined);
    },
  };
}

export function CheckingBanner({
  checking,
  offline,
  reason,
  waitingStopped,
  error,
  action,
  onStop,
  onRetry,
}: {
  checking: boolean;
  offline: boolean;
  reason?: string;
  waitingStopped?: boolean;
  error?: string;
  action?: ReactNode;
  onStop: () => void;
  onRetry: () => void;
}) {
  return (
    <>
      {checking ? (
        <div
          role="status"
          className="rounded-lg border px-3 py-2 text-sm font-semibold flex flex-wrap items-center justify-between gap-2"
          style={{
            backgroundColor: offline ? "var(--asks-soft)" : "var(--busy-soft)",
            borderColor: offline ? "var(--asks)" : "var(--busy)",
            color: offline ? "var(--asks-ink)" : "var(--busy)",
          }}
        >
          <span>
            {offline
              ? "Checking the code… Offline, still trying."
              : reason
                ? `Checking the code… ${showHiddenChars(reason)}`
                : "Checking the code…"}
          </span>
          <button type="button" className="btn text-xs py-1 px-2.5" onClick={onStop}>
            Stop waiting
          </button>
        </div>
      ) : null}
      {waitingStopped ? (
        <div
          role="status"
          className="rounded-lg border px-3 py-2 text-sm"
          style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)" }}
        >
          Runvo keeps checking. The run may still start.
        </div>
      ) : null}
      {error ? (
        <div
          role="alert"
          className="rounded-lg border px-3 py-2.5 text-sm flex flex-wrap items-center justify-between gap-2"
          style={{
            backgroundColor: "var(--bad-soft)",
            borderColor: "var(--bad)",
            color: "var(--bad)",
          }}
        >
          <span className="font-medium break-words min-w-0">{showHiddenChars(error)}</span>
          <div className="flex flex-wrap gap-2 shrink-0">
            {action}
            <button type="button" className="btn text-xs py-1 px-2.5 shrink-0" onClick={onRetry}>
              Try again
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}

function StepCard({
  step,
  couldntCheck,
  selected,
  interactive,
  continuedAnyway,
  canContinueAnyway,
  compact,
  onPick,
}: {
  step: Drawing["rows"][number]["steps"][number];
  couldntCheck?: true;
  selected: boolean;
  interactive: boolean;
  continuedAnyway: boolean;
  canContinueAnyway: boolean;
  compact: boolean;
  onPick?: (name: c.StepName) => void;
}) {
  const inner = (
    <>
      <div className={compact ? "min-w-0 w-full" : "min-w-0 flex-[1_1_9rem]"}>
        <div
          className={`font-semibold text-sm leading-snug ${compact ? "break-words" : "truncate"}`}
        >
          {compact ? breakableName(showHiddenChars(step.title)) : showHiddenChars(step.title)}
        </div>
        <div className="text-xs" style={{ color: "var(--muted)" }}>
          {step.type}
        </div>
      </div>
      <div
        className={`flex flex-wrap items-center gap-1.5 ${compact ? "max-w-full [&>span]:whitespace-normal" : "shrink-0"}`}
      >
        {step.state ? <StateBadge state={couldntCheck ? "couldnt_check" : step.state} /> : null}
        {continuedAnyway ? <AskPill>Continued anyway</AskPill> : null}
        {canContinueAnyway && !continuedAnyway ? <AskPill>Action needed</AskPill> : null}
      </div>
    </>
  );

  const layoutClass = compact
    ? "card p-2.5 text-left flex flex-col items-start gap-2 w-full min-w-0"
    : "card p-3 text-left flex flex-wrap items-center justify-between gap-2 w-full min-w-0";
  const selectedStyle = selected
    ? { borderColor: "var(--brand)", boxShadow: "0 0 0 2px var(--brand-soft)" }
    : undefined;

  if (interactive && onPick) {
    return (
      <button
        type="button"
        aria-pressed={selected}
        onClick={() => onPick(step.name)}
        className={`${layoutClass} cursor-pointer`}
        style={selectedStyle}
      >
        {inner}
      </button>
    );
  }
  return (
    <div className={layoutClass} style={selectedStyle}>
      {inner}
    </div>
  );
}

/** Shared read-only pipeline drawing used on both the pipeline YAML page and the live run page. */
export function DrawingView({
  drawing,
  run,
  picked,
  onPick,
}: {
  drawing: Drawing;
  run?: api.RunView;
  picked?: c.StepName;
  onPick?: (name: c.StepName) => void;
}) {
  const interactive = Boolean(onPick);
  const stepMap = new Map<c.StepName, api.StepView>();
  if (run) {
    for (const s of run.steps) stepMap.set(s.name, s);
  }
  const continueSet = new Set<c.StepName>();
  if (run) {
    for (const b of run.buttons) {
      if (b.name === "continue_anyway" && b.step) continueSet.add(b.step);
    }
  }

  return (
    <div className="space-y-0">
      {drawing.rows.map((row, rowIndex) => {
        if (row.note)
          return (
            <p key={row.repairOf} className="ml-3 py-1.5 text-xs" style={{ color: "var(--muted)" }}>
              {row.note}
            </p>
          );
        const isGroup = Boolean(row.group) || row.steps.length > 1;
        const summary =
          isGroup && run
            ? summarizeGroup(
                row.steps.map((s) => s.name),
                stepMap,
                run.compiled,
                row.group ? run.groups?.[row.group] : undefined,
              )
            : undefined;
        const groupCols =
          row.steps.length >= 3 ? "grid-cols-2 md:grid-cols-2 xl:grid-cols-2" : "grid-cols-2";

        return (
          <div
            key={row.group ?? row.steps[0]?.name ?? `row-${rowIndex}`}
            className={row.repairOf ? "ml-3 border-l pl-2" : undefined}
            style={row.repairOf ? { borderColor: "var(--line)" } : undefined}
          >
            {rowIndex > 0 ? (
              <div className="flex justify-center py-1" aria-hidden="true">
                <div className="w-px h-3" style={{ backgroundColor: "var(--line)" }} />
              </div>
            ) : null}

            {isGroup ? (
              <div
                className="rounded-xl border p-2.5 space-y-2"
                style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5 px-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span
                      className="text-xs font-bold tracking-wide break-words"
                      style={{ color: "var(--muted)" }}
                    >
                      {row.title ?? showHiddenChars(row.group ?? "parallel")}
                    </span>
                    <span
                      className="text-[11px] px-1.5 py-0.5 rounded border"
                      style={{
                        borderColor: "var(--line)",
                        color: "var(--muted)",
                        backgroundColor: "var(--surface)",
                      }}
                    >
                      parallel · {row.steps.length}
                    </span>
                    {summary?.failFast ? (
                      <span
                        className="text-[11px] px-1.5 py-0.5 rounded border"
                        style={{
                          borderColor: "var(--asks)",
                          color: "var(--asks-ink)",
                          backgroundColor: "var(--asks-soft)",
                        }}
                      >
                        fail fast
                      </span>
                    ) : null}
                  </div>
                  {summary ? (
                    <StateBadge state={summary.couldntCheck ? "couldnt_check" : summary.state} />
                  ) : null}
                </div>

                <div className={`grid gap-2 ${groupCols}`}>
                  {row.steps.map((step) => {
                    const stepView = stepMap.get(step.name);
                    return (
                      <StepCard
                        key={step.name}
                        step={step}
                        couldntCheck={stepView?.couldntCheck}
                        selected={step.name === picked}
                        interactive={interactive}
                        continuedAnyway={Boolean(stepView?.continuedAnyway)}
                        canContinueAnyway={continueSet.has(step.name)}
                        compact
                        onPick={onPick}
                      />
                    );
                  })}
                </div>

                <div
                  className="rounded-lg border border-dashed px-2.5 py-1.5 text-xs flex flex-wrap items-center gap-1.5"
                  style={
                    summary
                      ? {
                          backgroundColor: barrierStyles[summary.barrier].bg,
                          color: barrierStyles[summary.barrier].color,
                          borderColor: barrierStyles[summary.barrier].border,
                        }
                      : {
                          backgroundColor: "var(--surface)",
                          color: "var(--muted)",
                          borderColor: "var(--line)",
                        }
                  }
                >
                  <span>
                    {summary ? summary.barrierText : "Next step waits for all steps above"}
                  </span>
                </div>
              </div>
            ) : (
              <>
                {row.title ? (
                  <p className="text-xs font-bold pb-1" style={{ color: "var(--muted)" }}>
                    {row.title}
                  </p>
                ) : null}
                {row.steps.map((step) => {
                  const stepView = stepMap.get(step.name);
                  return (
                    <StepCard
                      key={step.name}
                      step={step}
                      couldntCheck={stepView?.couldntCheck}
                      selected={step.name === picked}
                      interactive={interactive}
                      continuedAnyway={Boolean(stepView?.continuedAnyway)}
                      canContinueAnyway={continueSet.has(step.name)}
                      compact={false}
                      onPick={onPick}
                    />
                  );
                })}
              </>
            )}
            {row.steps.map(({ name }) => {
              const why = stepMap.get(name)?.fix?.why;
              return why ? (
                <p
                  key={name}
                  className="px-2 pt-1 text-xs break-words"
                  style={{ color: "var(--muted)" }}
                >
                  {showHiddenChars(why)}
                </p>
              ) : null;
            })}
          </div>
        );
      })}
    </div>
  );
}

export function ConfirmBox({
  text,
  label,
  disabled,
  sendAgainChoice,
  onConfirm,
  onCancel,
}: {
  text: string;
  label: string;
  disabled?: boolean;
  sendAgainChoice?: boolean;
  onConfirm: (sendAgain?: boolean) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const descId = useId();
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest" });
    ref.current?.focus();
  }, []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alertdialog"
      aria-label="Confirm action"
      aria-describedby={descId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !disabled) onCancel();
      }}
      className="rounded-lg border p-4 space-y-3"
      style={{
        backgroundColor: "var(--asks-soft)",
        borderColor: "var(--asks)",
        color: "var(--asks-ink)",
      }}
    >
      <p id={descId} className="text-sm font-semibold break-words">
        {showHiddenChars(text)}
      </p>
      <div className="flex flex-wrap gap-2">
        {sendAgainChoice ? (
          <>
            <button
              type="button"
              className="btn btn-primary min-h-[44px]"
              disabled={disabled}
              onClick={() => onConfirm(true)}
            >
              Send my answer again
            </button>
            <button
              type="button"
              className="btn min-h-[44px]"
              disabled={disabled}
              onClick={() => onConfirm(false)}
            >
              Go on without it
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary max-w-full break-words min-h-[44px]"
            disabled={disabled}
            onClick={() => onConfirm()}
          >
            <span className="min-w-0 break-words">Confirm: {breakableName(label)}</span>
          </button>
        )}
        <button type="button" className="btn min-h-[44px]" disabled={disabled} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
