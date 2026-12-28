import { z } from "zod";
import type { LoginId } from "./base";

export const toolName = z.literal("gh");
export type ToolName = z.infer<typeof toolName>;
export const toolReference = z.union([z.string(), z.strictObject({ use: z.string(), login: z.string().min(1) })]);
export type ToolReference = z.infer<typeof toolReference>;
export type ToolLoginRef = { tool: ToolName; id: LoginId; name: string; account?: string; accountId?: string };
