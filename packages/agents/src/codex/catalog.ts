import { ok, type Result, refuse } from "@runvo/core";
import type { AccountFacts, DriverFacts, ModelChoice } from "@runvo/ports";
import { CODEX_RUN_HOSTS } from "@runvo/protocol";
import { z } from "zod";
import { jsonIn } from "../claude/messages";
import { usage } from "./usage";

const hosts = CODEX_RUN_HOSTS;

const facts: DriverFacts = {
  name: "Codex",
  hosts: { run: hosts, signIn: hosts },
  loginCommand: ["codex", "login", "--device-auth"],
  sharedLogin: true,
};

const modelList = z.object({
  data: z
    .array(
      z.object({
        model: z.string().min(1),
        isDefault: z.boolean().optional(),
        displayName: z.string(),
        description: z.string(),
        supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
      }),
    )
    .min(1),
});

const accountFacts = z.object({
  account: z.object({ type: z.string(), email: z.string().nullish() }).nullable(),
});

const command = "bun";
const script = "/opt/runvo/codex-catalog.js";

export const codexEntry = {
  facts,
  usage,
  models: {
    command: [command, script, "models"],
    read(output: string): Result<ModelChoice[]> {
      const found = jsonIn(output, modelList);
      if (!found) return refuse("unavailable", "Codex didn't say which models this login may use.");
      return ok(
        found.data.map(
          ({ model, displayName, description, supportedReasoningEfforts, isDefault }) => ({
            id: model,
            name: displayName,
            ...(isDefault && { default: true as const }),
            ...(description && { description }),
            ...(supportedReasoningEfforts.length && {
              efforts: supportedReasoningEfforts.map((choice) => choice.reasoningEffort),
            }),
          }),
        ),
      );
    },
  },
  account: {
    command: [command, script, "account"],
    read(output: string): Result<AccountFacts> {
      const found = jsonIn(output, accountFacts);
      if (!found) return refuse("unavailable", "Codex didn't say who is signed in.");
      return ok({
        signedIn: found.account !== null,
        ...(found.account?.email && { account: found.account.email }),
      });
    },
  },
};
