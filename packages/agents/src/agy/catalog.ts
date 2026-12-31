import { ok, type Result, refuse } from "@runvo/core";
import type { AccountFacts, DriverFacts, ModelChoice } from "@runvo/ports";
import { jsonIn } from "../claude/messages";
import { opened } from "./messages";
import { usage } from "./usage";

/** Seen in M0: the first for the work, the second for signing in and renewing the login. */
const hosts = ["daily-cloudcode-pa.googleapis.com", "oauth2.googleapis.com"];

const facts: DriverFacts = {
  name: "Antigravity",
  // `agy -p /usage` first asks Google who is signed in. Agents never get this address: many other
  // services answer there.
  hosts: { run: hosts, signIn: [...hosts, "www.googleapis.com"] },
  loginCommand: ["agy", "login", "--no-browser"],
  sharedLogin: true,
};

export const agyEntry = {
  facts,
  usage,
  models: {
    /** `models.ts` in the image, since `agy models` doesn't tell levels apart from models. */
    command: ["bun", "/opt/runvo/agy-models.js"],
    /**
     * agy has one id for each model and level, as `gemini-4-neon-high`. The driver puts them
     * together again.
     */
    read(output: string): Result<ModelChoice[]> {
      const found = jsonIn(output, opened);
      const all = found?.models?.availableModels;
      if (!all?.length)
        return refuse("unavailable", "Antigravity didn't say which models this login may use.");
      const options = (id: string) =>
        found?.configOptions?.find((one) => one.id === id)?.options ?? [];
      const levels = options("thought_level").map((level) => level.value);
      const known = options("model");
      const choices = new Map<string, ModelChoice>();
      for (const { modelId, name } of all) {
        const level = levels.find((one) =>
          known.some(({ value }) => modelId === `${value}-${one}`),
        );
        const id = level ? modelId.slice(0, -level.length - 1) : modelId;
        const choice = choices.get(id) ?? {
          id,
          name: known.find(({ value }) => value === id)?.name ?? name,
        };
        const marked: ModelChoice =
          found?.models?.currentModelId === modelId
            ? { ...choice, default: true, ...(level && { defaultEffort: level }) }
            : choice;
        choices.set(
          id,
          level
            ? {
                ...marked,
                efforts: levels.filter((one) => one === level || choice.efforts?.includes(one)),
              }
            : marked,
        );
      }
      return ok([...choices.values()]);
    },
  },
  account: {
    // It says on its error output that nobody is signed in.
    command: ["sh", "-c", "agy login --status 2>&1"],
    read(output: string): Result<AccountFacts> {
      const account = /^Signed in as (\S+)/m.exec(output)?.[1];
      if (account) return ok({ signedIn: true, account });
      if (/^Error: not signed in\b/m.test(output)) return ok({ signedIn: false });
      return refuse("unavailable", "Antigravity didn't say who is signed in.");
    },
  },
};
