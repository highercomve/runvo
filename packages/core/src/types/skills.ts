import { z } from "zod";

/** An upload carries only regular file contents and their relative paths. */
export const skillFile = z.strictObject({ path: z.string(), text: z.string() });
export type SkillFile = z.infer<typeof skillFile>;
export type SkillContent = { name: string; description: string; files: SkillFile[] };

export type SkillInfo = Pick<SkillContent, "name" | "description"> & {
  id: string;
  on: boolean;
  revision: string;
};

export type Skill = SkillInfo & { files: SkillFile[] };
