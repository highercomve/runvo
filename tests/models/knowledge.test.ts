import { expect, test } from "bun:test";
import {
  KNOWLEDGE_REVIEW_AGE,
  type KnowledgeState,
  knowledgeAged,
  knowledgeSuggestion,
  knowledgeVisible,
  memoryMove,
} from "@runvo/core";
import { type K, model } from "../../plan/model/knowledge.model";
import { entry, replay } from "./replay";

const stored: Record<K, KnowledgeState | undefined> = {
  unknown: undefined,
  found: undefined,
  inInbox: "suggested",
  approved: "in_use",
  "stillTrue?": "still_true",
  rejected: "rejected",
  retired: "retired",
};

test("knowledge follows the model from review through owner decisions, use, and expiry", () => {
  const replayed = replay(model(3, 6), (from, move) => {
    const index = Number(move.name.match(/\b[12]\b/)?.[0]) - 1;
    const before = entry(from.topics, index);
    const after = entry(move.to.topics, index);
    const row = stored[before.state];
    expect(knowledgeSuggestion(before.state === "rejected")).toBe(
      before.state === "rejected" ? undefined : "suggested",
    );
    expect(row && knowledgeVisible(row)).toBe(
      row === undefined ? undefined : before.state === "approved",
    );
    let result = row;
    if (move.name.includes("looks right")) result = knowledgeSuggestion(false);
    if (row && move.name.startsWith("OWNER: approve")) result = memoryMove(row, "approve");
    if (row && move.name.startsWith("OWNER: reject")) result = memoryMove(row, "reject");
    if (row && /^OWNER: (remove|no longer true)/.test(move.name))
      result = memoryMove(row, "retire");
    if (row && move.name.startsWith("OWNER: still true")) result = memoryMove(row, "still_true");
    if (row && move.name.startsWith("time:")) {
      expect(knowledgeAged(row, true, 1, KNOWLEDGE_REVIEW_AGE)).toBe(false);
      expect(knowledgeAged(row, false, 1, KNOWLEDGE_REVIEW_AGE + 1)).toBe(false);
      if (knowledgeAged(row, true, 1, KNOWLEDGE_REVIEW_AGE + 1)) result = memoryMove(row, "expire");
    }
    expect(result).toBe(stored[after.state]);
  });
  expect(replayed.moves).toBeGreaterThan(100);
});
