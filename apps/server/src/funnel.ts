import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";

export function funnel(
  path: string | undefined,
  hostname: string | undefined,
  changed: () => void,
) {
  let peers = new Set<string>();
  let validUntil = 0;
  function address() {
    if (!path || (hostname && (Date.now() >= validUntil || !peers.size))) return undefined;
    try {
      const url = readFileSync(path, "utf8").trim();
      return /^https:\/\/runvo-hooks(?:-\d+)?\.[a-z\d.-]+\.ts\.net$/.test(url) ? url : undefined;
    } catch {
      return undefined;
    }
  }
  let lastAddress = address();
  let looking = false;
  function announceAddress() {
    const current = address();
    if (current === lastAddress) return;
    lastAddress = current;
    changed();
  }

  function refresh() {
    if (hostname && !looking) {
      looking = true;
      void lookup(hostname, { all: true })
        .then(
          (addresses) => {
            peers = new Set(addresses.map(({ address }) => address));
            validUntil = Date.now() + 10_000;
          },
          () => {
            // Keep the last answer through a brief lookup failure.
          },
        )
        .finally(() => {
          looking = false;
          announceAddress();
        });
    }
    announceAddress();
  }
  if (hostname || path) {
    refresh();
    setInterval(refresh, 3_000).unref();
  }
  return {
    address,
    // Only the hooks listener consults this peer list.
    peer: (address: string) =>
      Date.now() < validUntil && peers.has(address.replace(/^::ffff:/, "")),
  };
}
