export function runnerExtraLabels(value: string | undefined): Record<string, string> {
  const parsed: unknown = JSON.parse(value || "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("RUNVO_LABELS must be an object.");
  const labels: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (typeof entry !== "string") throw new Error("RUNVO_LABELS must contain text labels.");
    labels[key] = entry;
  }
  return labels;
}
