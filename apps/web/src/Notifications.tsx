import type { Client } from "@runvo/client";
import { type Device, openNotifications } from "@runvo/screens";
import { DesktopNotifications } from "./DesktopNotifications";
import { useScreen } from "./useScreen";

export function Notifications({ client, device }: { client: Client; device: Device }) {
  const desktop = window.runvoDesktopNotifications;
  return desktop ? (
    <DesktopNotifications client={client} bridge={desktop} />
  ) : (
    <BrowserNotifications client={client} device={device} />
  );
}

function BrowserNotifications({ client, device }: { client: Client; device: Device }) {
  const { screen, state } = useScreen(() => openNotifications(client, device), [client, device]);

  return (
    <section className="card p-4 space-y-2" aria-label="Notifications">
      <h2 className="text-base font-semibold">Notifications</h2>
      <p className="text-sm" style={{ color: "var(--muted)" }}>
        {state?.blocked ??
          (state?.enabled
            ? "On for this device."
            : state?.busy
              ? "Checking this device…"
              : "Off for this device.")}
      </p>
      <div className="flex flex-wrap gap-2">
        {!state?.enabled && (
          <button
            type="button"
            className="btn min-h-[44px]"
            disabled={!state || state.busy || Boolean(state.blocked)}
            onClick={() => void screen?.enable()}
          >
            Turn on
          </button>
        )}
        {state?.saved && (
          <button
            type="button"
            className="btn min-h-[44px]"
            disabled={state.busy}
            onClick={() => void screen?.disable()}
          >
            Turn off
          </button>
        )}
        {state?.enabled && (
          <button
            type="button"
            className="btn min-h-[44px]"
            disabled={state.busy}
            onClick={() => void screen?.testPush()}
          >
            Send a test
          </button>
        )}
      </div>
      {state?.notice && <p role="status">{state.notice}</p>}
      {state?.problem && <p role="alert">{state.problem}</p>}
    </section>
  );
}
