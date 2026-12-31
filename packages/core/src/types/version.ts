// Which version runs, as `./setup` and `./update` stamp it into the images (docker/stamp.sh).
import { z } from "zod";

export const build = z.object({
  version: z.string().min(1),
  /** Without these the program runs from a folder that git doesn't know. */
  commit: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  date: z.iso
    .datetime({ offset: true })
    .refine((date) => Number.isFinite(Date.parse(date)))
    .optional(),
  /** How many commits after the tag of this version. Missing if git doesn't know that tag. */
  after: z.int().min(0).optional(),
  modified: z.literal(true).optional(),
});

export type Build = z.infer<typeof build>;

export const runningBuild = build.extend({ updatedAt: z.int().min(0).max(8.64e15).optional() });
export type RunningBuild = z.infer<typeof runningBuild>;
/** A part that was asked: its version, or the reason why nobody knows it. */
export type Told = { version: string } | { unknown: string };

export const shortCommit = (commit: string): string => commit.slice(0, 7);

/** "0.1.0" only for the tagged commit itself. */
export function versionText({ version, commit, after }: Build): string {
  if (after === 0) return version;
  if (after) return `${version}, ${after} ${after === 1 ? "commit" : "commits"} later`;
  return `${version}, commit ${commit ? shortCommit(commit) : "unknown"}`;
}
