import type { SetupChoices, SetupPipeline } from "@runvo/api";
import { type Compiled, isValidGitRef, type ModelList, ok, refuse } from "@runvo/core";
import { tryApp } from "../../pipelines/try-app";
import { githubApi } from "../../triggers/github-provider";
import feature from "./feature.yml.txt" with { type: "text" };
import fix from "./fix.yml.txt" with { type: "text" };
import validate from "./validate.yml.txt" with { type: "text" };

export const pipelineNames = {
  build: "Build a feature",
  validate: "Validate a pull request",
  fix: "Fix a pull request",
} satisfies Record<SetupPipeline, string>;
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
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.origin !== "https://github.com" && url.origin !== enterprise)
  ) {
    return refuse(
      "invalid",
      "Choose a GitHub repository. GitLab merge requests are not supported by project setup.",
      { field: "repository" },
    );
  }
  const path = /^\/([\w-]{1,100})\/([\w.-]{1,100}?)\/?$/.exec(url.pathname);
  const repo = path?.[2]?.replace(/\.git$/i, "");
  if (!path?.[1] || !repo || repo === "." || repo === "..")
    return refuse("invalid", "Enter the GitHub repository URL with its owner and name.", {
      field: "repository",
    });
  const name = `${path[1]}/${repo}`.toLowerCase();
  return ok({
    name,
    url: `${url.origin}/${name}`,
    origin: url.origin,
    host: url.hostname,
    owner: path[1].toLowerCase(),
  });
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
  browserTry: false,
  browserStart: "",
  browserAddress: "http://localhost:3000",
  pipelines: ["build", "validate", "fix"] as SetupPipeline[],
  validationTrigger: true,
  fixTrigger: true,
  notifications: { telegram: [], browser: ["failed"] },
} satisfies SetupChoices;
export type Recipe = Omit<
  Required<SetupChoices>,
  | "notifications"
  | "repository"
  | "connection"
  | "validationChecks"
  | "buildReviewers"
  | "validationReviewers"
  | "ownerAccountId"
> &
  Pick<SetupChoices, "repository" | "connection" | "validationChecks" | "buildReviewers"> & {
    validationReviewers?: NonNullable<SetupChoices["validationReviewers"]>;
    ownerAccountId?: number;
    notifications: Required<NonNullable<SetupChoices["notifications"]>>;
  };

export function recipeOf(input: SetupChoices): Recipe {
  const combined = { ...defaults, ...input };
  return {
    ...combined,
    validationReviewers: combined.validationReviewers ?? undefined,
    ownerAccountId: combined.ownerAccountId ?? undefined,
    notifications: { ...defaults.notifications, ...input.notifications },
    protectedPaths: [...new Set([...laws, ...combined.protectedPaths])],
    pipelines: [...new Set(combined.pipelines)],
  };
}

export function checkRecipe(recipe: Recipe) {
  if (!isValidGitRef(recipe.baseBranch) || recipe.baseBranch.startsWith("refs/")) {
    return refuse("invalid", "Enter a base branch such as main or release/stable.", {
      field: "baseBranch",
    });
  }
  for (const checks of [recipe.checks, recipe.validationChecks ?? []])
    if (new Set(checks.map(({ name }) => name)).size !== checks.length) {
      return refuse("invalid", "Use a different name for each check.", { field: "checks" });
    }
  if (
    recipe.protectedPaths.some(
      (path) =>
        path.startsWith("/") ||
        path.split("/").some((part) => part === "." || part === ".." || part === ""),
    )
  ) {
    return refuse("invalid", "Use repository-relative paths for protected files and folders.", {
      field: "protectedPaths",
    });
  }
  if (
    !recipe.commitName.trim() ||
    /[<>]/.test(recipe.commitName) ||
    !/^[^\s<>@]+@[^\s<>@]+$/.test(recipe.commitEmail)
  ) {
    return refuse("invalid", "Enter a name and email address for commits.", {
      field: "commitName",
    });
  }
  if (recipe.pipelines.includes("validate") && recipe.browserTry) {
    if (!recipe.browserStart.trim())
      return refuse("invalid", "Enter the command to start the app.", { field: "browserStart" });
    const address = URL.parse(recipe.browserAddress);
    if (
      !address ||
      !["localhost", "127.0.0.1", "[::1]"].includes(address.hostname) ||
      !["http:", "https:"].includes(address.protocol) ||
      address.username ||
      address.password
    ) {
      return refuse("invalid", "Enter the app address on localhost inside the step.", {
        field: "browserAddress",
      });
    }
  }
  const expression = Object.entries(recipe).find(([, value]) =>
    JSON.stringify(value)?.includes("${{"),
  );
  if (expression)
    return refuse("invalid", "Setup choices cannot contain pipeline expressions.", {
      field: expression[0],
    });
  return ok(null);
}

function checksOf(role: SetupPipeline, recipe: Recipe) {
  const commands = (
    role === "validate" ? (recipe.validationChecks ?? recipe.checks) : recipe.checks
  ).map(({ name, ...check }) => ({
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
      ...(role === "validate" ? [] : ["        retry: 1"]),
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
          `    fix: { pick_from: ${json(recipe.modelList)}, rounds: 2, prompt: ${json(`Fix the checks. Keep these paths untouched: ${recipe.protectedPaths.join(", ")}. Leave changes uncommitted. Run tests with TMPDIR=/dev/shm. Never write gigabytes to the disk.`)} }`,
        ];
  const ids = commands.length ? commands.map(({ id }) => id) : ["no-checks"];
  const statuses = ids.map((id) => `${id} \${{ steps.${id}.status }}`);
  if (role === "validate" && recipe.browserTry)
    statuses.push("browser proof ${{ steps.browser-result.status }}");
  if (role === "validate") statuses.push(`protected \${{ steps.protected.status }}`);
  return {
    section: ["  - id: checks", ...repair, "    parallel:", ...items].join("\n"),
    status: json(statuses.join(", ")),
    failureChecks: json([...ids, "browser-result", "protected"].join(" ")),
  };
}

function validationTeam(recipe: Recipe, levels: ModelList["levels"]) {
  const choices = levels.flat();
  const first = recipe.validationReviewers?.[0] ?? choices[0];
  const second =
    recipe.validationReviewers?.[1] ?? choices.find(({ agent }) => agent !== first?.agent);
  // With two makers the first looks again: it sees both answers then, and what they differ in.
  const third =
    choices.find(({ agent }) => agent !== first?.agent && agent !== second?.agent) ?? first;
  return { first, second, third };
}

export function makerNeed(role: SetupPipeline, recipe: Recipe, list: ModelList | undefined) {
  if (!list) return "Choose a saved model list.";
  if (role === "validate") {
    const { first, second } = validationTeam(recipe, list.levels);
    if (!first || !second || first.agent === second.agent)
      return "Validation needs two different makers in the model list, so that they check each other.";
  }
}

export function pipelineYaml(
  role: SetupPipeline,
  repo: Repo,
  recipe: Recipe,
  levels: ModelList["levels"] = [],
) {
  const credentials = recipe.credentials;
  const credential =
    credentials.kind === "secret"
      ? `secrets: [${json(credentials.name)}]`
      : `tools: [${credentials.name ? `{ use: gh, login: ${json(credentials.name)} }` : "gh"}]`;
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
    ...(recipe.installFiles.length
      ? [`    reuse: { files: ${JSON.stringify(recipe.installFiles)} }`]
      : []),
    "    run: |-",
    block(`set -eu\n${recipe.install || ":"}`, 6),
  ].join("\n");
  const checks = checksOf(role, recipe);
  const maker = (choice: NonNullable<Recipe["buildReviewers"]>[number] | undefined) =>
    choice
      ? [
          `agent: ${json(choice.agent)}`,
          ...(choice.model ? [`model: ${json(choice.model)}`] : []),
          ...(choice.effort ? [`effort: ${json(choice.effort)}`] : []),
        ].join("\n        ")
      : `pick_from: ${json(recipe.modelList)}`;
  // Somebody with a single maker can still build: then the same one reviews, in a fresh conversation.
  const alone = levels.length > 0 && new Set(levels.flat().map(({ agent }) => agent)).size === 1;
  const notTheBuilder = alone ? "" : "\n        other_maker_than: build";
  const review = `pick_from: ${json(recipe.modelList)}${notTheBuilder}`;
  const { first, second, third } = validationTeam(recipe, levels);
  const buildReviews = recipe.buildReviewers?.map((choice) => {
    const preferred = levels.flat().find(({ agent }) => agent === choice.agent);
    if (!preferred) return maker(choice);
    const alternatives = levels.map((level) => level.filter(({ agent }) => agent !== choice.agent));
    return (
      "pick_from: " +
      JSON.stringify([
        [{ ...preferred, ...choice }],
        ...alternatives.filter((level) => level.length),
      ]) +
      notTheBuilder
    );
  });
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
    BROWSER_TRY: recipe.browserTry
      ? tryApp(`pick_from: ${json(recipe.modelList)}`, {
          start: recipe.browserStart,
          address: recipe.browserAddress,
        })
      : "",
    BROWSER_RESULT: recipe.browserTry ? "${{ steps.browser-proof.output }}" : "",
    BROWSER_EVIDENCE_INPUT: recipe.browserTry
      ? '  evidence_origin: { type: string, default: "http://localhost:8080" }'
      : "",
    BROWSER_EVIDENCE_ORIGIN: recipe.browserTry ? "${{ inputs.evidence_origin }}" : "",
    BROWSER_ARTIFACT_STEPS: recipe.browserTry ? "browser-proof" : "",
    CHECK_STATUS: checks.status,
    FAILURE_CHECKS: checks.failureChecks,
    MODELS: json(recipe.modelList),
    SETTLER: maker(third),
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

export function pipelineChoices(
  role: SetupPipeline,
  compiled: Compiled,
  modelLists?: readonly ModelList[],
): SetupChoices {
  const step = (id: string) => compiled.steps.find((entry) => entry.step.id === id)?.step;
  const script = (id: string) => {
    const item = step(id);
    return item?.type === "script" ? item : undefined;
  };

  const maker = (id: string) => {
    const item = step(id);
    if (item?.type !== "agent") return;
    if (item.agent)
      return {
        agent: item.agent,
        ...(item.model && { model: item.model }),
        ...(item.effort && { effort: item.effort }),
      };
    // Explicit council reviews put their preferred model first in an inline list.
    if (
      item.other_maker_than === "build" &&
      Array.isArray(item.pick_from) &&
      !modelLists?.some((list) => Bun.deepEquals(list.levels, item.pick_from))
    ) {
      return item.pick_from[0]?.[0];
    }
  };
  const install = script("install");
  const browser = script("browser-proof");
  const publish = script(
    role === "build" ? "pull_request" : role === "validate" ? "verdict" : "update",
  );
  const checks = compiled.pipeline.steps.find(({ id }) => id === "checks");
  const commands =
    checks && "parallel" in checks
      ? checks.parallel.flatMap((item) =>
          item.type === "script" && item.id.startsWith("check-")
            ? [
                {
                  name: item.id.slice(6),
                  command: item.run,
                  ...(item.image !== install?.image && { image: item.image }),
                  ...(item.resources?.memory && { memory: item.resources.memory }),
                  ...(item.workspace === "read_only" && { readOnly: true }),
                },
              ]
            : [],
        )
      : undefined;
  const secret = publish?.secrets?.[0];
  const login = publish?.tools?.find(
    (tool) => tool === "gh" || (typeof tool === "object" && tool.use === "gh"),
  );
  const account = script("fetch")?.env?.OWNER_ACCOUNT ?? publish?.run.match(/\/user' (\d+)$/m)?.[1];
  const author = role === "validate" ? script("fetch") : publish;
  const shellWord = /'[^'\n]*'(?:"'"'[^'\n]*')*/g;
  const unquote = (word: string) => word.slice(1, -1).replaceAll("'\"'\"'", "'");
  const setting = (name: string) => {
    const argument = author?.run.match(new RegExp("user\\." + name + "[= ](.+)"))?.[1];
    const quoted = argument?.match(shellWord)?.[0];
    return quoted && unquote(quoted);
  };
  const patch = script("patch") ?? script("protected") ?? script("fetch");
  const protectedLine = patch?.run
    .split("\n")
    .find((line) => line.includes("git --literal-pathspecs diff") && line.includes(" -- "));
  const protectedPaths = (protectedLine?.split(" -- ")[1]?.match(shellWord) ?? []).map(unquote);
  const first = maker("first");
  const second = maker("second");
  const council = [maker("correctness"), maker("security"), maker("simplicity")] as const;
  const branchPrefix = publish?.run.match(
    /git check-ref-format "refs\/heads\/([\w-]+)\/\$BRANCH"/,
  )?.[1];
  return {
    ...(install && {
      image: install.image,
      install: install.run.replace(/^set -eu\n/, "").replace(/^:$/, ""),
      installFiles: install.reuse?.files ?? [],
    }),
    ...(commands && (role === "validate" ? { validationChecks: commands } : { checks: commands })),
    ...(secret && { credentials: { kind: "secret", name: secret } }),
    ...(login && {
      credentials: { kind: "login", ...(typeof login === "object" && { name: login.login }) },
    }),
    ...(account && { ownerAccountId: Number(account) }),
    ...(modelLists?.[0] && { modelList: modelLists[0].name }),
    ...(setting("name") !== undefined && { commitName: setting("name") }),
    ...(setting("email") !== undefined && { commitEmail: setting("email") }),
    ...(protectedPaths.length && { protectedPaths }),
    ...(branchPrefix && { branchPrefix }),
    ...(role === "validate" && {
      browserTry: Boolean(browser),
      ...(browser && { browserStart: browser.env?.START, browserAddress: browser.env?.ADDRESS }),
    }),
    ...(role === "validate" && {
      merge: publish?.env?.MERGE_ENABLED === "true",
      statusContext: publish?.env?.STATUS_CONTEXT ?? "",
    }),
    ...(first?.model &&
      second?.model && {
        validationReviewers: [
          { ...first, model: first.model },
          { ...second, model: second.model },
        ],
      }),
    ...(council[0] &&
      council[1] &&
      council[2] && { buildReviewers: [council[0], council[1], council[2]] }),
  };
}
