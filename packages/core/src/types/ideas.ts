import { z } from "zod";
import type { RunId, Time } from "./base";
import type { Memory } from "./memories";
import type { RunState } from "./runs";

export const ideaVerdict = z.enum(["yes", "no", "not_sure"]);

export type IdeaAnswer = {
  id: string;
  version: number;
  verdict: z.infer<typeof ideaVerdict>;
  sentence: string;
  at: Time;
};

export const ideaDays = z.union([z.literal(7), z.literal(14), z.literal(30)]);

export type IdeaNumbers = {
  runs: number;
  succeeded: number;
  medianMs: number | null;
  neededPerson: number;
};

export type IdeaRun = {
  id: RunId;
  state?: RunState;
  removed: boolean;
  changes: { url: string; merged: boolean; published?: string }[];
};

export type Idea = Memory & {
  column: "suggested" | "approved" | "building" | "done" | "rejected";
  doneAt?: Time;
  runs: IdeaRun[];
};
