import { githubSettings, type SetupChange, type SetupChoices, type SetupNeed, type SetupPipeline, type SetupSave, type SetupState, setupChoices, setupEndings, setupPipelines } from "@runvo/api";
import { accessRules, type Caller, id, ok, type ProjectId, type Result, readRunTrigger, refuse } from "@runvo/core";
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
import { runTriggerLoops, saveRunTrigger } from "../../triggers/run";
import { projectOf } from "..";
import { lookAtRepository } from "./look";
import { checkRecipe, pipelineNames, pipelineYaml, recipeOf, repositoryOf } from "./pipelines";
import { hookEvents, hookView, publicHookOrigin, queueHook } from "./webhook";

type Actions = Pick<Projects, "project.setup" | "project.setup_look" | "project.setup_preview" | "project.setup_save">;
type TriggerPart = SetupSave["triggers"][number]["part"];
type Recipe = ReturnType<typeof recipeOf>;
const provider = "GitHub pull requests. GitLab merge requests are not supported.";
const triggerName = "Validate new pull request commits";
const validationActions = ["opened", "reopened", "updated"];
const validationPaths = { pull_request: "pr.number", commit: "commit", event_repository: "repository.url", event_body: "pr.body" };
const denied = () => refuse("not_allowed", "This project setup is unavailable to this caller.");
const missing = () => refuse("not_found", "There is no such project.");
const key = (project: ProjectId) => `project_setup:${project}`;

function put(tx: Tx, id: string, value: unknown) {
  const table = tx.table("settings");
  const before = table.get(id);
  if (!before) table.add({ id, value });
  else if (!Bun.deepEquals(before.value, value)) table.replace(before, { id, value });
}

function trusted(tx: ReadTx, project: ProjectId): unknown[] {
  const entries = tx.table("settings").get(trustedReposKey(project))?.value;
  return Array.isArray(entries) ? entries : [];
}

function repoEntry(tx: ReadTx, project: ProjectId, url: string) {
  return trusted(tx, project).find((entry) => listedRepo(entry) && !entry.provider && entry.url.replace(/\.git$/i, "").toLowerCase() === url.toLowerCase());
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

function pipelineFor(tx: ReadTx, project: ProjectId, role: SetupPipeline, markers: Record<string, unknown>) {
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
  const original = row.id === remembered && typeof marker.version === "number" ? tx.table("pipeline_versions").get(`${row.id}/${marker.version}`) : undefined;
  return { row, edited: !original || original.yaml !== head.yaml, yaml: head.yaml, workspace: head.compiled.pipeline.workspace, inputs: head.compiled.pipeline.inputs ?? {} };
}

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
      ["opened", "updated"].every((action) => (settings.filter.actions ?? validationActions).some((value) => value === action)) &&
      Object.entries(validationPaths).every(([input, path]) => settings.paths[input] === path || (input === "event_repository" && settings.paths[input] === undefined))
    );
  });
  return { row: matching.length === 1 ? matching[0] : undefined, ambiguous: matching.length > 1 };
}

function inventory(tx: ReadTx, project: ProjectId) {
  const saved = record(tx.table("settings").get(key(project))?.value);
  const markers = record(saved.pipelines);
  const triggerMarkers = record(saved.triggers);
  const build = pipelineFor(tx, project, "build", markers);
  const validate = pipelineFor(tx, project, "validate", markers);
  const fix = pipelineFor(tx, project, "fix", markers);
  const chosen = setupChoices.safeParse(saved.choices).data;
  const repos = trusted(tx, project).flatMap((entry) => (listedRepo(entry) && !entry.provider ? [entry.url] : []));
  const active = connections(tx);
  const workspace = validate?.workspace ?? build?.workspace ?? fix?.workspace;
  const repository = chosen?.repository ?? workspace?.repo ?? repos[0];
  const validationTarget = validate?.workspace?.repo ?? repository;
  const targetOrigin = validationTarget && URL.parse(validationTarget)?.origin;
  const targetRepo = validationTarget && repositoryOf(validationTarget, targetOrigin || undefined);
  const validation = triggerFor(tx, project, "validationTrigger", validate?.row, undefined, triggerMarkers, targetRepo && targetRepo.ok ? targetRepo.value.name : undefined, targetOrigin || undefined);
  const { row: validationTrigger } = validation;
  const { row: fixTrigger } = triggerFor(tx, project, "fixTrigger", fix?.row, validate?.row, triggerMarkers);
  const candidate = chosen?.connection ?? (workspace?.repo === repository ? (validationTrigger?.settings.connection ?? workspace?.connection) : undefined);
  const connection = candidate === "public" ? undefined : candidate;
  const bot = tx.table("telegram_bot").get("telegram");
  const defaults = recipeOf({
    ...chosen,
    ...(repository && { repository }),
    connection:
      typeof connection === "string" && connection !== "public" ? connection : active.find(({ address }) => address === (repository ? URL.parse(repository)?.origin : "https://github.com"))?.name,
    ...(chosen?.baseBranch === undefined && workspace?.ref && { baseBranch: workspace.ref }),
    ...(chosen?.credentials === undefined &&
      !credentialReady(tx, project, { kind: "secret", name: "GITHUB_TOKEN" }) &&
      credentialReady(tx, project, { kind: "login" }, repository ? URL.parse(repository)?.hostname : undefined) && { credentials: { kind: "login" as const } }),
    modelList:
      chosen?.modelList ??
      (modelListOf(tx, "building")
        ? "building"
        : (tx
            .table("model_lists")
            .find()
            .find(({ deleted }) => !deleted)?.id ?? "building")),
    ...(validationTrigger && { validationTrigger: validationTrigger.on }),
    ...(fixTrigger && { fixTrigger: fixTrigger.on }),
    notifications: {
      telegram: projectNotices(tx, project, "telegram") ?? (bot?.on && (bot.projects === "all" || bot.projects.includes(project)) ? bot.notices : []),
      browser: projectNotices(tx, project, "browser") ?? ["failed", "waiting"],
    },
  });
  return { defaults, active, repos, markers, triggerMarkers, build, validate, fix, validationTrigger, fixTrigger, validationAmbiguous: validation.ambiguous };
}

function writingSecret(tx: ReadTx, project: ProjectId, name: string) {
  const matches = tx
    .table("secrets")
    .find({ name })
    .filter((item) => item.removedAt === undefined);
  const selected = matches.find((row) => row.project === project) ?? matches.find((row) => row.project === undefined);
  return selected?.on ? selected : undefined;
}

function writingLogin(tx: ReadTx, project: ProjectId, name?: string, host = "github.com") {
  return tx
    .table("tool_logins")
    .find({ tool: "gh", enabled: true })
    .find((row) => row.folder && row.projects.includes(project) && (row.host ?? "github.com") === host && (name ? row.name === name : row.defaults.includes(project)));
}

function credentialReady(tx: ReadTx, project: ProjectId, credentials: Recipe["credentials"], host?: string) {
  return credentials.kind === "secret" ? !!writingSecret(tx, project, credentials.name) : !!writingLogin(tx, project, credentials.name, host);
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

const ownerCredential = "Choose the GitHub owner account ID and a writing credential signed in to that account. For an organisation repository, enter the ID of the owner’s GitHub user account.";
function reviewersOf(list: ReturnType<typeof modelListOf>) {
  const candidates = list?.levels.flat() ?? [];
  return candidates.filter((item, index) => candidates.findIndex(({ agent }) => agent === item.agent) === index);
}

const webhookPermissions = "GitHub connection: Webhooks write to install the webhook";
const writePermissions = "Pipeline GitHub credential: Contents and Pull requests write";
const readPermissions = "GitHub connection: Metadata, Contents and Pull requests read, with access to verify collaborators and text editors";

class SetupRefusal {
  constructor(readonly answer: Result<never>) {}
}

export function projectSetup(ports: Ports, all: () => Services): Actions {
  const { store, clock, vault } = ports;
  const allowed = (tx: ReadTx, who: Caller, action: keyof Actions, project: ProjectId) => accessRules.can(who, action, { owner: ownerOf(tx)?.id, project }) === "yes";

  function getRepo(tx: ReadTx, recipe: Recipe) {
    const connection = connections(tx).find(({ name }) => name === recipe.connection);
    const repo = recipe.repository ? repositoryOf(recipe.repository, connection?.address) : undefined;
    return { repo, connection: repo?.ok && connection?.address === repo.value.origin ? connection : undefined };
  }

  function writer(tx: ReadTx, project: ProjectId, recipe: Recipe, host?: string, open = false) {
    if (recipe.credentials.kind === "login") {
      const login = writingLogin(tx, project, recipe.credentials.name, host);
      return { account: login?.accountId };
    }
    const secret = writingSecret(tx, project, recipe.credentials.name);
    if (!secret || !vault) return {};
    const proof = { id: secret.id, version: secret.version, repository: recipe.repository, owner: recipe.ownerAccountId };
    const remembered = tx.table("settings").get(key(project))?.value;
    if (recipe.ownerAccountId && Bun.deepEquals(record(remembered).writer, proof)) return { account: String(recipe.ownerAccountId), proof };
    return { proof, token: open ? openSecrets(tx, vault, [{ id: secret.id, as: secret.name, version: secret.version }])?.[0]?.value : undefined };
  }

  function state(tx: ReadTx, project: ProjectId): SetupState {
    const data = inventory(tx, project);
    const { defaults: choices } = data;
    const { repo, connection } = getRepo(tx, choices);
    const ready = repo?.ok && listedRepo(repoEntry(tx, project, repo.value.url));
    const needs: SetupNeed[] = [];
    const need = (part: SetupNeed["part"], ready: boolean, detail: string, where: string) => needs.push({ part, ready, detail, where });
    need("repository", !!ready, ready ? "This repository is trusted." : "Choose and verify a GitHub repository.", "Project → Trusted repositories");
    need("connection", !!connection, connection ? connection.name : "Add an active GitHub connection for this repository.", "Settings → Connections");
    const writing = !!choices.ownerAccountId && writer(tx, project, choices, repo?.ok ? repo.value.host : undefined).account === String(choices.ownerAccountId);
    need("credentials", writing, writing ? writePermissions : ownerCredential, "Settings → Secrets or Tool logins");
    const modelLists = tx
      .table("model_lists")
      .find()
      .filter(({ deleted }) => !deleted)
      .map(({ id }) => id);
    const list = modelListOf(tx, choices.modelList);
    need("models", !!list, list ? list.name : "Choose a model list for the makers.", "Agents → Model lists");
    const makers = reviewersOf(list);
    const pipelines: SetupState["pipelines"] = {};
    for (const role of setupPipelines) {
      const current = data[role];
      const edited = !!current?.edited && (!repo?.ok || current.yaml !== pipelineYaml(role, repo.value, choices, makers));
      if (current)
        pipelines[role] = {
          id: current.row.id,
          on: current.row.on,
          edited,
          repository: current.workspace?.repo,
          connection: current.workspace?.connection,
          baseBranch: current.workspace?.ref,
        };
      need(role, current?.row.on === true, current ? (edited ? "This pipeline has its own edits." : pipelineNames[role]) : "Save this pipeline from project setup.", "Project → Pipelines");
    }
    const validation = githubSettings.safeParse(data.validationTrigger?.settings).data;
    const receivesCommits = !!(
      data.validationTrigger?.on &&
      data.validate?.row.on &&
      validation?.filter.kinds.includes("pr") &&
      (validation.filter.actions ?? ["opened", "updated"]).includes("opened") &&
      (validation.filter.actions ?? ["opened", "updated"]).includes("updated") &&
      validation.paths.pull_request === "pr.number" &&
      validation.paths.commit === "commit" &&
      validation.paths.event_body === "pr.body"
    );
    const fix = data.fixTrigger && readRunTrigger(data.fixTrigger.settings);
    const followsValidation = !!(
      data.fixTrigger?.on &&
      data.validate?.row.on &&
      data.fix?.row.on &&
      fix?.ok &&
      fix.value.endings.includes("failed") &&
      fix.value.source === data.validate.row.id &&
      Bun.deepEquals(fix.value.inputs.commit, { from: "steps.fetch.output.head" })
    );
    need("validationTrigger", receivesCommits, "Runs for opened, reopened, and updated pull requests. Shared-account text may need the owner's confirmation.", "Project → Triggers");
    need("fixTrigger", followsValidation, "Runs after a failed validation that checked a commit.", "Project → Triggers");
    need("idea", data.build?.row.on === true, "Choose Build a feature when starting a run from an idea.", "Knowledge → Ideas");
    const bot = tx.table("telegram_bot").get("telegram");
    need("telegram", !!(bot?.on && bot.account), "Turn on Telegram and link an account to receive project notifications.", "Settings → Telegram");
    const user = ownerOf(tx)?.id;
    need(
      "browser",
      !!(user && tx.table("push_subscriptions").find({ user }, { limit: 1 }).length),
      "Enable notifications on the browser that should receive them.",
      "Settings → Browser notifications",
    );
    const webhook = data.validationTrigger && hookView(ports, tx, data.validationTrigger);
    need("webhook", webhook?.state === "connected", webhook?.reason ?? "GitHub sends pull request events to this address.", "GitHub → Repository settings → Webhooks");
    const names = [
      ...new Set(
        tx
          .table("secrets")
          .find()
          .filter(({ project: scope }) => !scope || scope === project)
          .map(({ name }) => name),
      ),
    ];
    const credentials: SetupState["options"]["credentials"] = names.map((name) => ({ kind: "secret", name }));
    for (const login of tx.table("tool_logins").find({ tool: "gh", enabled: true })) {
      if (login.projects.includes(project) && login.folder) credentials.push({ kind: "login", name: login.name });
    }
    const options = {
      repositories: data.repos,
      connections: data.active.map(({ name, address }) => ({ name, address })),
      credentials: credentials.filter((choice) => credentialReady(tx, project, choice, repo?.ok ? repo.value.host : undefined)),
      modelLists,
      endings: setupEndings,
    };
    return { choices, options, needs, pipelines, provider, ...(webhook && { webhook }) };
  }

  function plan(
    tx: ReadTx,
    project: ProjectId,
    recipe: Recipe,
    verifiedId: number | undefined,
    who: Caller,
    explicitNotifications: boolean,
    writing: boolean,
    proof: ReturnType<typeof writer>["proof"],
    apply?: Tx,
  ): Result<SetupSave> {
    const data = inventory(tx, project);
    const { repo, connection } = getRepo(tx, recipe);
    if (repo && !repo.ok) return repo;
    const repository = repo?.value;
    const choices: SetupChoices = { ...recipe, ...(repository && { repository: repository.url }) };
    const changes: SetupChange[] = [];
    const report = (part: SetupChange["part"], status: SetupChange["status"], reason?: string, target?: SetupChange["id"]) =>
      changes.push({ part, status, ...(reason && { reason }), ...(target && { id: target }) });
    const answer: SetupSave = { choices, changes, pipelines: {}, triggers: [], permissions: [] };
    const exists = repository && repoEntry(tx, project, repository.url);
    const repoReady = !!(listedRepo(exists) || verifiedId !== undefined);
    if (listedRepo(exists)) report("repository", "unchanged");
    else if (repository && verifiedId !== undefined) {
      const before = trusted(tx, project);
      const legacy = before.includes(repository.url);
      report("repository", legacy ? "changed" : "made");
      if (apply) {
        put(apply, trustedReposKey(project), [...before.filter((item) => item !== repository.url), { url: repository.url, origin: repository.origin, id: verifiedId }]);
        changed(apply, clock.now(), "projects", who.actor);
      }
    } else report("repository", "skipped", repository ? "GitHub did not verify the repository." : "Choose a GitHub repository.");
    report("connection", connection ? "unchanged" : "skipped", connection ? undefined : "Add a GitHub connection in Settings.");
    report("credentials", writing ? "unchanged" : "skipped", writing ? undefined : ownerCredential);
    const list = modelListOf(tx, recipe.modelList);
    report("models", list ? "unchanged" : "skipped", list ? undefined : "Choose a saved list in Agents.");
    const makers = reviewersOf(list);
    const previousRepo = getRepo(tx, data.defaults).repo;
    const previousMakers = reviewersOf(modelListOf(tx, data.defaults.modelList));
    const reviewerCount = new Set((recipe.validationReviewers ?? makers).map(({ agent }) => agent)).size;
    const pipelines = { build: data.build?.row, validate: data.validate?.row, fix: data.fix?.row };
    const usable = new Set<SetupPipeline>();
    const markers = { ...data.markers };
    for (const role of setupPipelines) {
      const saved = data[role];
      if (!recipe.pipelines.includes(role)) {
        report(role, "skipped", "Left out of setup.", saved?.row.id);
        continue;
      }
      const edited = !!saved?.edited && (!previousRepo?.ok || saved.yaml !== pipelineYaml(role, previousRepo.value, data.defaults, previousMakers));
      if (repository) {
        const yaml = pipelineYaml(role, repository, recipe, makers);
        answer.pipelines[role] = { yaml };
        if (saved && edited && saved.yaml !== yaml && !knownSecretIn(tx, vault)(saved.yaml)) answer.pipelines[role].existingYaml = saved.yaml;
      }
      const draft = answer.pipelines[role];
      if (saved && edited && draft?.yaml !== saved.yaml) {
        report(role, "skipped", "This pipeline was edited by hand. Compare the proposed YAML in the pipeline editor.", saved.row.id);
        if (
          writing &&
          saved.row.on &&
          saved.workspace?.repo === repository?.url &&
          saved.workspace?.ref === recipe.baseBranch &&
          (saved.workspace?.connection ?? "public") === (recipe.connection ?? "public") &&
          (role !== "validate" || Object.keys(validationPaths).every((input) => Object.hasOwn(saved.inputs, input))) &&
          (role !== "fix" || ["pull_request", "commit", "validation_body", "validated"].every((input) => Object.hasOwn(saved.inputs, input)))
        )
          usable.add(role);
        continue;
      }
      if (!draft || !repoReady || !writing || !list || (recipe.connection && !connection) || (role === "validate" && reviewerCount < 2)) {
        report(
          role,
          "skipped",
          !repoReady
            ? "Verify a GitHub repository first."
            : !writing
              ? ownerCredential
              : !list
                ? "Add the selected model list first."
                : role === "validate" && reviewerCount < 2
                  ? "The validation model list needs two different makers."
                  : "Choose an active GitHub connection.",
          saved?.row.id,
        );
        continue;
      }
      const checked = all().pipelines.prepareSave(tx, project, draft.yaml, saved?.row);
      if (!checked.ok) {
        report(role, "skipped", checked.problems[0]?.text, saved?.row.id);
        continue;
      }
      if (!saved || saved.row.on) usable.add(role);
      const status = !saved ? "made" : saved.yaml === draft.yaml ? "unchanged" : "changed";
      report(role, status, undefined, saved?.row.id);
      if (apply && status !== "unchanged") {
        const result = checked.value(apply, who);
        if (!result.ok) throw new SetupRefusal(result);
        const row = apply.table("pipelines").get(result.value.id);
        if (!row) throw Error("The pipeline was not saved.");
        pipelines[role] = row;
        markers[role] = { id: row.id, version: row.version };
      } else if (apply && saved?.edited) {
        markers[role] = { id: saved.row.id, version: saved.row.version };
      }
    }

    const triggerMarkers = { ...data.triggerMarkers };
    const triggers = (part: TriggerPart) => {
      const validation = part === "validationTrigger";
      const role = validation ? "validate" : "fix";
      const prior = data[part];
      const on = recipe[part] && recipe.pipelines.includes(role) && (validation || recipe.pipelines.includes("validate"));
      const priorSettings = prior?.settings;
      const settings: Record<string, unknown> = validation
        ? {
            ...priorSettings,
            name: priorSettings?.name ?? triggerName,
            repository: repository?.name ?? "",
            connection: recipe.connection ?? "",
            filter: { ...record(priorSettings?.filter), kinds: ["pr"], actions: validationActions, sameRepository: true, baseBranch: recipe.baseBranch },
            paths: { ...record(priorSettings?.paths), ...validationPaths },
          }
        : {
            ...priorSettings,
            ...(data.validate && { source: data.validate.row.id }),
            endings: ["failed"],
            inputs: {
              ...record(priorSettings?.inputs),
              pull_request: { from: "inputs.pull_request" },
              commit: { from: "steps.fetch.output.head" },
              validation_body: { from: "steps.fetch.output.body" },
              validated: true,
            },
          };
      const trigger: SetupSave["triggers"][number] = {
        part,
        pipeline: role,
        settings: !on && prior ? prior.settings : settings,
        on,
        ...(!validation && settings.source === undefined && { sourcePipeline: "validate" as const }),
      };
      answer.triggers.push(trigger);
      if (validation && on && data.validationAmbiguous) return report(part, "skipped", "More than one trigger matches. Choose one to keep in Project → Triggers.");
      if (!on && !prior) return report(part, "skipped", "Left out of setup.");
      if (on && (!usable.has(role) || (validation ? !connection : !usable.has("validate")))) {
        if (validation && prior?.on) {
          answer.webhook = hookView(ports, tx, prior);
          if (apply) queueHook(ports, apply, prior);
        }
        return report(part, "skipped", "Set up the enabled pipelines and their connection first.", prior?.id);
      }
      if (on && !validation && data.fix && data.validate && runTriggerLoops(tx, project, data.fix.row.id, data.validate.row.id, prior?.id))
        return report(part, "skipped", "This trigger would make a loop between pipelines.", prior?.id);
      const oldWorkspace = data.validate?.workspace?.repo;
      const oldConnection = (oldWorkspace && URL.parse(oldWorkspace)?.origin) || (prior && configuredOrigin(tx, prior.settings.connection));
      const moveHook = !!(validation && prior && on && (prior.settings.repository !== repository?.name || (oldConnection && oldConnection !== connection?.address)));
      const status = !prior ? "made" : !moveHook && prior.on === on && (!on || Bun.deepEquals(prior.settings, settings)) ? "unchanged" : "changed";
      report(part, status, undefined, prior?.id);
      if (validation && on) {
        answer.webhook =
          prior && status === "unchanged"
            ? hookView(ports, tx, prior)
            : publicHookOrigin(ports)
              ? { state: "pending", events: hookEvents }
              : { state: "manual", events: hookEvents, reason: "Turn on the public webhook address in Settings." };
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
          settings: validation ? settings : { ...settings, source: pipelines.validate?.id },
        };
        const saved = validation ? all().triggers.saveRepositoryIn(apply, who, input) : saveRunTrigger(apply, clock, who, input);
        if (!saved.ok) throw new SetupRefusal(saved);
        if (moveHook && prior) apply.table("triggers").replace(prior, { ...prior, on: false, removedAt: clock.now() });
        row = "row" in saved.value ? saved.value.row : saved.value;
        trigger.settings = row.settings;
        delete trigger.sourcePipeline;
      }
      if (row) triggerMarkers[part] = row.id;
      if (validation && row) queueHook(ports, apply, row);
    };
    triggers("validationTrigger");
    triggers("fixTrigger");

    report("idea", usable.has("build") ? "unchanged" : "skipped", usable.has("build") ? "Start the build from a saved idea." : "Set up the builder first.");
    for (const channel of ["telegram", "browser"] as const) {
      const before = projectNotices(tx, project, channel);
      if (!explicitNotifications) {
        report(channel, "unchanged", before ? undefined : "Follows notification defaults.");
        continue;
      }
      const endings = [...new Set(recipe.notifications[channel])].sort();
      const status = !before ? "made" : Bun.deepEquals(before, endings) ? "unchanged" : "changed";
      report(channel, status);
      if (apply && status !== "unchanged") {
        saveProjectNotices(apply, project, channel, endings);
        changed(apply, clock.now(), "projects", who.actor);
      }
    }
    if (connection) answer.permissions.push(readPermissions);
    if (recipe.pipelines.length) answer.permissions.push(writePermissions);
    if (recipe.statusContext && recipe.pipelines.includes("validate")) answer.permissions.push("Pipeline GitHub credential: Commit statuses read");
    if (recipe.validationTrigger && recipe.pipelines.includes("validate")) answer.permissions.push(webhookPermissions);
    if (answer.webhook) report("webhook", answer.webhook.state === "manual" ? "skipped" : data.validationTrigger ? "unchanged" : "made", answer.webhook.reason);
    else report("webhook", "skipped", "Set up the GitHub validation trigger first.");
    if (apply) {
      // These references record which version setup wrote. The live rows are the source of status.
      const { notifications: _notifications, ...preferences } = choices;
      put(apply, key(project), { choices: preferences, pipelines: markers, triggers: triggerMarkers, ...(writing && proof && { writer: proof }) });
      for (const change of changes.filter(({ status }) => status === "made" || status === "changed")) {
        apply
          .table("audit")
          .add({ id: clock.newId(), at: clock.now(), by: who.actor, entry: who.entry, action: "project.setup_save", about: `${project} ${change.part} ${change.status}`, allowed: true });
      }
    }
    return ok(answer);
  }

  async function save(who: Caller, project: ProjectId, input: SetupChoices, dry: boolean): Promise<Result<SetupSave>> {
    const action = dry ? "project.setup_preview" : "project.setup_save";
    if (!dry && (all().system.standby() || all().system.locked())) return refuse("paused", "Go live and unlock Runvo before saving setup.");
    const prepared = store.read((tx) => {
      if (!allowed(tx, who, action, project)) return denied();
      if (!projectOf(tx, project)) return missing();
      if (knownSecretIn(tx, vault)(JSON.stringify(input))) return refuse("invalid", "Use credential names in setup choices.");
      const current = inventory(tx, project);
      const origin = input.repository && URL.parse(input.repository)?.origin;
      const previous = current.active.find(({ name }) => name === current.defaults.connection);
      const connectionName = input.connection ?? (origin && previous?.address !== origin ? current.active.find(({ address }) => address === origin)?.name : current.defaults.connection);
      const target = input.repository ?? current.defaults.repository;
      const repoChanged =
        target
          ?.replace(/\.git\/?$/i, "")
          .replace(/\/$/, "")
          .toLowerCase() !== current.defaults.repository?.toLowerCase();
      const recipe = recipeOf({ ...current.defaults, ...input, connection: connectionName, ownerAccountId: input.ownerAccountId ?? (repoChanged ? undefined : current.defaults.ownerAccountId) });
      const checked = checkRecipe(recipe);
      if (!checked.ok) return checked;
      const { repo, connection: connected } = getRepo(tx, recipe);
      if (repo && !repo.ok) return repo;
      const canVerify = !dry || (who.entry === "app" && !who.key);
      const policy = canVerify && connected && repo?.ok ? all().connections.forCheckout(tx, connected.name, repo.value.origin) : undefined;
      return ok({
        recipe: { ...recipe, ...(repo?.ok && { repository: repo.value.url }) },
        repo: repo?.value,
        canVerify,
        readable: canVerify && (!connected || policy?.ok),
        token: policy?.ok ? policy.value.value : undefined,
        connected,
        pinned: repo?.ok && repoEntry(tx, project, repo.value.url),
      });
    });
    if (!prepared.ok) return prepared;
    const { recipe, repo, readable, pinned, connected, token, canVerify } = prepared.value;
    const metadata = repo && readable && (!pinned || (!recipe.ownerAccountId && recipe.pipelines.length)) ? await githubRepository(repo.origin, "/" + repo.name, token) : undefined;
    const actual = numericId(metadata?.id) ? metadata.id : undefined;
    const owner = record(metadata?.owner);
    if (!recipe.ownerAccountId && owner.type === "User" && numericId(owner.id) && (!listedRepo(pinned) || pinned.id === actual)) recipe.ownerAccountId = owner.id;
    const candidate = store.read((tx) => writer(tx, project, recipe, repo?.host, canVerify));
    const checkedAccount =
      candidate.account ??
      (canVerify && repo && (pinned || actual !== undefined) && recipe.ownerAccountId && recipe.pipelines.length && candidate.token
        ? String(await githubAccount(repo.origin, candidate.token))
        : undefined);
    const perform = (tx: ReadTx, apply?: Tx) => {
      if (!allowed(tx, who, action, project)) return denied();
      if (!projectOf(tx, project)) return missing();
      if (connected && !pinned) {
        const latest = tx.table("connections").get(connected.id);
        if (!latest?.on || latest.version !== connected.version || latest.removedAt !== undefined) return refuse("changed_meanwhile", "The GitHub connection changed. Try setup again.");
      }
      const latestWriter = writer(tx, project, recipe, repo?.host);
      const writing =
        !!recipe.ownerAccountId && (latestWriter.account ?? (latestWriter.proof && Bun.deepEquals(latestWriter.proof, candidate.proof) ? checkedAccount : undefined)) === String(recipe.ownerAccountId);
      return plan(tx, project, recipe, actual, who, input.notifications !== undefined, writing, latestWriter.proof, apply);
    };
    if (dry) return store.read(perform);
    if (all().system.standby() || all().system.locked()) return refuse("paused", "Go live and unlock Runvo before saving setup.");
    try {
      return store.change((tx) => perform(tx, tx));
    } catch (error) {
      if (error instanceof SetupRefusal) return error.answer;
      throw error;
    }
  }

  return {
    async "project.setup"(who, { project }) {
      return store.read((tx) => (!allowed(tx, who, "project.setup", project) ? denied() : projectOf(tx, project) ? ok(state(tx, project)) : missing()));
    },
    async "project.setup_look"(who, { project, repository, connection, branch }) {
      const prepared = store.read((tx) => {
        if (!allowed(tx, who, "project.setup_look", project)) return denied();
        if (!projectOf(tx, project)) return missing();
        const recipe = recipeOf({ repository, connection: connection ?? inventory(tx, project).defaults.connection });
        const selected = getRepo(tx, recipe);
        if (!selected.repo?.ok) return selected.repo ?? refuse("invalid", "Choose a GitHub repository.");
        const repo = selected.repo.value;
        const pinned = repoEntry(tx, project, repo.url);
        if (!listedRepo(pinned)) return refuse("not_allowed", "Add this GitHub repository to the trusted list first.");
        if (connection && !selected.connection) return refuse("invalid", "Choose an active GitHub connection for this repository.");
        const credentials = selected.connection && all().connections.forCheckout(tx, selected.connection.name, repo.origin);
        if (credentials && !credentials.ok) return credentials;
        return ok({ repo, pinned, token: credentials?.value.value });
      });
      if (!prepared.ok) return prepared;
      const { repo, pinned, token } = prepared.value;
      const actual = await githubRepositoryId(repo.origin, `/${repo.name}`, token);
      if (pinned.id !== actual) return refuse("unavailable", "GitHub did not verify the trusted repository.");
      return lookAtRepository(repo.origin, repo.name, token, branch);
    },
    "project.setup_preview": (who, { project, choices }) => save(who, project, choices, true),
    "project.setup_save": (who, { project, choices }) => save(who, project, choices, false),
  };
}
