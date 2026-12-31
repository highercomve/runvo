import {
  type SetupChoices,
  type SetupPart,
  type SetupSave,
  type SetupState,
  setupCheckLimit,
  setupChoices,
  setupEndings,
  setupPipelines,
} from "@runvo/api";
import type { Client } from "@runvo/client";
import { containsKnowledgeSecret, type Problem, type ProjectId, parseRepoUrl } from "@runvo/core";
import { box } from "./box";
import type {
  Device,
  SetupChangeView,
  SetupDraftStore,
  SetupScreen,
  SetupScreenState,
  SetupStep,
} from "./interfaces";
import { openNotifications } from "./notifications";

const steps = [
  { id: "repository", name: "Repository", question: "Which repository?" },
  { id: "work", name: "Work", question: "What should Runvo do?" },
  { id: "checks", name: "Checks", question: "How is the project checked?" },
  { id: "models", name: "Models", question: "Who should do the work?" },
  { id: "notifications", name: "Notifications", question: "How should Runvo reach you?" },
  { id: "summary", name: "Summary", question: "What will setup do?" },
] as const;

export const setupLabels = {
  repository: "Trusted repository",
  connection: "GitHub connection",
  credentials: "Writing credential",
  models: "Model list",
  build: "Build features",
  validate: "Check pull requests",
  fix: "Fix what the check found",
  validationTrigger: "Start checks on pull requests",
  fixTrigger: "Start fixes after a failed check",
  idea: "Start a build from an idea",
  telegram: "Telegram notifications",
  browser: "Browser notifications",
  webhook: "GitHub webhook",
} satisfies Record<SetupPart, string>;

export const setupWork = {
  build: {
    detail: "Turns an idea into a pull request.",
    needs: "Needs a writing credential and a model list.",
  },
  validate: {
    detail: "Reviews a pull request and runs the checks.",
    needs:
      "Needs a writing credential and two different agents in the model list. Automatic starts also need a GitHub connection.",
  },
  fix: {
    detail: "Makes corrections when a check fails.",
    needs:
      "Needs a writing credential and a model list. Automatic fixes also need the check pipeline.",
  },
};

export const setupEndingLabels = {
  failed: "Failed",
  succeeded: "Succeeded",
  waiting: "Waiting for you",
  stopped: "Stopped",
  unclear: "Unclear",
  couldnt_check: "Couldn’t check",
};

const triggers = ["validationTrigger", "fixTrigger"] as const;
export function setupInventory(inventory: SetupState) {
  const items = { ...inventory.pipelines, ...inventory.triggers };
  return [...setupPipelines, ...triggers, "telegram" as const].map((part) => {
    const item = part === "telegram" ? undefined : items[part];
    const ready = inventory.needs.find((need) => need.part === part)?.ready;
    const status =
      item?.on === false
        ? "Turned off"
        : !item && part !== "telegram"
          ? "Missing"
          : ready === false
            ? "Needs attention"
            : "Set up";
    return {
      part,
      label: setupLabels[part],
      status: part === "telegram" && !ready ? "Missing" : status,
    };
  });
}

const statusWords = {
  preview: {
    made: "Will be made",
    changed: "Will change",
    unchanged: "Will stay as it is",
    skipped: "Will be skipped",
  },
  saved: { made: "Made", changed: "Changed", unchanged: "Unchanged", skipped: "Skipped" },
};

function changeView(answer: SetupSave, inventory: SetupState, saved: boolean): SetupChangeView[] {
  return answer.changes.map((change) => {
    const { part } = change;
    const route =
      part === "validationTrigger" ? "validate" : part === "fixTrigger" ? "fix" : undefined;
    const pipeline =
      route ?? (part === "build" || part === "validate" || part === "fix" ? part : undefined);
    return {
      part,
      status: change.status,
      reason: change.reason,
      statusText: statusWords[saved ? "saved" : "preview"][change.status],
      label: setupLabels[part],
      pipeline: pipeline && inventory.pipelines[pipeline]?.id,
      trigger:
        route && inventory.triggers[route === "validate" ? "validationTrigger" : "fixTrigger"]?.id,
    };
  });
}

function stepFor(field: string | undefined, fallback: SetupStep): SetupStep {
  const name = field?.split(/[.[]/)[0];
  if (name === "notifications") return "notifications";
  if (name && ["modelList", "buildReviewers", "validationReviewers"].includes(name))
    return "models";
  if (
    name &&
    [
      "pipelines",
      "merge",
      "browserTry",
      "browserStart",
      "browserAddress",
      "validationTrigger",
      "fixTrigger",
    ].includes(name)
  )
    return "work";
  if (
    name &&
    [
      "image",
      "install",
      "checks",
      "validationChecks",
      "protectedPaths",
      "commitName",
      "commitEmail",
    ].includes(name)
  )
    return "checks";
  if (
    name &&
    ["repository", "connection", "credentials", "baseBranch", "ownerAccountId"].includes(name)
  )
    return "repository";
  return fallback;
}

type Progress = Partial<Record<SetupStep, boolean>>;
/** `lost`: steps with a choice that wasn't kept, until the owner has been told. */
type Draft = {
  step: SetupStep;
  progress: Progress;
  edits: SetupChoices;
  looked: boolean;
  lost: SetupStep[];
};

function plain(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

const textFields = [
  "repository",
  "baseBranch",
  "image",
  "install",
  "commitName",
  "commitEmail",
  "browserStart",
  "browserAddress",
] as const;
const checkFields = ["checks", "validationChecks"] as const;
const fieldMessages: Record<string, string> = {
  repository: "Enter a GitHub repository address.",
  image: "Enter an image to use for the checks.",
  commitName: "Enter a name for commits.",
  commitEmail: "Enter an email address for commits.",
  ownerAccountId: "Enter a positive whole number for the GitHub owner account ID.",
  install: "Enter an install command of up to 16,000 characters.",
  protectedPaths: "Enter up to 100 protected paths, each up to 250 characters.",
};

const lostMessages: Partial<Record<SetupStep, string>> = {
  repository:
    "Runvo did not keep the repository address, because it seems to contain a secret. Enter it without a password or token.",
  work: "Runvo could not keep the browser check settings. Enter them again using stand-in values.",
  checks:
    "Runvo could not keep every command. Enter what is missing, and use a secret by its name, such as $NPM_TOKEN.",
};

function canStartFix(choices: SetupChoices) {
  return Boolean(choices.pipelines?.includes("fix") && choices.pipelines.includes("validate"));
}

function canAddCheck(choices: SetupChoices, field: (typeof checkFields)[number]) {
  return (choices[field]?.length ?? 0) < setupCheckLimit;
}

function readEdits(raw: unknown): SetupChoices {
  const rest = plain(raw);
  const edits: SetupChoices = {};
  // Keep incomplete fields, too. The API validates them when making a preview.
  for (const field of textFields) {
    if (typeof rest[field] === "string") edits[field] = rest[field];
    delete rest[field];
  }
  for (const field of checkFields) {
    const checks = rest[field];
    if (Array.isArray(checks)) {
      edits[field] = checks.flatMap((value: unknown) => {
        const { name, command, ...other } = plain(value);
        return typeof name === "string" && typeof command === "string"
          ? [
              {
                name,
                command,
                ...(typeof other.image === "string" && { image: other.image }),
                ...(typeof other.memory === "string" && { memory: other.memory }),
                ...(typeof other.readOnly === "boolean" && { readOnly: other.readOnly }),
              },
            ]
          : [];
      });
    }
    delete rest[field];
  }
  if (Array.isArray(rest.protectedPaths))
    edits.protectedPaths = rest.protectedPaths.filter(
      (entry): entry is string => typeof entry === "string",
    );
  delete rest.protectedPaths;
  for (const key of setupChoices.keyof().options) {
    if (!(key in rest)) continue;
    const value = setupChoices.shape[key].safeParse(rest[key]);
    if (value.success) Object.assign(edits, { [key]: value.data });
  }
  return edits;
}

function readDraft(keep?: SetupDraftStore): Draft {
  try {
    const restored: unknown = JSON.parse(keep?.get() ?? "{}");
    const raw = plain(restored);
    const progress = plain(raw.progress);
    const { edits, lost } = storageEdits(readEdits(raw.edits));
    const before: unknown[] = Array.isArray(raw.lost) ? raw.lost : [];
    return {
      step: steps.find(({ id }) => id === raw.step)?.id ?? "repository",
      progress: Object.fromEntries(
        steps.flatMap(({ id }) => (typeof progress[id] === "boolean" ? [[id, progress[id]]] : [])),
      ),
      edits,
      looked: raw.looked === true,
      lost: steps.flatMap(({ id }) => (lost.includes(id) || before.includes(id) ? [id] : [])),
    };
  } catch {
    return { step: "repository", progress: {}, edits: {}, looked: false, lost: [] };
  }
}

function repoKey(address?: string) {
  return address
    ?.trim()
    .replace(/\.git\/?$/i, "")
    .replace(/\/$/, "")
    .toLowerCase();
}

function choicesWith(inventory: SetupState | undefined, edits: SetupChoices): SetupChoices {
  const before = inventory?.choices;
  const repository = edits.repository ?? before?.repository;
  const origin = originOf(repository);
  const connection =
    origin && origin !== originOf(before?.repository)
      ? inventory?.options.connections.find(({ address }) => address === origin)?.name
      : before?.connection;
  return {
    ...before,
    ...edits,
    connection: edits.connection ?? connection,
    ownerAccountId:
      edits.ownerAccountId !== undefined
        ? edits.ownerAccountId
        : repoKey(repository) === repoKey(before?.repository)
          ? before?.ownerAccountId
          : undefined,
    notifications: { ...before?.notifications, ...edits.notifications },
  };
}

const secretName = String.raw`(?:token|secret|password|api[_-]?key)[\w-]*(?<!file|path)`;
const secretValue = String.raw`['"]?(?!(?:true|false|[01])(?:[\s'"]|$)|id=|\.{1,2}/)[^$\s'"\x60&|;<>-]`;
/** A secret's value next to its name. A path, a script's name or a variable such as $NPM_TOKEN is none. */
const secretShapes = [
  String.raw`(?<![\w$\x7b-])[\w-]*${secretName}(?:=|\s+=\s+|:\s+)${secretValue}`,
  String.raw`(?<![\w$\x7b-])[\w-]*${secretName}:(?=[^\s'"]*\d)[^$\s'"]{8,}`,
  String.raw`(?:^|\s)-[\w-]*${secretName}\s+${secretValue}`,
  String.raw`\bset\s+\S*${secretName}\s+${secretValue}`,
  String.raw`${secretName}\s+['"]?(?=[a-z\d+=~-]*\d)[a-z\d+=~-]{20,}`,
  String.raw`[?&#](?:key|sig|signature|code|auth)=[^$\s'"]`,
  String.raw`://(?!git@)(?:[^\s/@:]*:)?[^\s/@:$][^\s/@:]*@`,
  String.raw`\bauthorization\s*:\s*(?:bearer|basic)\s+[^$\s'"]`,
].map((shape) => new RegExp(shape, "i"));

/** What may be kept, and the steps that lost something. A check stays without its command, so that setup never goes on without it. */
function storageEdits(
  draft: SetupChoices,
  refused?: Set<string>,
): { edits: SetupChoices; lost: SetupStep[] } {
  const edits = { ...draft };
  const lost: SetupStep[] = [];
  const sensitive = (value = "") =>
    value !== "" &&
    (refused?.has(value) ||
      containsKnowledgeSecret(value, () => false) ||
      secretShapes.some((shape) => shape.test(value)));

  const safe = (value: string) => {
    if (!sensitive(value)) return value;
    if (!lost.includes("checks")) lost.push("checks");
    return "";
  };
  if (
    edits.repository &&
    (sensitive(edits.repository) || /(?:\/\/(?!git@)|:)[^/]*@|[?#].*=/.test(edits.repository))
  ) {
    delete edits.repository;
    lost.push("repository");
  }
  if (edits.install && !safe(edits.install)) delete edits.install;
  for (const field of ["browserStart", "browserAddress"] as const) {
    if (!sensitive(edits[field])) continue;
    delete edits[field];
    if (!lost.includes("work")) lost.push("work");
  }
  for (const field of checkFields) {
    if (!edits[field]) continue;
    edits[field] = edits[field].map((check) => ({
      ...check,
      name: safe(check.name),
      command: safe(check.command),
      ...(check.image !== undefined && { image: safe(check.image) }),
      ...(check.memory !== undefined && { memory: safe(check.memory) }),
    }));
  }
  return { edits, lost };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function originOf(address?: string) {
  const repository = parseRepoUrl(address?.trim() ?? "");
  return repository.ok
    ? repository.value.url.split("/", 3).join("/").toLowerCase().replace(/:443$/, "")
    : undefined;
}

const credentialKey = (value: SetupChoices["credentials"]) =>
  value && `${value.kind}:${value.name ?? ""}`;

export function openSetup(
  client: Client,
  project: ProjectId,
  keep?: SetupDraftStore,
  device?: Device,
): SetupScreen {
  const inventory = client.watch("project.setup", { project });
  const lists = client.watch("agent.model_lists", {});
  const notifications = device && openNotifications(client, device);
  const draft = readDraft(keep);
  let problems: Partial<Record<SetupStep, string[]>> = Object.fromEntries(
    draft.lost.map((step) => [step, [lostMessages[step]]]),
  );
  let routed = "";
  let preview: SetupSave | undefined;
  let saved: SetupSave | undefined;
  let inventoryAtSave: SetupState | undefined;
  let busy: SetupScreenState["busy"];
  let closed = false;
  let screenedCommands: string | undefined;
  let checkingCommands: string | undefined;
  let lastStored: string | undefined;
  const refused = new Set<string>();

  function publish() {
    if (!closed) view.set(read());
  }

  /** Commands are kept once the server knows no secret in them. `leaving`: keep unanswered ones too; the next opening asks again. */
  function storeDraft(leaving = false) {
    if (!keep) return;
    const { edits, lost } = storageEdits(draft.edits, refused);
    const { install, checks, validationChecks, browserStart, browserAddress, ...other } = edits;
    const commands = JSON.stringify({
      install,
      checks,
      validationChecks,
      browserStart,
      browserAddress,
    });
    const waiting = commands !== "{}" && commands !== screenedCommands;
    const heldBack = waiting && !leaving;
    if (closed && keep.get() !== lastStored) return;
    const pending: SetupStep[] = [];
    if (heldBack && (install !== undefined || checks || validationChecks)) pending.push("checks");
    if (heldBack && (browserStart !== undefined || browserAddress !== undefined))
      pending.push("work");
    lastStored = JSON.stringify({
      ...draft,
      edits: heldBack ? other : edits,
      lost: [...new Set([...draft.lost, ...lost, ...pending])],
    });
    keep.set(lastStored);
    if (leaving || commands === checkingCommands) return;
    checkingCommands = commands;
    if (!waiting) return;
    const draftCommands = [
      install ?? "",
      ...[...(checks ?? []), ...(validationChecks ?? [])].flatMap(
        ({ name, command, image, memory }) => [name, command, image ?? "", memory ?? ""],
      ),
    ];
    if (browserStart !== undefined) draftCommands.push(browserStart);
    if (browserAddress !== undefined) draftCommands.push(browserAddress);
    void client
      .call("project.setup_preview", { project, choices: {}, draftCommands })
      .then((result) => {
        if (checkingCommands !== commands) return;
        if (result.ok) screenedCommands = commands;
        else {
          const problem = result.problems[0];
          if (problem?.code !== "invalid") return;
          const text =
            draftCommands[Number(problem.at?.field?.match(/^draftCommands\.(\d+)$/)?.[1])];
          for (const value of text === undefined ? draftCommands : [text]) refused.add(value);
        }
        storeDraft();
      });
  }

  function remember() {
    storeDraft();
    publish();
  }

  function read(): SetupScreenState {
    const loaded = inventory.now();
    const current = loaded.is === "ready" ? loaded.value : undefined;
    const choices = choicesWith(current, draft.edits);
    const models = lists.now();
    const selected =
      models.is === "ready" && models.value.find(({ name }) => name === choices.modelList);
    const credentials = current?.options.credentials ?? [];
    const connection = current?.options.connections.some(
      ({ name, address }) =>
        name === choices.connection &&
        (!choices.repository || address === originOf(choices.repository)),
    );
    const report = saved ?? preview;
    const trusted = Boolean(
      current?.options.repositories.some(
        (address) => repoKey(address) === repoKey(choices.repository),
      ),
    );
    const unchangedWriter =
      current &&
      ["credentials", "repository", "ownerAccountId"].every(
        (field) => !Object.hasOwn(draft.edits, field),
      );
    const writerNeed = current?.needs.find(({ part }) => part === "credentials");
    const credentialSelected = credentials.some(
      (item) => credentialKey(item) === credentialKey(choices.credentials),
    );
    const writing = unchangedWriter
      ? writerNeed?.ready
      : credentialSelected &&
        report?.changes.some(
          ({ part, status }) => part === "credentials" && status === "unchanged",
        );
    const browser = notifications?.now();
    const needs: SetupScreenState["needs"] = [];
    const need = (
      part: SetupPart,
      destination: SetupScreenState["needs"][number]["destination"],
      label: string,
    ) => {
      needs.push({
        detail: current?.needs.find((item) => item.part === part && !item.ready)?.detail ?? "",
        destination,
        label,
      });
    };

    if (current) {
      if (draft.step === "repository") {
        if (!connection) need("connection", "connection", "Add a GitHub connection");
        if (!writing) {
          needs.push({
            detail:
              (unchangedWriter && writerNeed?.detail) ||
              (credentialSelected
                ? "Setup will check which account this credential writes as."
                : ""),
            destination: "secret",
            label: credentialSelected ? "Manage writing secrets" : "Add a writing secret",
          });
          needs.push({
            detail: "",
            destination: "login",
            label:
              choices.credentials?.kind === "login" && credentialSelected
                ? "Manage GitHub logins"
                : "Add a GitHub login",
          });
        }
      }
      if (draft.step === "checks" && choices.repository && !trusted)
        needs.push({
          detail:
            "Runvo looks only at repositories you trust. This project's pipelines may then run their code with your secrets.",
          destination: "trusted",
          label: "Manage trusted repositories",
        });
      if (draft.step === "models") need("models", "models", "Change or make a model list");
      if (draft.step === "notifications") {
        if (!current.needs.some(({ part, ready }) => part === "telegram" && ready))
          need("telegram", "notifications", "Set up Telegram");
        if (!browser?.enabled && !browser?.busy) {
          needs.push({
            detail: browser?.blocked ?? browser?.problem ?? "",
            destination: "notifications",
            label: browser && !browser.blocked ? "Enable this browser" : "Notification settings",
          });
        }
      }
    }
    const complete: Record<SetupStep, boolean> = {
      // Whose credential it is only comes out in the summary. A problem there leads back here.
      repository: Boolean(
        choices.repository &&
          choices.baseBranch &&
          connection &&
          (unchangedWriter ? writing : credentialSelected),
      ),
      work: draft.progress.work === true || setupPipelines.some((role) => current?.pipelines[role]),
      checks: draft.progress.checks === true || Boolean(choices.checks?.length),
      models: Boolean(selected),
      notifications:
        draft.progress.notifications === true ||
        Boolean(
          current?.notificationsConfigured ||
            current?.needs.some(
              ({ part, ready }) =>
                part === "telegram" && ready && choices.notifications?.telegram?.length,
            ),
        ),
      summary: Boolean(saved),
    };
    const validation = report?.changes.find(({ part }) => part === "validationTrigger");
    const liveTrigger = current?.triggers.validationTrigger;
    const existing = liveTrigger?.on ? current?.webhook : undefined;
    const existingPreview = validation?.status === "unchanged" || validation?.status === "skipped";
    const usingExisting = saved ? current !== inventoryAtSave : existingPreview;
    const webhook = usingExisting && liveTrigger ? existing : report?.webhook;
    const stateOf = (id: SetupStep) => {
      if (id === draft.step) return "Now";
      if (problems[id]?.length) return "Missing";
      if (draft.progress[id] === undefined && !complete[id]) return "To do";
      return draft.progress[id] !== false && complete[id] ? "Done" : "Missing";
    };
    return {
      inventory: loaded,
      step: draft.step,
      steps: steps.map((step) => ({ ...step, state: stateOf(step.id) })),
      choices,
      credentials,
      models: selected ? [...new Set(selected.levels.flat().map(({ model }) => model))] : [],
      needs,
      gitLab: /gitlab/i.test(choices.repository?.split("/")[2] ?? ""),
      looked: draft.looked,
      trusted,
      browserEnabled: browser?.enabled ?? false,
      canStartFix: canStartFix(choices),
      canAddCheck: {
        checks: canAddCheck(choices, "checks"),
        validationChecks: canAddCheck(choices, "validationChecks"),
      },
      unchanged: Boolean(
        saved && !saved.changes.some(({ status }) => status === "made" || status === "changed"),
      ),
      busy,
      problems: problems[draft.step] ?? [],
      preview,
      saved,
      changes: report && current ? changeView(report, current, Boolean(saved)) : [],
      // Nothing is on its way to GitHub before the owner pressed "Set up".
      webhook:
        draft.step === "summary" &&
        report?.webhook &&
        (usingExisting || saved || webhook?.state !== "pending")
          ? webhook
          : undefined,
    };
  }

  const view = box(read());

  function fail(found: Problem[], fallback: SetupStep) {
    problems = {};
    for (const problem of found) {
      const step = stepFor(problem.at?.field, fallback);
      const messages = problems[step] ?? [];
      if (!messages.includes(problem.text)) problems[step] = [...messages, problem.text];
    }
    const first = found[0];
    draft.step = first ? stepFor(first.at?.field, fallback) : fallback;
    remember();
  }

  function forSend() {
    if (draft.lost.length) {
      const lost = draft.lost.map((step) => ({
        code: "invalid" as const,
        text: lostMessages[step] ?? "",
        at: { field: step },
      }));
      draft.lost = [];
      fail(lost, "summary");
      return;
    }
    const edits = { ...draft.edits };
    if (edits.repository !== undefined) edits.repository = edits.repository.trim();
    if (edits.image !== undefined) edits.image = edits.image.trim();
    if (
      edits.modelList !== undefined &&
      view.now().choices.validationReviewers &&
      edits.validationReviewers === undefined
    )
      edits.validationReviewers = null;
    if (edits.protectedPaths)
      edits.protectedPaths = edits.protectedPaths.map((path) => path.trim()).filter(Boolean);
    const parsed = setupChoices.safeParse(edits);
    if (parsed.success) return parsed.data;
    fail(
      parsed.error.issues.map(({ path, message }) => {
        const field = String(path[0]);
        const text =
          field === "checks" || field === "validationChecks"
            ? "Give each check a command and a name using lowercase letters, digits or hyphens."
            : field === "baseBranch"
              ? "Enter a base branch such as main or release/stable."
              : (fieldMessages[field] ?? message);
        return { code: "invalid", text, at: { field } };
      }),
      "summary",
    );
  }

  function forgetSavedChoices() {
    const loaded = inventory.now();
    if (loaded.is !== "ready" || loaded.value === inventoryAtSave || !saved) return;
    const before = JSON.stringify(draft.edits);
    const current = loaded.value.choices;
    if (
      draft.edits.ownerAccountId === null &&
      saved.choices.ownerAccountId &&
      current.ownerAccountId === saved.choices.ownerAccountId &&
      saved.changes.some(({ part, status }) => part === "credentials" && status === "unchanged")
    )
      delete draft.edits.ownerAccountId;
    for (const field of setupChoices.keyof().options) {
      if (field === "notifications" || !Object.hasOwn(draft.edits, field)) continue;
      if (
        field === "repository"
          ? repoKey(current.repository) === repoKey(draft.edits.repository)
          : same(current[field], draft.edits[field])
      )
        delete draft.edits[field];
    }
    for (const channel of ["telegram", "browser"] as const) {
      const choice = draft.edits.notifications?.[channel];
      if (choice && same([...choice].sort(), [...(current.notifications?.[channel] ?? [])].sort()))
        delete draft.edits.notifications?.[channel];
    }
    if (draft.edits.notifications && !Object.keys(draft.edits.notifications).length)
      delete draft.edits.notifications;
    if (before !== JSON.stringify(draft.edits)) remember();
  }

  function showSkipped(answer: SetupSave) {
    const fields: Partial<Record<SetupPart, keyof SetupChoices>> = {
      repository: "repository",
      connection: "connection",
      credentials: "credentials",
      models: "modelList",
    };
    const needed = Boolean(answer.choices.pipelines?.length);
    const issues = answer.changes.flatMap(({ part, status, field, reason }) => {
      if (status !== "skipped" || !reason) return [];
      const prerequisite =
        needed &&
        (part !== "connection" || answer.choices.connection || answer.choices.validationTrigger);
      const target = field ?? (prerequisite ? fields[part] : undefined);
      return target ? [{ step: stepFor(target, "summary"), reason }] : [];
    });
    for (const { step, reason } of issues) {
      const messages = problems[step] ?? [];
      if (!messages.includes(reason)) problems[step] = [...messages, reason];
    }
    const first = steps.find(({ id }) => problems[id]?.length);
    const key = JSON.stringify(issues);
    if (first && key !== routed) draft.step = first.id;
    routed = key;
  }

  async function report(action: "preview" | "save") {
    const choices = forSend();
    if (!choices) return;
    busy = action;
    problems = {};
    const before = inventory.now();
    publish();
    const result = await client.call(
      action === "save" ? "project.setup_save" : "project.setup_preview",
      { project, choices },
    );
    if (closed) return;
    busy = undefined;
    if (!result.ok) {
      preview = undefined;
      saved = undefined;
      fail(result.problems, "summary");
      return;
    }
    if (action === "save") {
      inventoryAtSave = before.is === "ready" ? before.value : undefined;
      saved = result.value;
      forgetSavedChoices();
      draft.progress.summary = true;
    } else {
      preview = result.value;
      saved = undefined;
    }
    showSkipped(result.value);
    remember();
  }

  async function go(step: SetupStep) {
    if (busy) return;
    const returning = draft.step !== "summary";
    draft.step = step;
    remember();
    if (step === "summary" && ((!saved && !preview) || (returning && routed === "[]" && saved)))
      await report("preview");
  }

  function edit(answers: SetupChoices) {
    if (busy) return;
    const loaded = inventory.now();
    const original = loaded.is === "ready" ? loaded.value.choices : {};
    const choices = view.now().choices;
    const origin = answers.repository && originOf(answers.repository);
    if (
      origin &&
      loaded.is === "ready" &&
      !loaded.value.options.connections.some(
        ({ address, name }) => address === origin && name === choices.connection,
      )
    ) {
      const connection = loaded.value.options.connections.find(
        ({ address }) => address === origin,
      )?.name;
      if (connection) answers = { ...answers, connection };
    }
    if (answers.fixTrigger === true && !canStartFix({ ...choices, ...answers })) {
      answers = { ...answers };
      delete answers.fixTrigger;
    }
    if (checkFields.some((field) => (answers[field]?.length ?? 0) > setupCheckLimit)) return;
    for (const [field, value] of Object.entries(answers)) {
      if (field === "notifications") continue;
      const key = setupChoices.keyof().parse(field);
      if (same(original[key], value)) delete draft.edits[key];
      else Object.assign(draft.edits, { [key]: value });
    }
    if (answers.notifications) {
      const notifications = { ...draft.edits.notifications };
      for (const channel of ["telegram", "browser"] as const) {
        if (answers.notifications[channel] === undefined) continue;
        if (
          same(
            [...(original.notifications?.[channel] ?? [])].sort(),
            [...answers.notifications[channel]].sort(),
          )
        )
          delete notifications[channel];
        else notifications[channel] = answers.notifications[channel];
      }
      if (Object.keys(notifications).length) draft.edits.notifications = notifications;
      else delete draft.edits.notifications;
    }
    preview = undefined;
    saved = undefined;
    for (const field of Object.keys(answers)) {
      const step = stepFor(field, draft.step);
      delete problems[step];
      draft.lost = draft.lost.filter((item) => item !== step);
    }
    routed = "";
    remember();
  }

  const update = () => {
    if (saved) forgetSavedChoices();
    publish();
    if (
      draft.step === "summary" &&
      inventory.now().is === "ready" &&
      !busy &&
      !preview &&
      !saved &&
      !problems.summary?.length
    )
      void report("preview");
  };
  const stops = [
    inventory.changed(update),
    lists.changed(publish),
    ...(notifications ? [notifications.changed(publish)] : []),
  ];
  storeDraft();
  update();

  return {
    now: view.now,
    changed: view.changed,
    edit,
    togglePipeline(role, on) {
      const pipelines = view.now().choices.pipelines ?? [];
      edit({
        pipelines: setupPipelines.filter((item) => (item === role ? on : pipelines.includes(item))),
      });
    },
    toggleNotice(channel, ending, on) {
      const current = view.now().choices.notifications?.[channel] ?? [];
      edit({
        notifications: {
          [channel]: setupEndings.filter((item) => (item === ending ? on : current.includes(item))),
        },
      });
    },
    go,
    async next() {
      if (busy) return;
      draft.progress[draft.step] = true;
      const next = steps[steps.findIndex(({ id }) => id === draft.step) + 1];
      if (next) await go(next.id);
    },
    skip() {
      if (busy) return;
      draft.progress[draft.step] = false;
      const next = steps[steps.findIndex(({ id }) => id === draft.step) + 1];
      if (next) void go(next.id);
      else {
        saved = undefined;
        preview = undefined;
        void go("repository");
      }
    },
    async look() {
      if (busy) return;
      delete problems.repository;
      delete problems.checks;
      const { trusted } = view.now();
      const { repository, connection, baseBranch } = view.now().choices;
      if (!repository?.trim()) {
        fail(
          [
            {
              code: "invalid",
              text: "Choose a GitHub repository first.",
              at: { field: "repository" },
            },
          ],
          "repository",
        );
        return;
      }
      busy = "look";
      publish();
      if (!trusted) {
        const list = await client.call("project.trusted_repos.get", { project });
        const added = list.ok
          ? await client.call("project.trusted_repos.set", {
              project,
              repos: [...list.value.repos, repository.trim()],
            })
          : list;
        if (closed) return;
        if (!added.ok) {
          busy = undefined;
          fail(added.problems, "checks");
          return;
        }
      }
      const result = await client.call("project.setup_look", {
        project,
        repository: repository.trim(),
        connection,
        branch: baseBranch || undefined,
      });
      if (closed) return;
      busy = undefined;
      if (!result.ok) {
        fail(result.problems, "checks");
        return;
      }
      draft.looked = true;
      edit({
        image: result.value.image ?? "",
        install: result.value.install ?? "",
        checks: result.value.checks ?? [],
      });
    },
    async save() {
      if (draft.step !== "summary" || (!preview && !saved) || busy) return;
      await report("save");
    },
    addCheck(field) {
      if (!canAddCheck(view.now().choices, field)) return;
      edit({ [field]: [...(view.now().choices[field] ?? []), { name: "", command: "" }] });
    },
    editCheck(field, index, change) {
      const checks = view.now().choices[field] ?? [];
      edit({
        [field]: checks.flatMap((check, i) =>
          i !== index ? [check] : change ? [{ ...check, ...change }] : [],
        ),
      });
    },
    leave: () => storeDraft(true),
    close() {
      storeDraft(true);
      closed = true;
      for (const stop of stops) stop();
      inventory.close();
      lists.close();
      notifications?.close();
    },
  };
}
