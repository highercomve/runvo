import {
  githubSettings,
  type SetupChange,
  type SetupChoices,
  type SetupNeed,
  type SetupPipeline,
  type SetupSave,
  type SetupState,
  setupChoices,
  setupEndings,
  setupPipelines,
} from "@runvo/api";
import {
  accessRules,
  type Caller,
  type InputRule,
  id,
  ok,
  type ProjectId,
  type Result,
  readRunTrigger,
  refuse,
  resolveTools,
} from "@runvo/core";
import { type Ports, type ReadTx, type Row, responseObject, type Tx } from "@runvo/ports";
import { modelListOf } from "../../agents/modelLists";
import { knownSecretIn, openSecrets } from "../../connections";
import type { Projects, Services } from "../../interfaces";
import { projectNotices, saveProjectNotices } from "../../notifications/project";
import { ownerOf } from "../../people";
import { listedRepo, trustedReposKey } from "../../starts/github-repository";
import { changed } from "../../system";
import { githubApi, githubRepository, githubRepositoryId } from "../../triggers/github-provider";
import { numericId, record } from "../../triggers/provider";
import { repositoryTriggerSettings } from "../../triggers/repository";
import { missingTriggerInput, runTriggerLoops, saveRunTrigger } from "../../triggers/run";
import { projectOf } from "..";
import { lookAtRepository } from "./look";
import {
  checkRecipe,
  makerNeed,
  pipelineChoices,
  pipelineNames,
  pipelineYaml,
  recipeOf,
  repositoryOf,
} from "./pipelines";
import { hookEvents, hookView, missingPublicHook, publicHookOrigin, queueHook } from "./webhook";

type Actions = Pick<
  Projects,
  "project.setup" | "project.setup_look" | "project.setup_preview" | "project.setup_save"
>;

type TriggerPart = SetupSave["triggers"][number]["part"];
type Recipe = ReturnType<typeof recipeOf>;
const provider = "GitHub pull requests. GitLab merge requests are not supported.";
const triggerName = "Validate new pull request commits";
const validationActions = ["opened", "reopened", "updated"];

const validationPaths = {
  pull_request: "pr.number",
  commit: "commit",
  event_repository: "repository.url",
  event_body: "pr.body",
};

const fixInputs = {
  pull_request: { from: "inputs.pull_request" },
  commit: { from: "steps.fetch.output.head" },
  validation_body: { from: "steps.fetch.output.body" },
  validated: true,
};

const modelSettings = "Agents → Model lists";
const connectionSettings = "Settings → Connections and secrets";
const credentialSettings = connectionSettings + " → Secrets or Agents → Tools";
const toolSettings = "Agents → Tools";
const notificationSettings = "Settings → Notifications";
const trustedRepositories = "Project → Repositories Runvo may use";
const validationTriggerSettings = "Project → Validate a pull request → GitHub";
const fixTriggerSettings = "Project → Fix a pull request → After another pipeline";
const denied = () => refuse("not_allowed", "This project setup is unavailable to this caller.");
const missing = () => refuse("not_found", "There is no such project.");
const key = (project: ProjectId) => `project_setup:${project}`;

const scopedProgram = (who: Caller) =>
  who.key?.may === "use_everything" && who.key.projects !== "all";

function put(tx: Tx, id: string, value: unknown) {
  const table = tx.table("settings");
  const before = table.get(id);
  if (before && Bun.deepEquals(before.value, value)) return false;
  if (before) table.replace(before, { id, value });
  else table.add({ id, value });
  return true;
}

function trusted(tx: ReadTx, project: ProjectId): unknown[] {
  const entries = tx.table("settings").get(trustedReposKey(project))?.value;
  return Array.isArray(entries) ? entries : [];
}

function repoEntry(tx: ReadTx, project: ProjectId, url: string) {
  return trusted(tx, project).find(
    (entry) =>
      listedRepo(entry) &&
      !entry.provider &&
      entry.url.replace(/\.git$/i, "").toLowerCase() === url.toLowerCase(),
  );
}

function configuredOrigin(tx: ReadTx, name: unknown) {
  return typeof name === "string"
    ? tx
        .table("connections")
        .find({ kind: "github", name })
        .find(({ removedAt }) => removedAt === undefined)?.address
    : undefined;
}

function connections(tx: ReadTx) {
  return tx
    .table("connections")
    .find({ kind: "github", on: true })
    .filter((item) => !item.problem && item.removedAt === undefined);
}

function pipelineFor(
  tx: ReadTx,
  project: ProjectId,
  role: SetupPipeline,
  markers: Record<string, unknown>,
) {
  const marker = record(markers[role]);
  const remembered = id<"pipeline">().safeParse(marker.id).data;
  const stored = remembered && tx.table("pipelines").get(remembered);
  const row =
    stored?.project === project && stored.removedAt === undefined
      ? stored
      : tx
          .table("pipelines")
          .find({ project, name: pipelineNames[role] })
          .find((item) => item.removedAt === undefined);
  if (!row) return;
  const head = tx.table("pipeline_versions").get(`${row.id}/${row.version}`);
  if (!head) return;
  const original =
    row.id === remembered && typeof marker.version === "number"
      ? tx.table("pipeline_versions").get(`${row.id}/${marker.version}`)
      : undefined;
  const accepted =
    row.id === remembered &&
    typeof marker.proposal === "string" &&
    marker.proposal === proposalDigest(head.yaml);
  return {
    row,
    edited: !accepted && original?.yaml !== head.yaml,
    accepted,
    yaml: head.yaml,
    definition: head,
    workspace: head.compiled.pipeline.workspace,
    inputs: head.compiled.pipeline.inputs ?? {},
  };
}

const proposalDigest = (yaml: string) => Bun.CryptoHasher.hash("sha256", yaml, "hex");

function triggerFor(
  tx: ReadTx,
  project: ProjectId,
  part: TriggerPart,
  target: Row<"pipelines"> | undefined,
  source: Row<"pipelines"> | undefined,
  markers: Record<string, unknown>,
  repository?: string,
  origin?: string,
) {
  const kind = part === "validationTrigger" ? "github" : "run";
  const saved = id<"trigger">().safeParse(markers[part]).data;
  const rows = target
    ? tx
        .table("triggers")
        .find({ project, pipeline: target.id, kind })
        .filter((item) => item.removedAt === undefined)
    : [];
  const remembered = rows.find(({ id }) => id === saved);
  if (remembered) return { row: remembered, ambiguous: false };
  const matching = rows.filter((row) => {
    if (kind === "run") return !!source && row.runSource === source.id;
    const settings = githubSettings.safeParse(row.settings).data;
    return (
      settings &&
      settings.repository === repository &&
      configuredOrigin(tx, settings.connection) === origin &&
      settings.filter.kinds.includes("pr") &&
      ["opened", "updated"].every((action) =>
        (settings.filter.actions ?? validationActions).some((value) => value === action),
      ) &&
      Object.entries(validationPaths).every(
        ([input, path]) =>
          settings.paths[input] === path ||
          (input === "event_repository" && settings.paths[input] === undefined),
      )
    );
  });
  return { row: matching.length === 1 ? matching[0] : undefined, ambiguous: matching.length > 1 };
}

function inventory(
  tx: ReadTx,
  project: ProjectId,
  containsSecret: (text: string) => boolean,
  scoped: boolean,
) {
  const saved = record(tx.table("settings").get(key(project))?.value);
  const markers = record(saved.pipelines);
  const triggerMarkers = record(saved.triggers);
  const build = pipelineFor(tx, project, "build", markers);
  const validate = pipelineFor(tx, project, "validate", markers);
  const fix = pipelineFor(tx, project, "fix", markers);
  const pending = setupChoices.safeParse(saved.pending ?? saved.choices).data;
  const repos = trusted(tx, project).flatMap((entry) =>
    listedRepo(entry) && !entry.provider ? [entry.url] : [],
  );
  const active = connections(tx);
  const workspace = validate?.workspace ?? build?.workspace ?? fix?.workspace;
  const selected = trusted(tx, project).find(
    (entry) => listedRepo(entry) && !entry.provider && entry.id === saved.trustedId,
  );
  const repository = workspace?.repo ?? (listedRepo(selected) ? selected.url : repos[0]);
  const validationTarget = validate?.workspace?.repo ?? repository;
  const targetOrigin = validationTarget && URL.parse(validationTarget)?.origin;
  const targetRepo = validationTarget && repositoryOf(validationTarget, targetOrigin || undefined);
  const validation = triggerFor(
    tx,
    project,
    "validationTrigger",
    validate?.row,
    undefined,
    triggerMarkers,
    targetRepo && targetRepo.ok ? targetRepo.value.name : undefined,
    targetOrigin || undefined,
  );
  const { row: validationTrigger } = validation;
  const { row: fixTrigger } = triggerFor(
    tx,
    project,
    "fixTrigger",
    fix?.row,
    validate?.row,
    triggerMarkers,
  );
  const candidate =
    workspace?.connection ?? validationTrigger?.settings.connection ?? pending?.connection;
  const connection = candidate === "public" ? undefined : candidate;
  const read = (role: SetupPipeline, current: typeof build) =>
    current && !containsSecret(current.yaml)
      ? pipelineChoices(role, current.definition.compiled, current.definition.modelLists)
      : undefined;
  const buildChoices = read("build", build);
  const validationChoices = read("validate", validate);
  const fixChoices = read("fix", fix);
  const pipelineSettings = { build: buildChoices, validate: validationChoices, fix: fixChoices };
  const live: SetupChoices = { ...fixChoices, ...buildChoices, ...validationChoices };
  if (validationChoices && Bun.deepEquals(live.checks, live.validationChecks))
    delete live.validationChecks;
  const bot = tx.table("telegram_bot").get("telegram");
  const defaults = recipeOf({
    ...pending,
    ...live,
    repository,
    connection:
      typeof connection === "string"
        ? connection
        : scoped
          ? undefined
          : active.find(
              ({ address }) =>
                address === (repository ? URL.parse(repository)?.origin : "https://github.com"),
            )?.name,
    ...(workspace?.ref && { baseBranch: workspace.ref }),
    ...(!live.credentials &&
      !pending?.credentials &&
      !credentialReady(tx, project, { kind: "secret", name: "GITHUB_TOKEN" }) &&
      credentialReady(
        tx,
        project,
        { kind: "login" },
        repository ? URL.parse(repository)?.hostname : undefined,
      ) && { credentials: { kind: "login" as const } }),
    modelList:
      live.modelList ??
      pending?.modelList ??
      (scoped || modelListOf(tx, "building")
        ? "building"
        : (tx
            .table("model_lists")
            .find()
            .find(({ deleted }) => !deleted)?.id ?? "building")),
    validationTrigger:
      validationTrigger?.on ??
      (triggerMarkers.validationTrigger ? false : (pending?.validationTrigger ?? true)),
    fixTrigger:
      fixTrigger?.on ?? (triggerMarkers.fixTrigger ? false : (pending?.fixTrigger ?? true)),
    notifications: {
      telegram:
        projectNotices(tx, project, "telegram") ??
        (bot?.on && (bot.projects === "all" || bot.projects.includes(project)) ? bot.notices : []),
      browser: projectNotices(tx, project, "browser") ?? ["failed", "waiting"],
    },
  });
  return {
    defaults,
    active,
    repos,
    markers,
    triggerMarkers,
    build,
    validate,
    fix,
    pipelineSettings,
    validationTrigger,
    fixTrigger,
    validationAmbiguous: validation.ambiguous,
  };
}

function validationTriggerNeed(data: ReturnType<typeof inventory>) {
  if (!data.validate?.row.on) return "Set up and enable the validation pipeline.";
  if (data.validationAmbiguous) return "More than one trigger matches. Choose one to keep.";
  if (!data.validationTrigger)
    return "Add a GitHub pull request trigger to the validation pipeline.";
  if (!data.validationTrigger.on) return "Turn on the GitHub pull request trigger.";
  const settings = githubSettings.safeParse(data.validationTrigger.settings).data;
  if (!settings)
    return "Check the GitHub trigger's repository, connection, filters and input mappings.";
  const url = data.validate.workspace?.repo ?? data.defaults.repository;
  const origin = url && URL.parse(url)?.origin;
  const repo = url && repositoryOf(url, origin || undefined);
  const connection = data.active.find(({ name }) => name === settings.connection);
  if (!connection) return "Choose an active GitHub connection for the trigger.";
  if (
    repo &&
    repo.ok &&
    (settings.repository !== repo.value.name || connection.address !== repo.value.origin)
  )
    return `Set the trigger's repository and connection to match ${repo.value.url}.`;
  const branch = data.validate.workspace?.ref ?? data.defaults.baseBranch;
  if (settings.filter.baseBranch && settings.filter.baseBranch !== branch)
    return `Set the trigger to accept pull requests targeting ${branch}, the validator's base branch.`;
  if (!settings.filter.kinds.includes("pr"))
    return "Add pull requests to the trigger's event kinds.";
  if (settings.filter.commentBeginsWith)
    return "Remove the comment filter so the trigger accepts pull requests.";
  const actions = settings.filter.actions;
  const missing = ["opened", "updated"].filter(
    (action) => actions && !actions.some((value) => value === action),
  );
  if (missing.length)
    return `Add the missing pull request actions to the trigger: ${missing.join(", ")}.`;
  for (const [name, path] of Object.entries(validationPaths)) {
    if (name === "event_repository" && settings.paths[name] === undefined) continue;
    if (settings.paths[name] !== path) return `Map the trigger input "${name}" to "${path}".`;
  }
  return missingTriggerInput(data.validate.inputs, settings.paths);
}

function fixTriggerNeed(data: ReturnType<typeof inventory>) {
  if (!data.fix?.row.on || !data.validate?.row.on)
    return "Set up and enable the validation and fixer pipelines.";
  if (!data.fixTrigger) return "Add a run trigger to the fixer pipeline.";
  if (!data.fixTrigger.on) return "Turn on the fixer's run trigger.";
  const parsed = readRunTrigger(data.fixTrigger.settings);
  if (!parsed.ok) return parsed.problems[0]?.text ?? "Check the fixer's run trigger settings.";
  const { source, endings, inputs } = parsed.value;
  if (source !== data.validate.row.id || data.fixTrigger.runSource !== source)
    return "Choose the validation pipeline as the source.";
  if (!endings.includes("failed")) return "Add failed to the endings that start the fixer.";
  for (const [name, binding] of Object.entries(fixInputs)) {
    if (!Bun.deepEquals(inputs[name], binding))
      return `Restore the fixer's trigger mapping for "${name}".`;
  }
  return missingTriggerInput(data.fix.inputs, inputs);
}

function writingSecret(tx: ReadTx, project: ProjectId, name: string) {
  const matches = tx
    .table("secrets")
    .find({ name })
    .filter((item) => item.removedAt === undefined);
  const selected =
    matches.find((row) => row.project === project) ??
    matches.find((row) => row.project === undefined);
  return selected?.on ? selected : undefined;
}

function writingLogin(tx: ReadTx, project: ProjectId, name?: string, host = "github.com") {
  return tx
    .table("tool_logins")
    .find({ tool: "gh", enabled: true })
    .find(
      (row) =>
        row.folder &&
        row.projects.includes(project) &&
        (row.host ?? "github.com") === host &&
        (name ? row.name === name : row.defaults.includes(project)),
    );
}

function credentialReady(
  tx: ReadTx,
  project: ProjectId,
  credentials: Recipe["credentials"],
  host?: string,
) {
  return credentials.kind === "secret"
    ? !!writingSecret(tx, project, credentials.name)
    : !!writingLogin(tx, project, credentials.name, host);
}

async function githubAccount(origin: string, token: string) {
  try {
    const user = await responseObject(
      await fetch(githubApi(origin) + "/user", {
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      }),
    );
    return user.type === "User" && numericId(user.id) ? user.id : undefined;
  } catch {
    return undefined;
  }
}

const ownerCredential =
  "Choose the GitHub owner account ID and a writing credential signed in to that account. For an organisation repository, enter the ID of the owner’s GitHub user account.";

const webhookPermissions = "GitHub connection: Webhooks write to install the webhook";
const writePermissions = "Pipeline GitHub credential: Contents and Pull requests write";

const readPermissions =
  "GitHub connection: Metadata, Contents and Pull requests read, with access to verify collaborators and text editors";

class SetupRefusal {
  constructor(readonly answer: Result<never>) {}
}

export function projectSetup(ports: Ports, all: () => Services): Actions {
  const { store, clock, vault } = ports;
  const allowed = (tx: ReadTx, who: Caller, action: keyof Actions, project: ProjectId) =>
    accessRules.can(who, action, { owner: ownerOf(tx)?.id, project }) === "yes";

  function getRepo(tx: ReadTx, recipe: Recipe) {
    const connection = connections(tx).find(({ name }) => name === recipe.connection);
    const repo = recipe.repository
      ? repositoryOf(recipe.repository, connection?.address)
      : undefined;
    return {
      repo,
      connection:
        !repo || (repo.ok && connection?.address === repo.value.origin) ? connection : undefined,
    };
  }

  function writer(tx: ReadTx, project: ProjectId, recipe: Recipe, host?: string, open = false) {
    if (recipe.credentials.kind === "login") {
      const login = writingLogin(tx, project, recipe.credentials.name, host);
      return { account: login?.accountId };
    }
    const secret = writingSecret(tx, project, recipe.credentials.name);
    if (!secret || !vault) return {};
    const proof = { id: secret.id, version: secret.version, host, owner: recipe.ownerAccountId };
    const remembered = tx.table("settings").get(key(project))?.value;
    if (recipe.ownerAccountId && Bun.deepEquals(record(remembered).writer, proof))
      return { account: String(recipe.ownerAccountId), proof };
    return {
      proof,
      token: open
        ? openSecrets(tx, vault, [{ id: secret.id, as: secret.name, version: secret.version }])?.[0]
            ?.value
        : undefined,
    };
  }

  function savedPipelineNeeds(
    tx: ReadTx,
    project: ProjectId,
    current: NonNullable<ReturnType<typeof pipelineFor>>,
    settings: SetupChoices | undefined,
    verifiedRepository?: string,
  ) {
    const missing: { detail: string; where: string }[] = [];
    const add = (detail: string, where: string) => missing.push({ detail, where });
    const compiled = current.definition.compiled;
    const services = all();
    if (!current.row.on) add("Turn on this pipeline.", "Project → Pipelines");
    const workspace = current.workspace;
    const url = workspace && URL.parse(workspace.repo);
    if (workspace) {
      const { repo, connection } = workspace;
      const repository = repositoryOf(repo, configuredOrigin(tx, connection));
      if (
        !repository.ok ||
        (repository.value.url !== verifiedRepository &&
          !repoEntry(tx, project, repository.value.url))
      )
        add(`Verify the repository ${repo}.`, trustedRepositories);
      if (connection && connection !== "public") {
        const checkout = services.connections.forCheckout(tx, connection, url?.origin ?? "");
        if (!checkout.ok || !connections(tx).some(({ name }) => name === connection))
          add(
            `Choose an active GitHub connection named "${connection}" for this repository.`,
            connectionSettings,
          );
      }
    }
    const steps = compiled.steps.flatMap(({ step }) => (step.type === "approval" ? [] : [step]));
    const secrets = new Set(steps.flatMap((step) => step.secrets ?? []));
    for (const name of secrets) {
      const secret = writingSecret(tx, project, name);
      const where = connectionSettings + " → Secrets";
      const purpose =
        settings?.credentials?.kind === "secret" && settings.credentials.name === name
          ? " for this pipeline's writing credential"
          : "";
      if (!secret) add(`Add or enable secret "${name}"${purpose}.`, where);
      else if (!openSecrets(tx, vault, [{ id: secret.id, version: secret.version, as: name }]))
        add(
          `Secret "${name}" could not be opened. Check the master key or save the secret again.`,
          where,
        );
    }
    const logins = tx.table("tool_logins").find();
    const tools = tx.table("tool_definitions").find();
    for (const step of steps) {
      for (const tool of step.tools ?? []) {
        const found = resolveTools([tool], project, logins, step.id, tools);
        if (!found.ok) {
          for (const problem of found.problems) add(problem.text, toolSettings);
          continue;
        }
        for (const ref of found.value) {
          if (!ref.id) continue;
          const login = logins.find(({ id }) => id === ref.id);
          if (!login?.enabled || !login.folder)
            add(`Sign in to the ${ref.tool} login "${ref.name}".`, toolSettings);
          else if (
            ref.tool === "gh" &&
            settings?.credentials?.kind === "login" &&
            (login.name === settings.credentials.name || !settings.credentials.name)
          ) {
            if (url && (login.host ?? "github.com") !== url.hostname)
              add(`Choose a GitHub writing login for ${url.hostname}.`, toolSettings);
            if (settings.ownerAccountId && login.accountId !== String(settings.ownerAccountId))
              add(
                `Sign in to "${ref.name}" as GitHub account ${settings.ownerAccountId}.`,
                toolSettings,
              );
          }
        }
      }
    }
    const makers = services.agents.check(compiled);
    if (!makers.ok) for (const problem of makers.problems) add(problem.text, modelSettings);
    return missing;
  }

  function state(tx: ReadTx, project: ProjectId, scoped: boolean): SetupState {
    const hasSecret = knownSecretIn(tx, vault);
    const data = inventory(tx, project, hasSecret, scoped);
    const { defaults: choices } = data;
    const { repo, connection } = getRepo(tx, choices);
    const ready = repo?.ok && listedRepo(repoEntry(tx, project, repo.value.url));
    const needs: SetupNeed[] = [];
    const need = (part: SetupNeed["part"], ready: boolean, detail: string, where: string) =>
      needs.push({ part, ready, detail, where });
    need(
      "repository",
      !!ready,
      ready ? "This repository is trusted." : "Choose and verify a GitHub repository.",
      trustedRepositories,
    );
    need(
      "connection",
      !!connection,
      connection ? connection.name : "Add an active GitHub connection for this repository.",
      connectionSettings,
    );
    const credential = writer(tx, project, choices, repo?.ok ? repo.value.host : undefined);
    const checkedInPipeline =
      !!repo?.ok && repo.value.origin !== "https://github.com" && !!credential.proof;
    const writing =
      !!choices.ownerAccountId &&
      (credential.account === String(choices.ownerAccountId) || checkedInPipeline);
    need(
      "credentials",
      writing,
      writing
        ? checkedInPipeline
          ? writePermissions +
            ". The pipeline checks the GitHub account before using the credential."
          : writePermissions
        : ownerCredential,
      credentialSettings,
    );
    const modelLists = tx
      .table("model_lists")
      .find()
      .filter(({ deleted }) => !deleted)
      .map(({ id }) => id);
    const list = modelListOf(tx, choices.modelList);
    const makerNeeds = Object.fromEntries(
      choices.pipelines.map((role) => [role, makerNeed(role, choices, list)]),
    );
    const missingMakers = [...new Set(Object.values(makerNeeds).filter(Boolean))];
    need(
      "models",
      !!list && missingMakers.length === 0,
      missingMakers.length
        ? missingMakers.join(" ")
        : (list?.name ?? "Choose a model list for the makers."),
      modelSettings,
    );
    const pipelines: SetupState["pipelines"] = {};
    for (const role of setupPipelines) {
      const current = data[role];
      const edited = current?.edited ?? false;
      if (current)
        pipelines[role] = {
          id: current.row.id,
          on: current.row.on,
          edited,
          repository: current.workspace?.repo,
          connection: current.workspace?.connection,
          baseBranch: current.workspace?.ref,
          choices: data.pipelineSettings[role],
        };
      if (current) {
        const missing = savedPipelineNeeds(tx, project, current, data.pipelineSettings[role]);
        need(
          role,
          !missing.length,
          [...new Set(missing.map(({ detail }) => detail))].join(" ") ||
            (edited ? "This pipeline has its own edits." : pipelineNames[role]),
          [...new Set(missing.map(({ where }) => where))].join(". ") || "Project → Pipelines",
        );
        continue;
      }
      const makers = makerNeeds[role];
      const requirements = [
        !writing && ownerCredential,
        makers,
        !ready && "Verify a GitHub repository.",
        choices.connection && !connection && "Choose an active GitHub connection.",
      ].filter(Boolean);
      const destinations = [
        !writing && credentialSettings,
        makers && modelSettings,
        !ready && trustedRepositories,
        choices.connection && !connection && connectionSettings,
      ].filter(Boolean);
      need(
        role,
        false,
        requirements.join(" ") || "Save this pipeline from project setup.",
        destinations.join(". ") || "Project → Pipelines",
      );
    }
    const validationProblem = validationTriggerNeed(data);
    const fixProblem = fixTriggerNeed(data);
    need(
      "validationTrigger",
      !validationProblem,
      validationProblem ??
        "Runs for matching pull requests on opening and on new commits. Shared-account text may need the owner's confirmation.",
      validationTriggerSettings,
    );
    need(
      "fixTrigger",
      !fixProblem,
      fixProblem ?? "Runs after a failed validation that checked a commit.",
      fixTriggerSettings,
    );
    need(
      "idea",
      data.build?.row.on === true,
      data.build?.row.on
        ? "Choose Build a feature when starting a run from an idea."
        : "Set up and enable Build a feature to start it from an idea.",
      "Project → Ideas",
    );
    const bot = tx.table("telegram_bot").get("telegram");
    const telegram = !!(bot?.on && bot.account);
    need(
      "telegram",
      telegram,
      telegram
        ? "Telegram is linked."
        : "Turn on Telegram and link an account to receive project notifications.",
      notificationSettings,
    );
    const user = ownerOf(tx)?.id;
    const browser = !!(user && tx.table("push_subscriptions").find({ user }, { limit: 1 }).length);
    need(
      "browser",
      browser,
      browser
        ? "Browser notifications are enabled."
        : "Enable notifications on the browser that should receive them.",
      notificationSettings,
    );
    const webhook = data.validationTrigger?.on
      ? hookView(ports, tx, data.validationTrigger)
      : undefined;
    need(
      "webhook",
      webhook?.state === "connected",
      webhook?.reason ??
        (webhook?.state === "pending"
          ? "Runvo is setting up the GitHub webhook."
          : webhook
            ? "GitHub sends pull request events to this address."
            : "Set up the GitHub validation trigger first."),
      "GitHub → Repository settings → Webhooks",
    );
    const names = [
      ...new Set(
        tx
          .table("secrets")
          .find()
          .filter(({ project: scope }) => scope === project || (!scoped && !scope))
          .map(({ name }) => name),
      ),
    ];
    const credentials: SetupState["options"]["credentials"] = [
      ...names.map((name) => ({ kind: "secret" as const, name })),
      { kind: "login" },
    ];
    for (const login of tx.table("tool_logins").find({ tool: "gh", enabled: true })) {
      if (login.projects.includes(project) && login.folder)
        credentials.push({ kind: "login", name: login.name });
    }
    const options = {
      repositories: data.repos,
      connections: scoped ? [] : data.active.map(({ name, address }) => ({ name, address })),
      credentials: credentials.filter((choice) =>
        credentialReady(tx, project, choice, repo?.ok ? repo.value.host : undefined),
      ),
      modelLists: scoped ? [] : modelLists,
      endings: setupEndings,
    };
    const triggers: SetupState["triggers"] = {};
    for (const part of ["validationTrigger", "fixTrigger"] as const) {
      const row = data[part];
      if (row && !hasSecret(JSON.stringify(row.settings)))
        triggers[part] = { id: row.id, on: row.on, settings: row.settings };
    }
    const notificationsConfigured = (["telegram", "browser"] as const).some(
      (channel) => projectNotices(tx, project, channel) !== undefined,
    );
    return {
      choices,
      options,
      needs,
      pipelines,
      triggers,
      provider,
      notificationsConfigured,
      ...(webhook && { webhook }),
    };
  }

  function plan(
    tx: ReadTx,
    project: ProjectId,
    recipe: Recipe,
    verifiedId: number | undefined,
    who: Caller,
    input: SetupChoices,
    writing: boolean,
    proof: ReturnType<typeof writer>["proof"],
    apply?: Tx,
  ): Result<SetupSave> {
    const data = inventory(tx, project, knownSecretIn(tx, vault), scopedProgram(who));
    const { repo, connection } = getRepo(tx, recipe);
    if (repo && !repo.ok) return repo;
    const repository = repo?.value;
    const choices: SetupChoices = { ...recipe, ...(repository && { repository: repository.url }) };
    const changes: SetupChange[] = [];
    const report = (
      part: SetupChange["part"],
      status: SetupChange["status"],
      reason?: string,
      target?: SetupChange["id"],
      field?: SetupChange["field"],
    ) =>
      changes.push({
        part,
        status,
        ...(reason && { reason }),
        ...(target && { id: target }),
        ...(field && { field }),
      });
    const answer: SetupSave = { choices, changes, pipelines: {}, triggers: [], permissions: [] };
    const exists = repository && repoEntry(tx, project, repository.url);
    const trustedId = listedRepo(exists) ? exists.id : verifiedId;
    const repoReady = trustedId !== undefined;
    if (listedRepo(exists)) report("repository", "unchanged");
    else if (repository && verifiedId !== undefined) {
      const before = trusted(tx, project);
      const legacy = before.includes(repository.url);
      report("repository", legacy ? "changed" : "made");
      if (apply) {
        put(apply, trustedReposKey(project), [
          ...before.filter((item) => item !== repository.url),
          { url: repository.url, origin: repository.origin, id: verifiedId },
        ]);
        changed(apply, clock.now(), "projects", who.actor);
      }
    } else
      report(
        "repository",
        "skipped",
        repository ? "GitHub did not verify the repository." : "Choose a GitHub repository.",
      );
    report(
      "connection",
      connection ? "unchanged" : "skipped",
      connection ? undefined : "Add a GitHub connection in Settings.",
    );
    report("credentials", writing ? "unchanged" : "skipped", writing ? undefined : ownerCredential);
    const list = modelListOf(tx, recipe.modelList);
    report(
      "models",
      list ? "unchanged" : "skipped",
      list ? undefined : "Choose a saved list in Agents.",
    );
    const hasSecret = knownSecretIn(tx, vault);
    const differs = (name: keyof SetupChoices) =>
      !Bun.deepEquals(recipe[name], data.defaults[name]);
    const pipelines = { build: data.build?.row, validate: data.validate?.row, fix: data.fix?.row };
    const usable = new Map<SetupPipeline, Record<string, InputRule>>();
    const unmet = new Map<SetupPipeline, string>();
    const markers = { ...data.markers };
    for (const role of setupPipelines) {
      const saved = data[role];
      if (!recipe.pipelines.includes(role)) {
        report(role, "skipped", "Left out of setup.", saved?.row.id);
        continue;
      }
      const edited = saved?.edited ?? false;
      let effective = recipe;
      if (repository) {
        const settings =
          saved && !edited && !hasSecret(saved.yaml)
            ? pipelineChoices(role, saved.definition.compiled, saved.definition.modelLists)
            : {};
        const workspace = saved && !edited ? saved.workspace : undefined;
        const savedRepository =
          workspace?.repo &&
          repositoryOf(workspace.repo, configuredOrigin(tx, workspace.connection));
        const target =
          !differs("repository") && savedRepository && savedRepository.ok
            ? savedRepository.value
            : repository;
        const unchanged = Object.fromEntries(
          Object.entries(settings).filter(([key]) => {
            const name = setupChoices.keyof().parse(key);
            if (name === "validationReviewers" && input.validationReviewers === null) return false;
            if (
              name === "validationChecks" &&
              data.defaults.validationChecks === undefined &&
              differs("checks")
            )
              return false;
            return !differs(name);
          }),
        );
        effective = recipeOf({
          ...recipe,
          ...unchanged,
          ...(workspace?.ref && !differs("baseBranch") && { baseBranch: workspace.ref }),
          ...(workspace?.connection &&
            !differs("connection") && { connection: workspace.connection }),
        });
        const effectiveList =
          effective.modelList === recipe.modelList ? list : modelListOf(tx, effective.modelList);
        const yaml = pipelineYaml(role, target, effective, effectiveList?.levels);
        answer.pipelines[role] = { yaml };
        if (saved && edited && saved.yaml !== yaml && !hasSecret(saved.yaml))
          answer.pipelines[role].existingYaml = saved.yaml;
      }
      const draft = answer.pipelines[role];
      if (saved && edited && draft?.yaml !== saved.yaml) {
        report(
          role,
          "skipped",
          "This pipeline was edited by hand. Compare the proposed YAML in the pipeline editor.",
          saved.row.id,
        );
        if (apply && draft) {
          const marker = record(markers[role]);
          markers[role] = {
            id: saved.row.id,
            version: marker.id === saved.row.id ? marker.version : undefined,
            proposal: proposalDigest(draft.yaml),
          };
        }
        const missing = savedPipelineNeeds(
          tx,
          project,
          saved,
          data.pipelineSettings[role],
          repoReady ? repository?.url : undefined,
        );
        if (missing.length)
          unmet.set(role, [...new Set(missing.map(({ detail }) => detail))].join(" "));
        if (
          !missing.length &&
          saved.workspace?.repo === repository?.url &&
          saved.workspace?.ref === recipe.baseBranch &&
          (saved.workspace?.connection ?? "public") === (recipe.connection ?? "public") &&
          (role !== "validate" ||
            Object.keys(validationPaths).every((input) => Object.hasOwn(saved.inputs, input))) &&
          (role !== "fix" ||
            ["pull_request", "commit", "validation_body", "validated"].every((input) =>
              Object.hasOwn(saved.inputs, input),
            ))
        )
          usable.set(role, saved.inputs);
        continue;
      }
      const needed = makerNeed(
        role,
        effective,
        effective.modelList === recipe.modelList ? list : modelListOf(tx, effective.modelList),
      );
      if (!draft || !repoReady || !writing || needed || (recipe.connection && !connection)) {
        report(
          role,
          "skipped",
          !repoReady
            ? "Verify a GitHub repository first."
            : !writing
              ? ownerCredential
              : (needed ?? "Choose an active GitHub connection."),
          saved?.row.id,
          !repoReady
            ? "repository"
            : !writing
              ? "credentials"
              : needed
                ? "modelList"
                : "connection",
        );
        continue;
      }
      const checked = all().pipelines.prepareSave(tx, project, draft.yaml, saved?.row);
      if (!checked.ok) {
        report(role, "skipped", checked.problems[0]?.text, saved?.row.id, "checks");
        continue;
      }
      if (!saved || saved.row.on) usable.set(role, checked.value.compiled.pipeline.inputs ?? {});
      const status = !saved ? "made" : saved.yaml === draft.yaml ? "unchanged" : "changed";
      report(role, status, undefined, saved?.row.id);
      if (apply && status !== "unchanged") {
        const result = checked.value.save(apply, who);
        if (!result.ok) throw new SetupRefusal(result);
        const row = apply.table("pipelines").get(result.value.id);
        if (!row) throw Error("The pipeline was not saved.");
        pipelines[role] = row;
        markers[role] = { id: row.id, version: row.version };
      } else if (apply && saved?.accepted) {
        markers[role] = { id: saved.row.id, version: saved.row.version };
      }
    }

    const triggerMarkers = { ...data.triggerMarkers };
    let webhookStatus: SetupChange["status"] = "unchanged";
    const triggers = (part: TriggerPart) => {
      const validation = part === "validationTrigger";
      const role = validation ? "validate" : "fix";
      const prior = data[part];
      const on =
        recipe[part] &&
        recipe.pipelines.includes(role) &&
        (validation || recipe.pipelines.includes("validate"));
      const priorSettings = prior?.settings;
      const { source: _priorSource, ...fixSettings } = priorSettings ?? {};
      const priorSourceRow = prior?.runSource && tx.table("pipelines").get(prior.runSource);
      const source =
        priorSourceRow && priorSourceRow.removedAt === undefined
          ? priorSourceRow.id
          : data.validate?.row.id;
      const repositoryChanged = recipe.repository !== data.defaults.repository;
      const connectionChanged = recipe.connection !== data.defaults.connection;
      const branchChanged = recipe.baseBranch !== data.defaults.baseBranch;
      const settings: Record<string, unknown> = validation
        ? {
            ...priorSettings,
            name: priorSettings?.name ?? triggerName,
            repository:
              !priorSettings || repositoryChanged
                ? (repository?.name ?? "")
                : priorSettings.repository,
            connection:
              !priorSettings || connectionChanged
                ? (recipe.connection ?? "")
                : priorSettings.connection,
            filter: priorSettings
              ? {
                  ...record(priorSettings.filter),
                  ...(branchChanged && { baseBranch: recipe.baseBranch }),
                }
              : {
                  kinds: ["pr"],
                  actions: validationActions,
                  sameRepository: true,
                  baseBranch: recipe.baseBranch,
                },
            paths: priorSettings?.paths ?? validationPaths,
          }
        : {
            ...fixSettings,
            ...(source !== undefined && { source }),
            endings: priorSettings?.endings ?? ["failed"],
            inputs: priorSettings?.inputs ?? fixInputs,
          };
      const trigger: SetupSave["triggers"][number] = {
        part,
        pipeline: role,
        settings: !on && prior ? prior.settings : settings,
        on,
        ...(!validation &&
          settings.source === undefined && { sourcePipeline: "validate" as const }),
      };
      answer.triggers.push(trigger);
      if (validation && on && data.validationAmbiguous)
        return report(
          part,
          "skipped",
          `More than one trigger matches. Choose one to keep in ${validationTriggerSettings}.`,
          undefined,
          part,
        );
      if (!on && !prior) return report(part, "skipped", "Left out of setup.");
      if (on && (!usable.has(role) || (validation ? !connection : !usable.has("validate")))) {
        if (validation && prior?.on) {
          answer.webhook = hookView(ports, tx, prior);
          if (apply) queueHook(ports, apply, prior);
        }
        return report(
          part,
          "skipped",
          unmet.get(role) ??
            (!validation ? unmet.get("validate") : undefined) ??
            "Set up the enabled pipelines and their connection first.",
          prior?.id,
        );
      }
      if (
        on &&
        !validation &&
        data.fix &&
        source &&
        runTriggerLoops(tx, project, data.fix.row.id, source, prior?.id)
      )
        return report(
          part,
          "skipped",
          "This trigger would make a loop between pipelines.",
          prior?.id,
          part,
        );
      const oldWorkspace = data.validate?.workspace?.repo;
      const oldConnection =
        (oldWorkspace && URL.parse(oldWorkspace)?.origin) ||
        (prior && configuredOrigin(tx, prior.settings.connection));
      const moveHook = !!(
        validation &&
        prior &&
        on &&
        (prior.settings.repository !== settings.repository ||
          (connectionChanged && oldConnection && oldConnection !== connection?.address))
      );
      const status = !prior
        ? "made"
        : !moveHook && prior.on === on && (!on || Bun.deepEquals(prior.settings, settings))
          ? "unchanged"
          : "changed";
      const rules = usable.get(role);
      if (on && rules && status !== "unchanged") {
        if (validation) {
          if (!vault)
            throw new SetupRefusal(refuse("unavailable", "The master key is unavailable."));
          const checked = repositoryTriggerSettings(
            tx,
            "github",
            settings,
            rules,
            priorSettings?.paths,
          );
          if (!checked.ok) throw new SetupRefusal(checked);
        }
        const missing = missingTriggerInput(
          rules,
          record(validation ? settings.paths : settings.inputs),
        );
        if (missing) throw new SetupRefusal(refuse("invalid", missing, { field: part }));
      }
      report(part, status, undefined, prior?.id);
      if (validation && on) {
        webhookStatus = moveHook ? "changed" : prior ? "unchanged" : "made";
        answer.webhook =
          prior && status === "unchanged"
            ? hookView(ports, tx, prior)
            : publicHookOrigin(ports)
              ? { state: "pending", events: hookEvents }
              : { state: "manual", events: hookEvents, reason: missingPublicHook };
      }
      if (!apply) return;
      if (!on && prior && status !== "unchanged") {
        apply.table("triggers").replace(prior, { ...prior, on: false });
        changed(apply, clock.now(), "triggers", who.actor);
        return;
      }
      const target = pipelines[role];
      if (!target || !on) return;
      let row = prior;
      if (status !== "unchanged") {
        const input = {
          id: moveHook ? undefined : prior?.id,
          pipeline: target.id,
          kind: validation ? ("github" as const) : ("run" as const),
          on,
          settings: validation
            ? settings
            : { ...settings, source: settings.source ?? pipelines.validate?.id },
        };
        const saved = validation
          ? all().triggers.saveRepositoryIn(apply, who, input)
          : saveRunTrigger(apply, clock, who, input);
        if (!saved.ok) throw new SetupRefusal(saved);
        if (moveHook && prior)
          apply.table("triggers").replace(prior, { ...prior, on: false, removedAt: clock.now() });
        row = "row" in saved.value ? saved.value.row : saved.value;
      }
      if (row) triggerMarkers[part] = row.id;
      if (validation && row) queueHook(ports, apply, row);
    };
    triggers("validationTrigger");
    triggers("fixTrigger");

    report(
      "idea",
      usable.has("build") ? "unchanged" : "skipped",
      usable.has("build") ? "Start the build from a saved idea." : "Set up the builder first.",
    );
    for (const channel of ["telegram", "browser"] as const) {
      const before = projectNotices(tx, project, channel);
      if (!input.notifications?.[channel]) {
        report(channel, "unchanged", before ? undefined : "Follows notification defaults.");
        continue;
      }
      const endings = [...new Set(recipe.notifications[channel])].sort();
      const status = Bun.deepEquals(before, endings) ? "unchanged" : before ? "changed" : "made";
      report(channel, status);
      if (apply && status !== "unchanged") {
        saveProjectNotices(apply, project, channel, endings);
        changed(apply, clock.now(), "projects", who.actor);
      }
    }
    if (connection) answer.permissions.push(readPermissions);
    if (recipe.pipelines.length) answer.permissions.push(writePermissions);
    if (recipe.statusContext && recipe.pipelines.includes("validate"))
      answer.permissions.push("Pipeline GitHub credential: Commit statuses read");
    if (recipe.validationTrigger && recipe.pipelines.includes("validate"))
      answer.permissions.push(webhookPermissions);
    if (answer.webhook)
      report(
        "webhook",
        answer.webhook.state === "manual" ? "skipped" : webhookStatus,
        answer.webhook.reason,
      );
    else report("webhook", "skipped", "Set up the GitHub validation trigger first.");
    if (apply) {
      // Store generated version references and preferences only for parts without saved settings.
      const pending: SetupChoices = {};
      const represented: SetupChoices = {};
      for (const role of setupPipelines) {
        const row = pipelines[role];
        const version = row && apply.table("pipeline_versions").get(`${row.id}/${row.version}`);
        if (version)
          Object.assign(
            represented,
            pipelineChoices(role, version.compiled, version.modelLists),
            version.compiled.pipeline.workspace?.connection && {
              connection: version.compiled.pipeline.workspace.connection,
            },
            version.compiled.pipeline.workspace?.ref && {
              baseBranch: version.compiled.pipeline.workspace.ref,
            },
          );
      }
      for (const name of setupChoices.keyof().options) {
        if (
          ["repository", "notifications", "pipelines", "validationTrigger", "fixTrigger"].includes(
            name,
          )
        )
          continue;
        if (
          represented[name] === undefined &&
          choices[name] !== undefined &&
          !Bun.deepEquals(choices[name], recipeOf({})[name])
        ) {
          Object.assign(pending, { [name]: choices[name] });
        }
      }
      if (recipe.pipelines.length !== setupPipelines.length) pending.pipelines = recipe.pipelines;
      if (!triggerMarkers.validationTrigger && !recipe.validationTrigger)
        pending.validationTrigger = false;
      if (!triggerMarkers.fixTrigger && !recipe.fixTrigger) pending.fixTrigger = false;
      const preferencesChanged = put(apply, key(project), {
        ...(Object.keys(pending).length && { pending }),
        pipelines: markers,
        triggers: triggerMarkers,
        ...(trustedId !== undefined && { trustedId }),
        ...(writing && proof && { writer: proof }),
      });
      const applied = changes
        .filter(({ status }) => status === "made" || status === "changed")
        .map(({ part, status }) => `${part} ${status}`);
      if (preferencesChanged && !applied.length) applied.push("preferences changed");
      for (const change of applied) {
        apply.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "project.setup_save",
          about: `${project} ${change}`,
          allowed: true,
        });
      }
    }
    return ok(answer);
  }

  async function save(
    who: Caller,
    project: ProjectId,
    input: SetupChoices,
    dry: boolean,
  ): Promise<Result<SetupSave>> {
    const action = dry ? "project.setup_preview" : "project.setup_save";
    if (!dry && (all().system.standby() || all().system.locked()))
      return refuse("paused", "Go live and unlock Runvo before saving setup.");
    const prepared = store.read((tx) => {
      if (!allowed(tx, who, action, project)) return denied();
      if (!projectOf(tx, project)) return missing();
      const containsSecret = knownSecretIn(tx, vault);
      if (containsSecret(JSON.stringify(input))) {
        const sensitive = Object.entries(input).find(([, value]) =>
          containsSecret(JSON.stringify(value) ?? ""),
        );
        return refuse("invalid", "Use credential names in setup choices.", {
          field: sensitive?.[0],
        });
      }
      const scoped = scopedProgram(who);
      const current = inventory(tx, project, containsSecret, scoped);
      const origin = input.repository && URL.parse(input.repository)?.origin;
      const previous = current.active.find(({ name }) => name === current.defaults.connection);
      const connectionName =
        input.connection ??
        (origin && previous?.address !== origin
          ? scoped
            ? undefined
            : current.active.find(({ address }) => address === origin)?.name
          : current.defaults.connection);
      const target = input.repository ?? current.defaults.repository;
      const repoChanged =
        target
          ?.replace(/\.git\/?$/i, "")
          .replace(/\/$/, "")
          .toLowerCase() !== current.defaults.repository?.toLowerCase();
      const recipe = recipeOf({
        ...current.defaults,
        ...input,
        notifications: { ...current.defaults.notifications, ...input.notifications },
        connection: connectionName,
        ownerAccountId:
          input.ownerAccountId === undefined && !repoChanged
            ? current.defaults.ownerAccountId
            : input.ownerAccountId,
      });
      const checked = checkRecipe(recipe);
      if (!checked.ok) return checked;
      const { repo, connection: connected } = getRepo(tx, recipe);
      if (repo && !repo.ok) return repo;
      const policy =
        connected && repo?.ok
          ? all().connections.forCheckout(tx, connected.name, repo.value.origin)
          : undefined;
      return ok({
        recipe: { ...recipe, ...(repo?.ok && { repository: repo.value.url }) },
        repo: repo?.value,
        readable: !connected || policy?.ok,
        token: policy?.ok ? policy.value.value : undefined,
        connected,
        pinned: repo?.ok && repoEntry(tx, project, repo.value.url),
      });
    });
    if (!prepared.ok) return prepared;
    const { recipe, repo, readable, pinned, connected, token } = prepared.value;
    const metadata =
      repo && readable && (!pinned || (!recipe.ownerAccountId && recipe.pipelines.length))
        ? await githubRepository(repo.origin, "/" + repo.name, token)
        : undefined;
    const actual = numericId(metadata?.id) ? metadata.id : undefined;
    const owner = record(metadata?.owner);
    if (
      !recipe.ownerAccountId &&
      owner.type === "User" &&
      numericId(owner.id) &&
      (!listedRepo(pinned) || pinned.id === actual)
    )
      recipe.ownerAccountId = owner.id;
    // A connection is bound to its configured host. Writing secrets have no host
    // binding. For Enterprise, the generated scripts check the account at execution.
    const enterprise = !!repo && repo.origin !== "https://github.com";
    const candidate = store.read((tx) => writer(tx, project, recipe, repo?.host, !enterprise));
    const checkedAccount =
      candidate.account ??
      (repo &&
      (pinned || actual !== undefined) &&
      recipe.ownerAccountId &&
      recipe.pipelines.length &&
      candidate.token
        ? String(await githubAccount(repo.origin, candidate.token))
        : undefined);
    const perform = (tx: ReadTx, apply?: Tx) => {
      if (!allowed(tx, who, action, project)) return denied();
      if (!projectOf(tx, project)) return missing();
      if (connected && !pinned) {
        const latest = tx.table("connections").get(connected.id);
        if (!latest?.on || latest.version !== connected.version || latest.removedAt !== undefined)
          return refuse("changed_meanwhile", "The GitHub connection changed. Try setup again.", {
            field: "connection",
          });
      }
      const latestWriter = writer(tx, project, recipe, repo?.host);
      const matched =
        latestWriter.account ??
        (latestWriter.proof && Bun.deepEquals(latestWriter.proof, candidate.proof)
          ? checkedAccount
          : undefined);
      const writing =
        !!recipe.ownerAccountId &&
        (matched === String(recipe.ownerAccountId) || (enterprise && !!latestWriter.proof));
      return plan(
        tx,
        project,
        recipe,
        actual,
        who,
        input,
        writing,
        enterprise ? undefined : latestWriter.proof,
        apply,
      );
    };
    if (all().system.standby() || all().system.locked())
      return refuse("paused", "Go live and unlock Runvo before saving setup.");
    try {
      return dry ? store.read(perform) : store.change((tx) => perform(tx, tx));
    } catch (error) {
      if (error instanceof SetupRefusal) return error.answer;
      throw error;
    }
  }

  return {
    async "project.setup"(who, { project }) {
      return store.read((tx) =>
        !allowed(tx, who, "project.setup", project)
          ? denied()
          : projectOf(tx, project)
            ? ok(state(tx, project, scopedProgram(who)))
            : missing(),
      );
    },
    async "project.setup_look"(who, { project, repository, connection, branch }) {
      const prepared = store.read((tx) => {
        if (!allowed(tx, who, "project.setup_look", project)) return denied();
        if (!projectOf(tx, project)) return missing();
        const recipe = recipeOf({
          repository,
          connection:
            connection ??
            inventory(tx, project, knownSecretIn(tx, vault), scopedProgram(who)).defaults
              .connection,
        });
        const selected = getRepo(tx, recipe);
        if (!selected.repo?.ok)
          return (
            selected.repo ??
            refuse("invalid", "Choose a GitHub repository.", { field: "repository" })
          );
        const repo = selected.repo.value;
        const pinned = repoEntry(tx, project, repo.url);
        if (!listedRepo(pinned))
          return refuse("not_allowed", "Add this GitHub repository to the trusted list first.", {
            field: "checks",
          });
        if (connection && !selected.connection)
          return refuse("invalid", "Choose an active GitHub connection for this repository.", {
            field: "connection",
          });
        const credentials =
          selected.connection &&
          all().connections.forCheckout(tx, selected.connection.name, repo.origin);
        if (credentials && !credentials.ok) return credentials;
        return ok({ repo, pinned, token: credentials?.value.value });
      });
      if (!prepared.ok) return prepared;
      const { repo, pinned, token } = prepared.value;
      const actual = await githubRepositoryId(repo.origin, `/${repo.name}`, token);
      if (pinned.id !== actual)
        return refuse("unavailable", "GitHub did not verify the trusted repository.", {
          field: "checks",
        });
      return lookAtRepository(repo.origin, repo.name, token, branch);
    },
    async "project.setup_preview"(who, { project, choices, draftCommands }) {
      if (draftCommands === undefined) return save(who, project, choices, true);
      return store.read((tx) => {
        if (!allowed(tx, who, "project.setup_save", project)) return denied();
        if (!projectOf(tx, project)) return missing();
        const secret = draftCommands.findIndex(knownSecretIn(tx, vault));
        if (secret >= 0)
          return refuse("invalid", "Use credential names in setup choices.", {
            field: `draftCommands.${secret}`,
          });
        return ok({ choices: {}, changes: [], pipelines: {}, triggers: [], permissions: [] });
      });
    },
    "project.setup_save": (who, { project, choices }) => save(who, project, choices, false),
  };
}
