import { z } from "zod";
import type { LoginId } from "./base";

export const toolName = z.enum(["gh", "glab"]);
export type ToolName = z.infer<typeof toolName>;
export const toolReference = z.union([z.string(), z.strictObject({ use: z.string(), login: z.string().min(1) })]);
export type ToolReference = z.infer<typeof toolReference>;
export const WORKSPACE_LOGIN_WARNING = "Files inherited from another step can run commands with this login. Choose Works without files to keep those files out.";

export type ToolLoginRef = { tool: ToolName; id: LoginId; name: string; host?: string; account?: string; accountId?: string };

export type Footer = { template: string; comments: boolean; descriptions: boolean };
export type StepFooter = Omit<Footer, "template"> & { line: string };
