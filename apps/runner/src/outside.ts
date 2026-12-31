/**
 * The addresses the internet sees. Not set or "unknown": nobody knows yet, and steps with hosts are
 * refused. Empty: there is none.
 */
export function outsideAddresses(value = "unknown"): { outsideAddresses?: string[] } {
  if (value === "unknown") return {};
  return {
    outsideAddresses: value
      .split(",")
      .map((address) => address.trim())
      .filter(Boolean),
  };
}
