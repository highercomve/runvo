import type { Device } from "@runvo/screens";
import { browserNotifications } from "./push";

const remember: Device["remember"] = {
  get(name) {
    try {
      return localStorage.getItem(name) ?? undefined;
    } catch {
      return undefined;
    }
  },
  set(name, value) {
    try {
      localStorage.setItem(name, value);
    } catch {
      // Ignore storage errors (private browsing or quota).
    }
  },
};

const DESKTOP = "desktop";
/** The desktop app opens its first page with `?desktop=<its version>`. Kept while the window is open, and taken out of the address. */
export function desktopApp(): string | undefined {
  const url = new URL(location.href);
  const given = url.searchParams.get(DESKTOP);
  if (given !== null) {
    url.searchParams.delete(DESKTOP);
    history.replaceState(history.state, "", url);
  }
  const version = given && /^\d[\w.+-]{0,40}$/.test(given) ? given : undefined;
  try {
    if (version) sessionStorage.setItem(DESKTOP, version);
    return version ?? sessionStorage.getItem(DESKTOP) ?? undefined;
  } catch {
    return version;
  }
}

export const browserDevice: Device = {
  openLink(url) {
    window.open(url, "_blank", "noopener,noreferrer");
  },
  async saveFile(name, data) {
    const parts: BlobPart[] = [];
    for await (const chunk of data) parts.push(new Uint8Array(chunk));
    const url = URL.createObjectURL(new Blob(parts));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    URL.revokeObjectURL(url);
  },
  async copy(text) {
    await navigator.clipboard.writeText(text);
  },
  remember,
  push: browserNotifications(remember),
};
