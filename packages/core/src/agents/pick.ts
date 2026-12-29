import type { ModelChoice, ModelChoiceStatus, ModelLevels, ModelPick, Time } from "../types";

const family = (name: string) =>
  `-${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}-`;

export function pickModel(levels: ModelLevels, status: ReadonlyMap<string, ModelChoiceStatus>, now: Time, limit: number, otherMaker?: string): ModelPick {
  const answer: ModelPick = { reasons: [] };
  for (const level of levels) {
    let best = Infinity;
    let winner: ModelChoice | undefined;
    for (const choice of level) {
      const { agent, model, effort } = choice;
      const state = status.get(agent);
      const label = `${state?.name ?? agent} (${[model, effort].filter(Boolean).join(", ")})`;
      const offered = state?.models?.find(({ id }) => id === model);
      const excluded =
        agent === otherMaker
          ? "made the earlier step"
          : !state
            ? "CLI unavailable"
            : (state.unavailable ?? (state.models && !offered ? "model unavailable" : effort && offered && !offered.efforts?.includes(effort) ? "effort unavailable" : undefined));
      if (excluded) {
        answer.reasons.push(`${label}: ${excluded}, left out`);
        continue;
      }
      const windows = (state?.windows ?? []).filter(
        ({ counts, resetsAt }) => (counts === "all" || counts.some((scope) => family(model).includes(family(scope)))) && (resetsAt === undefined || resetsAt > now),
      );
      const fullest = windows.reduce((used, window) => Math.max(used, window.used), -Infinity);
      if (fullest >= limit) {
        answer.reasons.push(`${label}: ${fullest}% used, left out`);
        answer.quota = true;
        for (const { used, resetsAt } of windows) {
          if (used >= limit && resetsAt !== undefined && resetsAt < (answer.retryAt ?? Infinity)) answer.retryAt = resetsAt;
        }
        continue;
      }
      answer.reasons.push(`${label}: ${fullest === -Infinity ? "usage unknown" : `${fullest}% used`}`);
      const rank = fullest === -Infinity ? 101 : fullest;
      if (best > rank) {
        best = rank;
        winner = choice;
      }
    }
    if (!answer.choice && winner) answer.choice = winner;
  }
  if (answer.choice) {
    delete answer.quota;
    delete answer.retryAt;
  }
  return answer;
}
