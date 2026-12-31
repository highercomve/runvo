import { modelChoice, type PipelineId, type TriggerId, telegramNotices } from "@runvo/core";
import { z } from "zod";

export const setupPipelines = ["build", "validate", "fix"] as const;
export type SetupPipeline = (typeof setupPipelines)[number];
export const setupEndings = [...telegramNotices, "stopped"] as const;
export type SetupEnding = (typeof setupEndings)[number];

const line = z
  .string()
  .max(250)
  .regex(/^[^\p{Cc}]*$/u);

const command = z
  .string()
  .max(16000)
  .refine((value) => !value.includes("\0"));

export const setupCheckLimit = 12;

const checks = z
  .array(
    z.strictObject({
      name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
      command: command.min(1),
      image: line.min(1).optional(),
      memory: line.min(1).optional(),
      readOnly: z.boolean().optional(),
    }),
  )
  .max(setupCheckLimit);

export const setupRepository = line.min(1);
const buildReviewer = modelChoice.extend({ model: modelChoice.shape.model.optional() });

export const setupChoices = z.strictObject({
  repository: setupRepository.optional(),
  connection: line.min(1).optional(),
  credentials: z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("secret"),
        name: z.string().regex(/^[A-Z][A-Z_0-9]{0,99}$/),
      }),
      z.strictObject({ kind: z.literal("login"), name: line.min(1).optional() }),
    ])
    .optional(),
  modelList: line.min(1).optional(),
  baseBranch: line.min(1).optional(),
  branchPrefix: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/)
    .optional(),
  image: line.min(1).optional(),
  install: command.optional(),
  installFiles: z.array(line.min(1)).max(40).optional(),
  checks: checks.optional(),
  validationChecks: checks.optional(),
  buildReviewers: z.tuple([buildReviewer, buildReviewer, buildReviewer]).optional(),
  validationReviewers: z.tuple([modelChoice, modelChoice]).nullable().optional(),
  protectedPaths: z.array(line.min(1)).max(100).optional(),
  commitName: line.min(1).optional(),
  commitEmail: line.min(1).optional(),
  statusContext: line.optional(),
  ownerAccountId: z.int().positive().nullable().optional(),
  merge: z.boolean().optional(),
  browserTry: z.boolean().optional(),
  browserStart: command.optional(),
  browserAddress: line.optional(),
  pipelines: z.array(z.enum(setupPipelines)).max(3).optional(),
  validationTrigger: z.boolean().optional(),
  fixTrigger: z.boolean().optional(),
  notifications: z
    .strictObject({
      telegram: z.array(z.enum(setupEndings)).max(5).optional(),
      browser: z.array(z.enum(setupEndings)).max(5).optional(),
    })
    .optional(),
});

export type SetupChoices = z.infer<typeof setupChoices>;

export type SetupPart =
  | "repository"
  | "connection"
  | "credentials"
  | "models"
  | SetupPipeline
  | "validationTrigger"
  | "fixTrigger"
  | "idea"
  | "telegram"
  | "browser"
  | "webhook";

export type SetupNeed = { part: SetupPart; ready: boolean; detail: string; where: string };

export type SetupState = {
  choices: SetupChoices;
  options: {
    repositories: string[];
    connections: { name: string; address: string }[];
    credentials: NonNullable<SetupChoices["credentials"]>[];
    modelLists: string[];
    endings: readonly SetupEnding[];
  };
  needs: SetupNeed[];
  pipelines: Partial<
    Record<
      SetupPipeline,
      {
        id: PipelineId;
        edited: boolean;
        on: boolean;
        repository?: string;
        connection?: string;
        baseBranch?: string;
        choices?: SetupChoices;
      }
    >
  >;
  triggers: Partial<
    Record<
      SetupSave["triggers"][number]["part"],
      { id: TriggerId; on: boolean; settings: Record<string, unknown> }
    >
  >;
  webhook?: SetupWebhook;
  notificationsConfigured?: boolean;
  provider: string;
};

export type SetupSuggestion = Pick<SetupChoices, "image" | "install" | "checks">;

export type SetupWebhook = {
  state: "pending" | "connected" | "manual";
  address?: string;
  events: string[];
  reason?: string;
};

export type SetupChange = {
  part: SetupPart;
  status: "made" | "changed" | "unchanged" | "skipped";
  reason?: string;
  field?: keyof SetupChoices;
  id?: PipelineId | TriggerId;
};

export type SetupSave = {
  choices: SetupChoices;
  changes: SetupChange[];
  pipelines: Partial<Record<SetupPipeline, { yaml: string; existingYaml?: string }>>;
  triggers: {
    part: "validationTrigger" | "fixTrigger";
    pipeline: SetupPipeline;
    sourcePipeline?: "validate";
    settings: Record<string, unknown>;
    on: boolean;
  }[];
  permissions: string[];
  webhook?: SetupWebhook;
};

export type SetupNotices = { telegram: SetupEnding[]; browser: SetupEnding[] };
