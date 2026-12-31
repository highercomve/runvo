import { z } from "zod";
import { parseRef } from "../pipeline/expr";
import { id, ok, refuse, value } from "../types";

export const runEndings = ["succeeded", "failed", "stopped", "unclear", "couldnt_check"] as const;
export type RunTriggerEnding = (typeof runEndings)[number];
const binding = z.union([value, z.strictObject({ from: z.string().max(250) })]);

export const runTrigger = z.strictObject({
  source: id<"pipeline">(),
  endings: z.array(z.enum(runEndings)).min(1).max(runEndings.length).default(["succeeded"]),
  inputs: z.record(z.string(), binding).default({}),
});

export function runInputRef(path: string) {
  if (path === "state") return ok({ kind: "state" as const });
  if (path === "id") return ok({ kind: "id" as const });
  const ref = parseRef(path);
  if (ref.ok && ref.value.kind !== "status") return ok(ref.value);
  return refuse(
    "invalid",
    "Use state, id, inputs.<name>, or steps.<id>.output with an optional field.",
  );
}

export function readRunTrigger(settings: Record<string, unknown>) {
  const read = runTrigger.safeParse(settings);
  if (!read.success)
    return refuse(
      "invalid",
      "Choose a source pipeline, at least one ending, and a value for each input mapping.",
    );
  for (const [name, mapping] of Object.entries(read.data.inputs)) {
    if (typeof mapping !== "object") continue;
    const ref = runInputRef(mapping.from);
    if (!ref.ok) return refuse("invalid", `Input "${name}". ${ref.problems[0]?.text}`);
  }
  return ok(read.data);
}
