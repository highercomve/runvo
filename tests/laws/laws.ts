// The laws of LAWS.md: how each is checked, and a broken case that the check must reject.
import { join } from "node:path";
import { type AccessRules, type Action, accessRules, type Entry, type UserId } from "@runvo/core";
import { PACKAGES } from "../../plan/interfaces/layers";
import { problems } from "../layers/layers";

/** Answers with what is wrong, or nothing. */
type Law = { holds(): Promise<string | undefined>; broken(): Promise<string | undefined> };

const running = new Map<string, Promise<string | undefined>>();
async function start(args: string[]): Promise<string | undefined> {
  const job = Bun.spawn(["bun", join(import.meta.dir, "model.ts"), ...args], { stdout: "pipe", stderr: "inherit" });
  const text = await new Response(job.stdout).text();
  if (await job.exited) throw new Error(`the model ${args[0]} can't be checked`);
  return text.trim() || undefined;
}
/** How many setups each model has. The large ones are checked side by side. */
const SETUPS: Record<string, number> = { agent: 4, files: 4 };
/** Models whose every move is also made with the real functions. */
const REPLAYED: Record<string, [file: string, test?: string][]> = {
  // Also: random events against these laws, and copies of the rules that are broken on purpose.
  run: [["run"], ["random"], ["rules"], ["review"], ["broken"]],
  files: [0, 1, 2, 3].map((setup) => ["files", `in setup ${setup}`]),
};
async function replay(file: string, name?: string): Promise<string | undefined> {
  const job = Bun.spawn(["bun", "test", `tests/models/${file}.test.ts`, ...(name ? ["-t", name] : [])], { cwd: join(import.meta.dir, "../.."), stdout: "ignore", stderr: "pipe" });
  const text = await new Response(job.stderr).text();
  return (await job.exited) ? `the real rules differ from the model: ${text.slice(0, 2000)}` : undefined;
}
/** The model with all its rules holds; without this one rule it doesn't. */
function byModel(model: string, rule: string): Law {
  return {
    holds() {
      const found =
        running.get(model) ??
        Promise.all(
          Array.from({ length: SETUPS[model] ?? 1 }, (_, i) => start([model, SETUPS[model] ? String(i) : "all"])).concat((REPLAYED[model] ?? []).map(([file, name]) => replay(file, name))),
        ).then((wrong) => wrong.find(Boolean));
      running.set(model, found);
      return found;
    },
    broken: () => start([model, "all", rule]),
  };
}

const owner = "01900000-0000-7000-8000-000000000001" as UserId;
const stranger = "01900000-0000-7000-8000-000000000002" as UserId;
function strangersDo(rules: AccessRules): string | undefined {
  for (const action of Object.keys(rules.table) as Action[]) if (rules.can({ actor: { user: stranger }, entry: "app" }, action, { owner }) !== "no") return `a stranger may ${action}`;
}
const APPROVALS: Action[] = ["inbox.permit", "inbox.approve", "inbox.allow_more_work"];
const SECRETS: Action[] = ["secret.save", "secret.delete", "person.make_key"];
function programsApprove(rules: AccessRules): string | undefined {
  const callers = [
    { actor: { user: owner }, entry: "cli" as Entry },
    { actor: { service: "main_agent" as const, id: "1", setUpBy: owner }, entry: "main_agent" as Entry },
  ];
  for (const caller of callers) {
    for (const action of APPROVALS) if (rules.can(caller, action, { owner }) !== "no") return `${caller.entry} may ${action}`;
    for (const action of SECRETS) if (rules.can(caller, action, { owner }) === "yes") return `${caller.entry} may ${action} without you`;
    if (rules.can(caller, "run.press", { owner, fields: ["continue_anyway"] }) !== "no") return `${caller.entry} may continue anyway`;
  }
}
/** The rules with one wrong answer. */
const allowing = (wrong: Action): AccessRules => ({ ...accessRules, can: (caller, action, on) => (action === wrong ? "yes" : accessRules.can(caller, action, on)) });
const layers = (list: typeof PACKAGES) => problems(join(import.meta.dir, "../.."), list)[0];

export const LAWS: Record<string, Law> = {
  "never-more-often-than-allowed": byModel("run", "epochCheck"),
  "stop-means-stop": byModel("run", "stopHoldsNext"),
  "nothing-old-starts-after-a-crash": byModel("run", "fenceAtBoot"),
  "done-means-files-are-safe": byModel("files", "filesSafeBeforeResult"),
  "unclear-waits-for-you": byModel("files", "nextIsUnclear"),
  "no-log-line-twice-or-lost": byModel("files", "cutLogAfterCrash"),
  "next-step-waits-for-the-group": byModel("group", "stopBlocksNext"),
  "one-run-for-each-key": byModel("queue", "keyOnlyWhenQuiet"),
  "an-answer-arrives-once": byModel("agent", "sameIdOnlyOnce"),
  "no-end-with-an-open-question": byModel("agent", "openQuestionBlocksEnd"),
  "an-old-allow-never-counts": byModel("agent", "yesHasItsId"),
  "the-agent-hears-what-may-have-run": byModel("agent", "warnAboutYourYes"),
  "you-approve-knowledge": byModel("knowledge", "ownerApproves"),
  "strangers-can-do-nothing": { holds: async () => strangersDo(accessRules), broken: async () => strangersDo(allowing("run.list")) },
  "programs-never-approve": { holds: async () => programsApprove(accessRules), broken: async () => programsApprove(allowing("inbox.approve")) },
  "apps-share-one-library": {
    holds: async () => layers(PACKAGES),
    broken: async () => layers({ ...PACKAGES, client: { ...PACKAGES.client, may: ["core", "api", "db"] } as (typeof PACKAGES)[string] }),
  },
};
