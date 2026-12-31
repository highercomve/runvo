import type { SetupEnding, SetupNotices } from "@runvo/api";
import type { ProjectId, RunTriggerEnding } from "@runvo/core";
import type { ReadTx, Tx } from "@runvo/ports";

const keyOf = (project: ProjectId, channel: keyof SetupNotices) =>
  `project_notifications:${project}:${channel}`;

export function projectNotices(
  tx: ReadTx,
  project: ProjectId,
  channel: keyof SetupNotices,
): SetupEnding[] | undefined {
  const saved = tx.table("settings").get(keyOf(project, channel));
  if (Array.isArray(saved?.value))
    return saved.value.filter(
      (value): value is SetupEnding =>
        value === "waiting" ||
        value === "failed" ||
        value === "succeeded" ||
        value === "unclear" ||
        value === "stopped",
    );
}

export function saveProjectNotices(
  tx: Tx,
  project: ProjectId,
  channel: keyof SetupNotices,
  endings: SetupEnding[],
) {
  const table = tx.table("settings");
  const id = keyOf(project, channel);
  const row = { id, value: [...new Set(endings)].sort() };
  const before = table.get(id);
  if (before) table.replace(before, row);
  else table.add(row);
}

/** Who wants to hear about failures also hears about checks that couldn't run. */
export function wantsEnding(
  chosen: readonly (RunTriggerEnding | "waiting")[],
  ending: RunTriggerEnding,
) {
  return chosen.includes(ending) || (ending === "couldnt_check" && chosen.includes("failed"));
}
