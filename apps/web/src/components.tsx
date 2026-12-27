import type * as api from "@runvo/api";
import type * as c from "@runvo/core";
import { words } from "@runvo/screens";
import { type ReactNode, useEffect, useState } from "react";

const toneStyles: Record<"quiet" | "busy" | "good" | "bad" | "asks", { bg: string; color: string; border: string }> = {
  quiet: { bg: "var(--quiet-soft)", color: "var(--quiet)", border: "var(--line)" },
  busy: { bg: "var(--busy-soft)", color: "var(--busy)", border: "var(--busy)" },
  good: { bg: "var(--good-soft)", color: "var(--good)", border: "var(--good)" },
  bad: { bg: "var(--bad-soft)", color: "var(--bad)", border: "var(--bad)" },
  asks: { bg: "var(--asks-soft)", color: "var(--asks-ink)", border: "var(--asks)" },
};

export function StateBadge({ state }: { state: api.StepView["state"] | c.RunState }) {
  const info = words.state(state);
  const style = toneStyles[info.tone];
  return (
    <span
      className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap border"
      style={{ backgroundColor: style.bg, color: style.color, borderColor: style.border }}
    >
      {info.label}
    </span>
  );
}

export function ProblemsList({ problems, title = "Problems" }: { problems: c.Problem[]; title?: string }) {
  if (problems.length === 0) return null;
  return (
    <div role="alert" className="rounded-lg border p-3 text-sm" style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)", color: "var(--bad)" }}>
      <div className="font-semibold mb-1">{title}</div>
      <ul className="list-disc pl-5 space-y-1">
        {problems.map((p) => (
          <li key={`${p.code}-${p.at?.line ?? ""}-${p.at?.step ?? ""}-${p.at?.field ?? ""}-${p.text}`}>
            {p.at?.line !== undefined ? <span className="font-mono mr-1">line {p.at.line}:</span> : null}
            {p.at?.step ? <span className="font-semibold mr-1">{p.at.step}</span> : null}
            {p.at?.field ? <span className="font-mono mr-1">{p.at.field}:</span> : null}
            {p.text}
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
      <img src="/logo-dark.svg" alt="Runvo" height={height} className="logo-dark" style={{ height }} />
    </span>
  );
}

/** True once something has lasted two seconds: a page that is only just connecting isn't offline. */
function useLasting(now: boolean): boolean {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!now) return setLasting(false);
    const timer = setTimeout(() => setLasting(true), 2000);
    return () => clearTimeout(timer);
  }, [now]);
  return now && lasting;
}

export function PageShell({ onHome, right, breadcrumbs, offline = false, children }: { onHome: () => void; right?: ReactNode; breadcrumbs?: ReactNode; offline?: boolean; children: ReactNode }) {
  const showOffline = useLasting(offline);
  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-10 border-b" style={{ backgroundColor: "var(--surface)", borderColor: "var(--line)" }}>
        <div className="max-w-5xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button type="button" onClick={onHome} className="flex items-center gap-2 rounded-md px-1 py-1 cursor-pointer hover:opacity-85 shrink-0" aria-label="Runvo home">
              <BrandLogo height={24} />
            </button>
            {breadcrumbs ? (
              <div className="text-sm truncate hidden sm:flex items-center gap-1.5" style={{ color: "var(--muted)" }}>
                {breadcrumbs}
              </div>
            ) : null}
          </div>
          {right ? <div className="flex items-center gap-2 shrink-0">{right}</div> : null}
        </div>
        {showOffline ? (
          <div role="status" className="border-t px-4 py-1.5 text-xs font-semibold text-center" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
            Offline. This may be out of date.
          </div>
        ) : null}
      </header>
      <main className="flex-1 w-full max-w-5xl mx-auto px-4 py-6">{children}</main>
    </div>
  );
}
