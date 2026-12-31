import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { PageShell, ProblemsList } from "./components";

export function RecoveryPage({ client, onHome }: { client: Client; onHome: () => void }) {
  const [password, setPassword] = useState("");
  const [typed, setTyped] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [problems, setProblems] = useState<c.Problem[]>([]);
  const make = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblems([]);
    try {
      const result = await client.call("system.recovery_make", { password });
      if (result.ok) {
        setKey(result.value.key);
        setTyped("");
        setConfirmed(false);
      } else setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblems([]);
    try {
      const result = await client.call("system.recovery_confirm", { password, key: typed });
      if (result.ok) {
        setKey("");
        setTyped("");
        setPassword("");
        setConfirmed(true);
      } else setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  };

  const saveFile = () => {
    const url = URL.createObjectURL(new Blob([`${key}\n`], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "runvo-recovery-key.txt";
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <span className="font-semibold">Recovery key</span>
        </>
      }
      right={
        <button type="button" className="btn text-sm min-h-11" onClick={onHome}>
          Projects
        </button>
      }
    >
      <div className="flex flex-col gap-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Recovery key</h1>
          <Link className="underline text-sm self-start" to="/backups">
            Backups
          </Link>
          <p className="text-sm mt-1" style={{ color: "var(--muted)" }}>
            Keep this key somewhere safe. It is shown once and opens your secrets after a restore.
          </p>
        </div>
        <ProblemsList problems={problems} />
        {confirmed ? (
          <p role="status" className="text-sm">
            Recovery key saved.
          </p>
        ) : null}
        <form className="card p-4 flex flex-col gap-3" onSubmit={(event) => void make(event)}>
          <label htmlFor="recovery-password">Your password</label>
          <input
            id="recovery-password"
            className="input min-h-11"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          <button type="submit" className="btn btn-primary min-h-11 self-start" disabled={busy}>
            Make a new recovery key
          </button>
        </form>
        {key ? (
          <section aria-label="New recovery key" className="card p-4 flex flex-col gap-3">
            <p className="font-semibold">Save this key now. It will not be shown again.</p>
            <textarea
              aria-label="Recovery key shown once"
              className="input font-mono min-h-40 w-full break-all"
              rows={8}
              readOnly
              value={key}
              onFocus={(event) => event.currentTarget.select()}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn min-h-11"
                onClick={() => void navigator.clipboard.writeText(key)}
              >
                Copy
              </button>
              <button type="button" className="btn min-h-11" onClick={saveFile}>
                Save as text file
              </button>
              <button type="button" className="btn min-h-11" onClick={() => window.print()}>
                Print
              </button>
            </div>
            <form onSubmit={(event) => void confirm(event)} className="flex flex-col gap-3">
              <label htmlFor="recovery-typed">Type the key again to confirm</label>
              <textarea
                id="recovery-typed"
                className="input"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                autoComplete="off"
                required
              />
              <button type="submit" className="btn btn-primary min-h-11 self-start" disabled={busy}>
                Confirm key
              </button>
            </form>
          </section>
        ) : null}
      </div>
    </PageShell>
  );
}
