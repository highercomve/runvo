import { ok, type Result, refuse } from "@runvo/core";
import type { AccountFacts, DriverFacts, ModelChoice } from "@runvo/ports";
import { CLAUDE_RUN_HOSTS } from "@runvo/protocol";
import { z } from "zod";
import { jsonIn } from "./messages";
import { usage } from "./usage";

/** Seen in M0: the first for the work, the second for signing in and renewing the login. */
const hosts = CLAUDE_RUN_HOSTS;

const facts: DriverFacts = {
  name: "Claude Code",
  hosts: { run: hosts, signIn: hosts },
  loginCommand: ["claude", "auth", "login", "--claudeai"],
  sharedLogin: true,
};

const modelList = z.object({
  models: z
    .array(
      z.object({
        value: z.string().min(1),
        displayName: z.string().optional(),
        description: z.string().optional(),
        supportedEffortLevels: z.array(z.string()).optional(),
      }),
    )
    .min(1),
});

const accountFacts = z.object({
  loggedIn: z.boolean(),
  email: z.string().nullish(),
  orgName: z.string().nullish(),
});

export const claudeEntry = {
  facts,
  usage,
  models: {
    /** `models.ts` in the image, since the CLI has no command for it. */
    command: ["bun", "/opt/runvo/claude-models.js"],
    read(output: string): Result<ModelChoice[]> {
      const found = jsonIn(output, modelList);
      if (!found)
        return refuse("unavailable", "Claude Code didn't say which models this login may use.");
      return ok(
        found.models.map(({ value, displayName, description, supportedEffortLevels }) => ({
          id: value,
          name: displayName ?? value,
          ...(description && { description }),
          ...(supportedEffortLevels?.length && { efforts: supportedEffortLevels }),
        })),
      );
    },
  },
  account: {
    command: ["claude", "auth", "status", "--json"],
    read(output: string): Result<AccountFacts> {
      const found = jsonIn(output, accountFacts);
      if (!found) return refuse("unavailable", "Claude Code didn't say who is signed in.");
      const account = found.email ?? found.orgName;
      return ok({ signedIn: found.loggedIn, ...(found.loggedIn && account && { account }) });
    },
  },
};
