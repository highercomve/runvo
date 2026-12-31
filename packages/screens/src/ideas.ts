import type { InputRule, MemoryText } from "@runvo/core";
import { buildInitialValues } from "./pipeline";

export function ideaInputValues(rules: Record<string, InputRule>, idea: MemoryText) {
  const matches: Record<string, string> = {
    idea: idea.body,
    task: idea.body,
    title: idea.title,
    text: idea.body,
  };
  const supplied = Object.fromEntries(
    Object.entries(rules).flatMap(([name, rule]) =>
      rule.type === "string" && Object.hasOwn(matches, name.toLowerCase())
        ? [[name, matches[name.toLowerCase()] ?? ""]]
        : [],
    ),
  );
  return buildInitialValues(rules, supplied);
}
