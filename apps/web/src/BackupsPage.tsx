import type { BackupSettings, BackupView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { Problem } from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { useWatch } from "./useScreen";

const MB = 1_000_000;

const size = (bytes: number) =>
  bytes < MB
    ? `${new Intl.NumberFormat().format(bytes)} bytes`
    : `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(bytes / MB)} MB`;

const time = (at: number, timeZone: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone }).format(
    at,
  );

const restore = (name: string) => `./setup --from './${name.replaceAll("'", "'\\''")}'`;

export function BackupsPage({ client, onHome }: { client: Client; onHome: () => void }) {
  const view = useWatch(() => client.watch("system.backups", {}), [client]);
  return (
    <PageShell onHome={onHome} breadcrumbs={<span>/ Backups</span>}>
      <div className="max-w-3xl space-y-4">
        <h1 className="text-2xl font-bold">Backups</h1>
        {view.is === "loading" ? (
          <p role="status">Loading backups…</p>
        ) : view.is === "failed" ? (
          <ProblemsList problems={view.problems} />
        ) : (
          <BackupDetails client={client} view={view.value} />
        )}
      </div>
    </PageShell>
  );
}

function BackupDetails({ client, view }: { client: Client; view: BackupView }) {
  const [draft, setDraft] = useState<Partial<BackupSettings>>({});
  const [seenSettings, setSeenSettings] = useState(JSON.stringify(view.settings));
  const settings = JSON.stringify(view.settings);
  if (seenSettings !== settings) {
    setSeenSettings(settings);
    setDraft({});
  }
  const { frequency, hour, timeZone: zone, limitBytes } = { ...view.settings, ...draft };
  const limit = limitBytes / MB;
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [message, setMessage] = useState("");
  async function change(action: "system.backup_settings" | "system.backup_now") {
    if (busy || view.running) return;
    setProblems([]);
    setMessage("");
    setBusy(true);
    if (action === "system.backup_now") setMessage("Making a backup…");
    try {
      const result =
        action === "system.backup_settings"
          ? await client.call(action, {
              frequency,
              hour,
              timeZone: zone,
              limitBytes: Math.round(limit * MB),
            })
          : await client.call(action, {});
      if (!result.ok) setProblems(result.problems);
      setMessage(result.ok && action === "system.backup_settings" ? "Backup settings saved." : "");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {view.standby && (
        <p>
          This restored copy will make automatic backups after you{" "}
          <Link className="underline" to="/go-live">
            go live
          </Link>
          .
        </p>
      )}
      {view.recoveryRequired && (
        <div className="card p-4 space-y-2">
          <p>Automatic backups need a confirmed recovery key.</p>
          <Link className="btn inline-flex items-center min-h-11" to="/recovery-key">
            Recovery key
          </Link>
        </div>
      )}
      {view.problem && <p role="alert">{view.problem}</p>}
      <ProblemsList problems={problems} />
      <p role="status">
        {message ||
          (view.running
            ? "Making a backup…"
            : view.last
              ? `${time(view.last.at, view.settings.timeZone)}. ${view.last.text}`
              : "No backup attempt yet.")}
      </p>
      <form
        className="card p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void change("system.backup_settings");
        }}
      >
        <fieldset disabled={view.standby} className="grid gap-3 grid-cols-1 sm:grid-cols-2">
          <legend className="font-semibold mb-2">Automatic backups</legend>
          <label className="grid gap-1 min-w-0">
            Frequency
            <select
              className="input min-h-11"
              value={frequency}
              onChange={(event) =>
                setDraft({ ...draft, frequency: event.target.value as BackupSettings["frequency"] })
              }
            >
              <option value="off">Off</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly on Monday</option>
            </select>
          </label>
          <label className="grid gap-1 min-w-0">
            Hour
            <select
              className="input min-h-11"
              value={hour}
              onChange={(event) => setDraft({ ...draft, hour: Number(event.target.value) })}
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option value={h} key={String(h)}>
                  {String(h).padStart(2, "0")}:00
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 min-w-0">
            Time zone
            <input
              className="input min-h-11"
              list="backup-time-zones"
              value={zone}
              onChange={(event) => setDraft({ ...draft, timeZone: event.target.value })}
              required
            />
            <datalist id="backup-time-zones">
              {Array.from(
                new Set([
                  "UTC",
                  Intl.DateTimeFormat().resolvedOptions().timeZone,
                  ...Intl.supportedValuesOf("timeZone"),
                ]),
              ).map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </label>
          <label className="grid gap-1 min-w-0">
            Automatic backup limit (MB)
            <input
              type="number"
              className="input min-h-11"
              min="0.000001"
              step="any"
              value={Number.isNaN(limit) ? "" : limit}
              onChange={(event) =>
                setDraft({ ...draft, limitBytes: event.target.valueAsNumber * MB })
              }
              required
            />
          </label>
          <button
            className="btn min-h-11 justify-self-start"
            type="submit"
            aria-disabled={busy || view.running}
          >
            Save settings
          </button>
        </fieldset>
      </form>
      <button
        type="button"
        className="btn btn-primary min-h-11"
        disabled={busy || view.running}
        onClick={() => void change("system.backup_now")}
      >
        Back up now
      </button>
      <section className="space-y-3" aria-labelledby="backup-files">
        <h2 id="backup-files" className="font-bold">
          Backup files
        </h2>
        <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <div>
            <dt>All files in the folder</dt>
            <dd className="font-semibold">{size(view.totalBytes)}</dd>
          </div>
          <div>
            <dt>Automatic backups</dt>
            <dd className="font-semibold">{size(view.automaticBytes)}</dd>
          </div>
          <div>
            <dt>Disk space free</dt>
            <dd className="font-semibold">
              {view.freeBytes === undefined ? "Unknown" : size(view.freeBytes)}
            </dd>
          </div>
        </dl>
        <p className="text-sm">
          Copy the file to the new computer, then run the command in a fresh Runvo folder beside the
          file.
        </p>
        {view.files.length ? (
          <ul className="space-y-2 list-none p-0">
            {view.files.map((file) => (
              <BackupRow key={file.name} file={file} zone={view.settings.timeZone} />
            ))}
          </ul>
        ) : (
          <p>No backup files yet.</p>
        )}
      </section>
    </>
  );
}

function BackupRow({ file, zone }: { file: BackupView["files"][number]; zone: string }) {
  const command = restore(file.name);
  const [copied, setCopied] = useState(false);
  const source = {
    automatic: "Automatic · Runvo",
    manual: file.name.startsWith("runvo-backup-manual-")
      ? "By hand · Back up now"
      : "By hand · ./backup",
    update: "By hand · ./update",
    other: "Source unknown",
  }[file.source];
  return (
    <li className="card p-3 space-y-2 min-w-0">
      <p className="font-semibold break-all">{showHiddenChars(file.name)}</p>
      <p className="text-sm">
        {time(file.at, zone)} · {size(file.size)} · {source} ·{" "}
        {file.sealed === undefined ? "Seal unknown" : file.sealed ? "Sealed" : "Unsealed"}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 flex-1 basis-48 min-w-0 text-sm">
          Restore command
          <input
            readOnly
            className="input min-h-11 min-w-0 font-mono text-xs"
            value={command}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
        <button
          type="button"
          className="btn min-h-11"
          onClick={() =>
            void navigator.clipboard.writeText(command).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          Copy command
        </button>
      </div>
      {copied && (
        <p role="status" className="text-sm">
          Copied.
        </p>
      )}
    </li>
  );
}
