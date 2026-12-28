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
