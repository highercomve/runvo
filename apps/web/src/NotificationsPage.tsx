import type { Client } from "@runvo/client";
import {
  type Problem,
  type ProjectId,
  type Result,
  type TelegramNotice,
  type TelegramPreferences,
  telegramNotices,
} from "@runvo/core";
import { type Device, showHiddenChars } from "@runvo/screens";
import { type FormEvent, useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { Notifications } from "./Notifications";
import { useWatch } from "./useScreen";

const labels: Record<TelegramNotice, string> = {
  failed: "Run failed",
  couldnt_check: "Run couldn’t check",
  unclear: "Run stopped as unclear",
  waiting: "Waiting for you",
  succeeded: "Run succeeded",
};

export function NotificationsPage({
  client,
  device,
  onHome,
}: {
  client: Client;
  device: Device;
  onHome: () => void;
}) {
  const telegram = useWatch(() => client.watch("notification.telegram_status", {}), [client]);
  const projects = useWatch(() => client.watch("project.list", {}), [client]);
  const status = telegram.is === "ready" ? telegram.value : undefined;
  const [token, setToken] = useState("");
  const [draft, setDraft] = useState<TelegramPreferences>();
  const [pairing, setPairing] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [problems, setProblems] = useState<Problem[]>([]);
  const picked = draft ?? status;

  async function act<T>(work: () => Promise<Result<T>>, done: (reply: T) => void) {
    setBusy(true);
    setNote("");
    setProblems([]);
    try {
      const result = await work();
      if (result.ok) {
        done(result.value);
      } else setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!picked) return;
    const replacement = token.trim();
    void act(
      () =>
        client.call("notification.telegram_save", {
          projects: picked.projects,
          notices: picked.notices,
          protect: picked.protect,
          ...(replacement && { token: replacement }),
        }),
      () => {
        setDraft(undefined);
        setToken("");
        if (replacement) setPairing(undefined);
        setNote("Telegram settings saved.");
      },
    );
  }

  function change(patch: Partial<TelegramPreferences>) {
    if (picked)
      setDraft({
        projects: picked.projects,
        notices: picked.notices,
        protect: picked.protect,
        ...patch,
      });
  }

  function projectChanged(id: ProjectId, on: boolean) {
    if (!picked || picked.projects === "all") return;
    change({
      projects: on ? [...picked.projects, id] : picked.projects.filter((item) => item !== id),
    });
  }

  return (
    <PageShell onHome={onHome}>
      <div className="space-y-4">
        <h1 className="text-xl font-bold">Notifications</h1>
        <section className="card min-w-0 space-y-3 p-4" aria-labelledby="telegram-title">
          <h2 id="telegram-title" className="text-base font-semibold">
            Telegram
          </h2>
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            <li>
              In Telegram, open @BotFather and send <code>/newbot</code>.
            </li>
            <li>Follow the prompts, then paste the bot token here and save it.</li>
            <li>Get a pairing code and send it to your bot in a private chat.</li>
          </ol>
          {telegram.is === "failed" && <ProblemsList problems={telegram.problems} />}
          {status && picked && (
            <>
              <p>
                {status.development
                  ? "Telegram polling is off in development."
                  : status.standby
                    ? "Telegram is off while this server is on standby."
                    : status.on
                      ? "Telegram is on."
                      : "Telegram is off."}
              </p>
              {status.problem && <p role="alert">{status.problem}</p>}
              {status.delivery && <p role="status">{status.delivery}</p>}
              <form className="space-y-3" onSubmit={save}>
                <label className="block space-y-1">
                  <span className="block text-sm">
                    {status.saved ? "Replace bot token" : "Bot token"}
                  </span>
                  <input
                    className="input w-full min-w-0"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    disabled={busy}
                  />
                </label>
                <fieldset className="space-y-1" disabled={busy}>
                  <legend className="font-medium">Send a message when</legend>
                  {telegramNotices.map((kind) => (
                    <label key={kind} className="flex min-h-8 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={picked.notices.includes(kind)}
                        onChange={(event) =>
                          change({
                            notices: event.target.checked
                              ? [...picked.notices, kind]
                              : picked.notices.filter((notice) => notice !== kind),
                          })
                        }
                      />
                      {labels[kind]}
                    </label>
                  ))}
                </fieldset>
                <fieldset className="space-y-1" disabled={busy}>
                  <legend className="font-medium">Projects</legend>
                  <label className="flex min-h-8 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={picked.projects === "all"}
                      onChange={(event) => change({ projects: event.target.checked ? "all" : [] })}
                    />
                    All projects
                  </label>
                  {picked.projects !== "all" &&
                    projects.is === "ready" &&
                    projects.value.map(({ id, name }) => (
                      <label key={id} className="flex min-h-8 items-center gap-2 break-all">
                        <input
                          type="checkbox"
                          checked={picked.projects.includes(id)}
                          onChange={(event) => projectChanged(id, event.target.checked)}
                        />
                        {showHiddenChars(name)}
                      </label>
                    ))}
                </fieldset>
                <div>
                  <label className="flex min-h-8 items-center gap-2">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={picked.protect !== false}
                      onChange={(event) => change({ protect: event.target.checked })}
                    />
                    Protect messages
                  </label>
                  <p className="text-sm" style={{ color: "var(--muted)" }}>
                    Telegram then blocks screenshots, copying and forwarding. A change applies to
                    new messages.
                  </p>
                </div>
                <button
                  className="btn btn-primary min-h-11"
                  type="submit"
                  disabled={busy || (!token.trim() && !draft)}
                >
                  Save Telegram settings
                </button>
              </form>
              {status.saved && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={busy || status.standby}
                    onClick={() =>
                      void act(
                        () => client.call("notification.telegram_test", {}),
                        ({ name, sent }) =>
                          setNote(
                            sent
                              ? "Sent a test message to your Telegram."
                              : `${showHiddenChars(name)} works, but no account is linked yet, so nothing is sent.`,
                          ),
                      )
                    }
                  >
                    Test
                  </button>
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={busy || (!status.on && (status.standby || status.development))}
                    onClick={() =>
                      void act(
                        () => client.call("notification.telegram_switch", { on: !status.on }),
                        () => setPairing(undefined),
                      )
                    }
                  >
                    {status.on ? "Turn off Telegram" : "Turn on Telegram"}
                  </button>
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () => client.call("notification.telegram_remove", {}),
                        () => {
                          setToken("");
                          setPairing(undefined);
                        },
                      )
                    }
                  >
                    Remove bot
                  </button>
                </div>
              )}
              {status.account ? (
                <div className="space-y-2">
                  <p className="break-all">
                    Linked to {showHiddenChars(status.account.name)} (ID {status.account.id}).
                  </p>
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () => client.call("notification.telegram_unlink", {}),
                        () => setPairing(undefined),
                      )
                    }
                  >
                    Unlink
                  </button>
                </div>
              ) : status.on && !status.standby && !status.development ? (
                <div className="space-y-2">
                  <p role="alert">Your Telegram account isn't linked, so nothing is sent.</p>
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () => client.call("person.pair", { with: "telegram" }),
                        ({ code }) => setPairing(code),
                      )
                    }
                  >
                    {pairing ? "Get a new pairing code" : "Get pairing code"}
                  </button>
                  {pairing && (
                    <p role="status">
                      Send <code className="select-all">{pairing}</code> to your bot within 10
                      minutes.
                    </p>
                  )}
                </div>
              ) : null}
            </>
          )}
          {note && <p role="status">{note}</p>}
          <ProblemsList problems={problems} />
        </section>
        <Notifications client={client} device={device} />
      </div>
    </PageShell>
  );
}
