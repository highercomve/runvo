import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type FormEvent, useState } from "react";
import { BrandLogo, ProblemsList } from "./components";

export function SignInPage({ client, needsSetUp = false }: { client: Client; needsSetUp?: boolean }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<c.Problem[]>([]);

  const submitSignIn = async (event: FormEvent) => {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setProblems([]);
    try {
      const result = await client.session.signIn({ password });
      if (!result.ok) setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  };

  const submitSetUp = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (password.length < 12) {
      setProblems([{ code: "invalid", text: "Password must be at least 12 characters." }]);
      return;
    }
    setBusy(true);
    setProblems([]);
    try {
      const result = await client.call("person.set_up", { code: code.trim(), name: name.trim(), password });
      if (!result.ok) {
        setProblems(result.problems);
        return;
      }
      const signInResult = await client.session.signIn({ password });
      if (!signInResult.ok) setProblems(signInResult.problems);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="min-h-screen flex items-center justify-center p-4">
      <div className="card w-full max-w-sm p-6 space-y-5">
        <div className="flex flex-col items-center gap-2 text-center">
          <BrandLogo height={34} />
          <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
            {needsSetUp ? "Set up your owner account to get started." : "Sign in to manage your pipelines and runs."}
          </p>
        </div>

        {needsSetUp ? (
          <form onSubmit={submitSetUp} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="setup-code" className="block text-sm font-semibold">
                Setup code
              </label>
              <input
                id="setup-code"
                type="text"
                className="input"
                autoComplete="one-time-code"
                placeholder="From the server log"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                disabled={busy}
                required
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="setup-name" className="block text-sm font-semibold">
                Your name
              </label>
              <input id="setup-name" type="text" className="input" autoComplete="name" placeholder="Sam" value={name} onChange={(e) => setName(e.target.value)} disabled={busy} required />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="setup-password" className="block text-sm font-semibold">
                Password (at least 12 characters)
              </label>
              <input
                id="setup-password"
                type="password"
                className="input"
                autoComplete="new-password"
                minLength={12}
                placeholder="Choose a strong password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
                required
              />
            </div>
            <ProblemsList problems={problems} title="Could not finish setup" />
            <button type="submit" className="btn btn-primary w-full" disabled={busy || !code.trim() || !name.trim() || password.length < 12}>
              {busy ? "Setting up..." : "Create owner account"}
            </button>
          </form>
        ) : (
          <form onSubmit={submitSignIn} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="signin-password" className="block text-sm font-semibold">
                Password
              </label>
              <input
                id="signin-password"
                type="password"
                className="input"
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
              />
            </div>
            <ProblemsList problems={problems} title="Could not sign in" />
            <button type="submit" className="btn btn-primary w-full" disabled={busy || !password}>
              {busy ? "Signing in..." : "Sign in"}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
