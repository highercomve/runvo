import type { SetupChoices, SetupPipeline } from "@runvo/api";
import { isValidGitRef, type ModelChoice, ok, refuse } from "@runvo/core";
import { githubApi } from "../../triggers/github-provider";
import feature from "./feature.yml.txt" with { type: "text" };
import fix from "./fix.yml.txt" with { type: "text" };
import validate from "./validate.yml.txt" with { type: "text" };

export const pipelineNames = { build: "Build a feature", validate: "Validate a pull request", fix: "Fix a pull request" } satisfies Record<SetupPipeline, string>;
const templates = { build: feature, validate, fix };
const laws = ["LAWS.md", "LAWS.lock", "lawgate.json", "tests/laws", "plan/model"];
const scriptImage = "node:24";
const shell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const json = (value: string) => JSON.stringify(value);
const block = (value: string, spaces: number) =>
  value
    .split(/\r?\n/)
    .map((line) => " ".repeat(spaces) + line)
    .join("\n");

export function repositoryOf(raw: string, enterprise?: string) {
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash || url.search || (url.origin !== "https://github.com" && url.origin !== enterprise)) {
    return refuse("invalid", "Choose a GitHub repository. GitLab merge requests are not supported by project setup.");
  }
  const path = /^\/([\w-]{1,100})\/([\w.-]{1,100}?)\/?$/.exec(url.pathname);
  const repo = path?.[2]?.replace(/\.git$/i, "");
  if (!path?.[1] || !repo || repo === "." || repo === "..") return refuse("invalid", "Enter the GitHub repository URL with its owner and name.");
  const name = `${path[1]}/${repo}`.toLowerCase();
  return ok({ name, url: `${url.origin}/${name}`, origin: url.origin, host: url.hostname, owner: path[1].toLowerCase() });
}
type Repo = Extract<ReturnType<typeof repositoryOf>, { ok: true }>["value"];

export const defaults = {
  baseBranch: "main",
  branchPrefix: "feature",
  modelList: "building",
  credentials: { kind: "secret" as const, name: "GITHUB_TOKEN" },
  image: "node:24",
  install: "",
  installFiles: [],
  checks: [],
  protectedPaths: laws,
  commitName: "Project automation",
  commitEmail: "automation@localhost",
  statusContext: "",
  merge: false,
  pipelines: ["build", "validate", "fix"] as SetupPipeline[],
  validationTrigger: true,
  fixTrigger: true,
  notifications: { telegram: [], browser: ["failed"] },
} satisfies SetupChoices;
export type Recipe = Omit<Required<SetupChoices>, "repository" | "connection" | "validationChecks" | "buildReviewers" | "validationReviewers" | "ownerAccountId"> &
  Pick<SetupChoices, "repository" | "connection" | "validationChecks" | "buildReviewers" | "validationReviewers" | "ownerAccountId">;

export function recipeOf(input: SetupChoices): Recipe {
  const combined = { ...defaults, ...input };
  return { ...combined, protectedPaths: [...new Set([...laws, ...combined.protectedPaths])], pipelines: [...new Set(combined.pipelines)] };
}

export function checkRecipe(recipe: Recipe) {
  if (!isValidGitRef(recipe.baseBranch) || recipe.baseBranch.startsWith("refs/")) {
    return refuse("invalid", "Enter a base branch such as main or release/stable.");
  }
  for (const checks of [recipe.checks, recipe.validationChecks ?? []])
    if (new Set(checks.map(({ name }) => name)).size !== checks.length) {
      return refuse("invalid", "Use a different name for each check.");
    }
  if (recipe.protectedPaths.some((path) => path.startsWith("/") || path.split("/").some((part) => part === "." || part === ".." || part === ""))) {
    return refuse("invalid", "Use repository-relative paths for protected files and folders.");
  }
  if (!recipe.commitName.trim() || /[<>]/.test(recipe.commitName) || !/^[^\s<>@]+@[^\s<>@]+$/.test(recipe.commitEmail)) {
    return refuse("invalid", "Enter a name and email address for commits.");
  }
  if (JSON.stringify(recipe).includes("${{")) return refuse("invalid", "Setup choices cannot contain pipeline expressions.");
  return ok(null);
}

function checksOf(role: SetupPipeline, recipe: Recipe) {
  const commands = (role === "validate" ? (recipe.validationChecks ?? recipe.checks) : recipe.checks).map(({ name, ...check }) => ({
    id: `check-${name}`,
    ...check,
    image: check.image ?? recipe.image,
  }));
  const items = commands.map(({ id, command, image, memory, readOnly }) =>
    [
      `      - id: ${id}`,
      "        type: script",
      `        image: ${json(image)}`,
      ...(memory ? [`        resources: { memory: ${json(memory)} }`] : []),
      ...(readOnly ? ["        workspace: read_only"] : []),
      "        continue_on_error: true",
      "        retry: 1",
      "        run: |-",
      block(command, 10),
    ].join("\n"),
  );
  if (!items.length) {
    items.push('      - { id: no-checks, type: script, image: "node:24", run: ":" }');
  }
  const repair =
    role === "validate"
      ? []
      : [
          `    fix: { pick_from: ${json(recipe.modelList)}, rounds: 2, prompt: ${json(`Fix the checks. Keep these paths untouched: ${recipe.protectedPaths.join(", ")}. Leave changes uncommitted.`)} }`,
        ];
  const ids = commands.length ? commands.map(({ id }) => id) : ["no-checks"];
  const statuses = ids.map((id) => `${id} \${{ steps.${id}.status }}`);
  if (role === "validate") statuses.push(`protected \${{ steps.fetch.output.protected }}`);
  return {
    section: ["  - id: checks", ...repair, "    parallel:", ...items].join("\n"),
    status: json(statuses.join(", ")),
  };
}

export function pipelineYaml(role: SetupPipeline, repo: Repo, recipe: Recipe, validationMakers: readonly ModelChoice[] = []) {
  const credentials = recipe.credentials;
  const credential = credentials.kind === "secret" ? `secrets: [${json(credentials.name)}]` : `tools: [${credentials.name ? `{ use: gh, login: ${json(credentials.name)} }` : "gh"}]`;
  const login =
    credentials.kind === "secret"
      ? credentials.name === "GITHUB_TOKEN"
        ? ":"
        : `export GITHUB_TOKEN="$${credentials.name}"`
      : `export GITHUB_TOKEN="$(gh auth token --hostname ${shell(repo.host)})"; test -n "$GITHUB_TOKEN"`;
  const install = [
    "  - id: install",
    "    type: script",
    `    image: ${json(recipe.image)}`,
    ...(recipe.installFiles.length ? [`    reuse: { files: ${JSON.stringify(recipe.installFiles)} }`] : []),
    "    run: |-",
    block(`set -eu\n${recipe.install || ":"}`, 6),
  ].join("\n");
  const checks = checksOf(role, recipe);
  const maker = (choice: NonNullable<Recipe["buildReviewers"]>[number] | undefined) =>
    choice
      ? [`agent: ${json(choice.agent)}`, ...(choice.model ? [`model: ${json(choice.model)}`] : []), ...(choice.effort ? [`effort: ${json(choice.effort)}`] : [])].join("\n        ")
      : `pick_from: ${json(recipe.modelList)}`;
  const review = `pick_from: ${json(recipe.modelList)}\n        other_maker_than: build`;
  const [first, second] = recipe.validationReviewers ?? validationMakers;
  const buildReviews = recipe.buildReviewers?.map(maker);
  const api = githubApi(repo.origin);
  const verifyLogin = recipe.ownerAccountId
    ? [
        "node -e " +
          shell(
            [
              'fetch(process.argv[1], {redirect: "error", signal: AbortSignal.timeout(10000), headers: {Authorization: "Bearer " + process.env.GITHUB_TOKEN}})',
              ".then(async response => { if (!response.ok || (await response.json()).id !== Number(process.argv[2])) throw Error(); })",
              '.catch(() => { console.error("The GitHub writing credential must belong to the chosen owner account."); process.exitCode = 1; });',
            ].join(""),
          ) +
          " " +
          shell(api + "/user") +
          " " +
          recipe.ownerAccountId,
      ]
    : [];
  const tags: Record<string, string> = {
    REPOSITORY: repo.name,
    REPO_URL: repo.url,
    OWNER: repo.owner,
    API: `${api}/repos/${repo.name}`,
    CONNECTION: json(recipe.connection ?? "public"),
    BASE_YAML: json(recipe.baseBranch),
    BRANCH_PREFIX: recipe.branchPrefix,
    SCRIPT_IMAGE: json(scriptImage),
    GIT_NETWORK: JSON.stringify([...new Set([repo.host, new URL(api).hostname])]),
    API_NETWORK: JSON.stringify([new URL(api).hostname]),
    NAME_SHELL: shell(recipe.commitName),
    EMAIL_SHELL: shell(recipe.commitEmail),
    AUTHOR_SHELL: shell(`${recipe.commitName} <${recipe.commitEmail}>`),
    PROTECTED_SHELL: recipe.protectedPaths.map(shell).join(" "),
    PROTECTED_PROMPT: recipe.protectedPaths.join(", "),
    CREDENTIAL: credential,
    LOGIN: [login, ...verifyLogin].join("\n      "),
    INSTALL: install,
    CHECKS: checks.section,
    CHECK_STATUS: checks.status,
    MODELS: json(recipe.modelList),
    MERGE: String(recipe.merge),
    STATUS_CONTEXT: json(recipe.statusContext),
    OWNER_ACCOUNT: json(String(recipe.ownerAccountId ?? "")),
    FIRST_REVIEW: maker(first),
    SECOND_REVIEW: role === "build" ? (buildReviews?.[2] ?? review) : maker(second),
    BUILD_REVIEW_1: buildReviews?.[0] ?? review,
    BUILD_REVIEW_2: buildReviews?.[1] ?? review,
  };
  return templates[role].replace(/__([A-Z_0-9]+)__/g, (_, word: string) => {
    const value = tags[word];
    if (value === undefined) throw Error(`Missing project setup template value ${word}`);
    return value;
  });
}
