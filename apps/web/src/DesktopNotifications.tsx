import type { Client } from "@runvo/client";
import { type DesktopNotificationState, openDesktopNotifications } from "@runvo/screens";
import { useEffect } from "react";
import { useScreen } from "./useScreen";

type DesktopBridge = {
  state?: DesktopNotificationState;
  prepare(id: string): Promise<boolean>;
  wake(): void;
};

declare global {
  interface Window {
    runvoDesktopNotifications?: DesktopBridge;
  }
}

export function DesktopNotifications({
  client,
  bridge,
}: {
  client: Client;
  bridge: DesktopBridge;
}) {
  const { screen, state } = useScreen(
    () =>
      openDesktopNotifications(client, {
        now: () => bridge.state,
        changed(refresh) {
          window.addEventListener("runvo-desktop-notifications", refresh);
          return () => window.removeEventListener("runvo-desktop-notifications", refresh);
        },
        prepare: (id) => bridge.prepare(id),
        wake: () => bridge.wake(),
      }),
    [client, bridge],
  );

  useEffect(() => {
    if (!screen) return;
    const timer = setInterval(() => {
      if (!document.hidden) void screen.refresh();
    }, 20_000);
    window.addEventListener("focus", screen.refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", screen.refresh);
    };
  }, [screen]);

  return (
    <section className="card p-4 space-y-2" aria-label="Notifications">
      <h2 className="text-base font-semibold">Notifications</h2>
      <p className="text-sm" style={{ color: "var(--muted)" }}>
        {state?.text ?? "Checking this desktop…"}
      </p>
      {state?.confirm ? (
        <>
          <p>
            Allow Runvo to show notifications while its window is closed? This creates a read-only
            key for notifications. You can revoke it under Keys.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              className="btn min-h-[44px]"
              type="button"
              disabled={!state.canToggle}
              onClick={() => void screen?.allow()}
            >
              Allow notifications
            </button>
            <button className="btn min-h-[44px]" type="button" onClick={() => screen?.cancel()}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <button
          className="btn min-h-[44px]"
          type="button"
          disabled={!state?.canToggle}
          onClick={() => void screen?.choose()}
        >
          {state?.enabled ? "Turn off" : "Turn on"}
        </button>
      )}
      {state?.problem && <p role="alert">{state.problem}</p>}
    </section>
  );
}
