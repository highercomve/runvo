import type { StandbyView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { PageShell, ProblemsList } from "./components";

export function GoLivePage({ client, onHome }: { client: Client; onHome: () => void }) {
  const [view, setView] = useState<
    | { is: "loading" }
    | { is: "failed"; problems: c.Problem[] }
    | { is: "ready"; value: StandbyView }
  >({ is: "loading" });
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [problems, setProblems] = useState<c.Problem[]>([]);
  const [done, setDone] = useState<{ claimed: string } | undefined>(undefined);

  const load = useCallback(async () => {
    const result = await client.call("system.standby", {});
    if (result.ok) setView({ is: "ready", value: result.value });
    else setView({ is: "failed", problems: result.problems });
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!confirmed || submitting) return;
    setSubmitting(true);
    setProblems([]);
    try {
      const result = await client.call("system.go_live", { confirmOriginalOff: true });
      if (!result.ok) {
        setProblems(result.problems);
        return;
      }
      setDone({ claimed: result.value.claimed });
      await load();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <PageShell onHome={onHome} breadcrumbs={<span>/ Go live</span>}>
      <div className="flex flex-col gap-4 max-w-2xl">
        <h1 className="text-xl font-bold">Go live</h1>
        <Link className="underline text-sm self-start" to="/backups">
          Backups
        </Link>
        {done ? (
          <div
            role="status"
            className="rounded-lg border px-4 py-3 text-sm flex flex-col gap-2"
            style={{
              backgroundColor: "var(--good-soft)",
              borderColor: "var(--good)",
              color: "var(--good)",
            }}
          >
            <p className="font-semibold">This installation is live.</p>
            <p>Schedules now continue from now. Live claim: {showHiddenChars(done.claimed)}.</p>
            <div>
              <button type="button" className="btn min-h-[44px] sm:min-h-[36px]" onClick={onHome}>
                Back to overview
              </button>
            </div>
          </div>
        ) : null}

        {view.is === "loading" ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading standby details...
          </p>
        ) : view.is === "failed" ? (
          <ProblemsList problems={view.problems} />
        ) : !view.value.standby ? (
          <div className="card p-4 flex flex-col gap-2">
            <p className="text-sm font-medium">This installation is already live.</p>
            <div>
              <button type="button" className="btn min-h-[44px] sm:min-h-[36px]" onClick={onHome}>
                Back to overview
              </button>
            </div>
          </div>
        ) : (
          <>
            <div
              role="status"
              className="rounded-lg border px-4 py-3 text-sm flex flex-col gap-1"
              style={{
                backgroundColor: "var(--asks-soft)",
                borderColor: "var(--asks)",
                color: "var(--asks-ink)",
              }}
            >
              <p className="font-semibold">This is a restored copy.</p>
              <p>
                Nothing runs until you go live.
                {view.value.backupAt !== undefined
                  ? ` Backup from ${new Date(view.value.backupAt).toLocaleString()}.`
                  : ""}
              </p>
              <p>Sign in to the main agent again on the Agents page to continue chatting.</p>
              {view.value.recoveryMissing ? (
                <p className="font-medium">
                  Restored without the recovery key. Secrets and connections must be entered again.
                </p>
              ) : null}
            </div>

            <section
              className="card p-4 flex flex-col gap-2"
              aria-labelledby="missed-schedules-heading"
            >
              <h2 id="missed-schedules-heading" className="text-base font-semibold">
                Missed schedules ({view.value.missedSchedules.length})
              </h2>
              {view.value.missedSchedules.length === 0 ? (
                <p className="text-sm" style={{ color: "var(--muted)" }}>
                  No schedules were missed since the backup.
                </p>
              ) : (
                <ul className="list-none p-0 flex flex-col gap-2">
                  {view.value.missedSchedules.map((sched) => (
                    <li
                      key={sched.id}
                      className="text-sm flex flex-wrap justify-between gap-2 border-b pb-2 last:border-b-0 last:pb-0"
                      style={{ borderColor: "var(--line)" }}
                    >
                      <span className="font-medium break-words">
                        {sched.name ? showHiddenChars(sched.name) : showHiddenChars(sched.id)}
                      </span>
                      <span style={{ color: "var(--muted)" }}>
                        Missed {new Date(sched.nextAt).toLocaleString()}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs" style={{ color: "var(--muted)" }}>
                Missed schedules will not run automatically.
              </p>
            </section>

            <section className="card p-4 flex flex-col gap-2" aria-labelledby="off-items-heading">
              <h2 id="off-items-heading" className="text-base font-semibold">
                Switched off ({view.value.offSecrets.length + view.value.offConnections.length})
              </h2>
              {view.value.offSecrets.length === 0 && view.value.offConnections.length === 0 ? (
                <p className="text-sm" style={{ color: "var(--muted)" }}>
                  No secrets or connections are switched off.
                </p>
              ) : (
                <ul className="list-none p-0 flex flex-col gap-2">
                  {view.value.offSecrets.map((s) => (
                    <li key={`s-${s.id}`} className="text-sm flex flex-wrap justify-between gap-2">
                      <span>Secret: {showHiddenChars(s.name)}</span>
                      <span style={{ color: "var(--muted)" }}>
                        {s.problem ? showHiddenChars(s.problem) : "Off"}
                      </span>
                    </li>
                  ))}
                  {view.value.offConnections.map((conn) => (
                    <li
                      key={`c-${conn.id}`}
                      className="text-sm flex flex-wrap justify-between gap-2"
                    >
                      <span>Connection: {showHiddenChars(conn.name)}</span>
                      <span style={{ color: "var(--muted)" }}>
                        {conn.problem ? showHiddenChars(conn.problem) : "Off"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <form onSubmit={(e) => void onSubmit(e)} className="card p-4 flex flex-col gap-3">
              {problems.length > 0 ? <ProblemsList problems={problems} /> : null}
              <label className="flex items-start gap-3 text-sm min-h-[44px] cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                  className="mt-1 h-5 w-5 shrink-0"
                  aria-label="I confirm that the original installation is off for good"
                />
                <span>I confirm that the original installation is off for good.</span>
              </label>
              <div>
                <button
                  type="submit"
                  className="btn btn-primary min-h-[44px] px-5"
                  disabled={!confirmed || submitting}
                >
                  {submitting ? "Going live..." : "Go live"}
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </PageShell>
  );
}
