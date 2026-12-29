import type { ModelChoice, ModelChoiceStatus, ModelLevels, ModelPick, Time, UsageWindow } from "../types";

const family = (name: string) =>
  `-${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}-`;

export function usageForModel<T extends Pick<UsageWindow, "counts" | "resetsAt">>(windows: T[], model: string, now: Time): T[] {
  return windows.filter(({ counts, resetsAt }) => (counts === "all" || counts.some((scope) => family(model).includes(family(scope)))) && (resetsAt === undefined || resetsAt > now));
}

export function pickModel(levels: ModelLevels, status: ReadonlyMap<string, ModelChoiceStatus>, now: Time, limit: number, otherMaker?: string): ModelPick {
  const explanations: string[] = [];
  const answer: ModelPick = { reasons: [], explanations };
  for (const level of levels) {
    const available: { choice: ModelChoice; used: number; index: number }[] = [];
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
        explanations.push(`${label}: ${excluded}, left out.`);
        continue;
      }
      const windows = usageForModel(state?.windows ?? [], model, now);
      const fullest = windows.reduce((used, window) => Math.max(used, window.used), -Infinity);
      if (fullest >= limit) {
        answer.reasons.push(`${label}: ${fullest}% used, left out`);
        explanations.push(`${label}: ${fullest}% used. Left out because it reached the ${limit}% usage limit.`);
        answer.quota = true;
        for (const { used, resetsAt } of windows) {
          if (used >= limit && resetsAt !== undefined && resetsAt < (answer.retryAt ?? Infinity)) answer.retryAt = resetsAt;
        }
        continue;
      }
      const usage = `${label}: ${fullest === -Infinity ? "usage unknown" : `${fullest}% used`}`;
      available.push({ choice, used: fullest === -Infinity ? 101 : fullest, index: explanations.length });
      answer.reasons.push(usage);
      explanations.push(usage);
    }
    if (answer.choice) {
      for (const { index } of available) explanations[index] += ". Left out because a higher level had an available choice.";
      continue;
    }
    const best = available.reduce<(typeof available)[number] | undefined>((best, item) => (item.used < (best?.used ?? Infinity) ? item : best), undefined);
    if (!best) continue;
    answer.choice = best.choice;
    for (const item of available) {
      if (item === best) {
        const why =
          available.length === 1
            ? "it was the only available choice in the best available level"
            : available.some((peer) => peer !== best && peer.used === best.used)
              ? "it came first among the best choices at this level"
              : "it had the most known quota left at the best available level";
        explanations[item.index] += `. Picked because ${why}.`;
      } else {
        const why = item.used === best.used ? "the chosen model came first at this level" : item.used === 101 ? "the chosen model had known quota left" : "the chosen model had more quota left";
        explanations[item.index] += `. Left out because ${why}.`;
      }
    }
  }
  if (answer.choice) {
    delete answer.quota;
    delete answer.retryAt;
  }
  return answer;
}
