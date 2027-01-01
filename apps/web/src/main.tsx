import { makeClient } from "@runvo/client";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { browserDevice, desktopApp } from "./device";
import { webPlatform } from "./live-platform";
import "./styles.css";

// Before the router reads the address.
const device = { ...browserDevice, desktopApp: desktopApp() };
const client = makeClient(location.origin, webPlatform(device.desktopApp));

function Runvo() {
  const [updating, setUpdating] = useState(false);
  const [updated, setUpdated] = useState(false);
  useEffect(() => {
    let active = true;
    let wasUpdating = false;
    let round = 0;
    const check = async () => {
      if (document.hidden) return;
      const response = await fetch("/api/system.status?input=%7B%7D", {
        cache: "no-store",
        signal: AbortSignal.timeout(2500),
      }).catch(() => undefined);
      if (active && response) {
        const maintenance = response.headers.get("x-runvo-maintenance") === "1";
        const before = wasUpdating;
        wasUpdating = maintenance || (wasUpdating && !response.ok);
        if (before && !wasUpdating) setUpdated(true);
        setUpdating(wasUpdating);
        // An update without maintenance: the server hands out another page than this one.
        if (!wasUpdating && ++round % 20 === 0) {
          const page = await fetch("/", {
            cache: "no-store",
            signal: AbortSignal.timeout(2500),
          }).catch(() => undefined);
          const text = page?.ok ? await page.text().catch(() => "") : "";
          if (
            active &&
            text.includes("/assets/") &&
            !text.includes(new URL(import.meta.url).pathname)
          )
            setUpdated(true);
        }
      }
    };
    void check();
    const timer = setInterval(() => void check(), 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  return (
    <>
      {updating && (
        <main className="mx-auto max-w-xl p-6" role="status">
          <h1 className="text-xl font-semibold">Runvo is being updated.</h1>
          <p>You can leave this page open.</p>
        </main>
      )}
      {updated && !updating && (
        <div
          className="flex flex-wrap items-center gap-3 px-4 py-2 text-sm"
          role="status"
          style={{ backgroundColor: "var(--brand-soft)", color: "var(--ink)" }}
        >
          <span>Runvo was updated. Reload this page to use the new version.</span>
          <button type="button" className="btn min-h-11" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      )}
      <div hidden={updating}>
        <App client={client} device={device} />
      </div>
    </>
  );
}

const rootElement = document.getElementById("root");

if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <Runvo />
    </StrictMode>,
  );
}
