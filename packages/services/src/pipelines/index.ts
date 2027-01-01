import type { PipelineProposal, PipelineProposalStatus, PipelineView, RunLine } from "@runvo/api";
import {
  type Caller,
  type Compiled,
  ok,
  type Pipeline,
  type PipelineId,
  type ProjectId,
  type ProposalId,
  pipelineText,
  refuse,
  type Value,
  WORKSPACE_LOGIN_WARNING,
} from "@runvo/core";
import type { Ports, ReadTx, Row, Tx, Vault } from "@runvo/ports";
import { copyModelLists } from "../agents/modelLists";
import { checkAgentModel, mapSteps, resolveSavedAgents } from "../agents/saved";
import type { Make, Pipelines } from "../interfaces";
import { allowsPipeline, allowsProject } from "../people";
import { projectOf, unfinished } from "../projects";
import { readyLogin } from "../runs/change";
import { runLineFor } from "../runs/view";
import { stopCheckingStarts } from "../starts/check";
import { changed } from "../system";
import { checkTools } from "../tools";
import { removeSchedulesForPipeline } from "../triggers";
import { catalogOf } from "./catalog";
import { examples } from "./examples";

const PAGE = 50;
type Images = Row<"pipeline_versions">["images"];
const versionId = (pipeline: PipelineId, version: number): string => `${pipeline}/${version}`;
type Proposal = Row<"pipeline_proposals">;

function warningsOf(tx: ReadTx, compiled: Compiled) {
  const hasLogin = (tool: string) => {
    const own = tx.table("tool_definitions").get(tool);
    return !own || own.login !== undefined;
  };
  return compiled.steps.flatMap(({ step }) =>
    step.type !== "approval" &&
    step.workspace !== "none" &&
    step.tools?.some((ref) => hasLogin(typeof ref === "string" ? ref : ref.use))
      ? [{ step: step.id, text: WORKSPACE_LOGIN_WARNING }]
      : [],
  );
}

const proposalStatus = ({
  key: _key,
  keyName: _keyName,
  yaml: _yaml,
  baseYaml: _baseYaml,
  why: _why,
  basedOn: _basedOn,
  ...status
}: Proposal): PipelineProposalStatus => status;

function proposalView(tx: ReadTx, { key: _key, ...row }: Proposal): PipelineProposal {
  return {
    ...row,
    changed: !!row.pipeline && pipelineOf(tx, row.pipeline)?.version !== row.basedOn,
  };
}

export const savedInputsKey = (pipeline: PipelineId): string => `saved_inputs:${pipeline}`;
export type SavedInputEntry = { name: string; values: Record<string, Value>; revision?: string };

export function savedInputsOf(tx: ReadTx, pipeline: PipelineId): SavedInputEntry[] {
  const raw = tx.table("settings").get(savedInputsKey(pipeline))?.value;
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is SavedInputEntry =>
    Boolean(
      entry &&
        typeof entry === "object" &&
        typeof entry.name === "string" &&
        entry.values &&
        typeof entry.values === "object",
    ),
  );
}

function pipelineOf(tx: ReadTx, id: PipelineId): Row<"pipelines"> | undefined {
  const row = tx.table("pipelines").get(id);
  return row?.removedAt === undefined ? row : undefined;
}

function lastRunOf(
  who: Caller,
  tx: ReadTx,
  { id }: Row<"pipelines">,
  vault: Vault | undefined,
): RunLine | undefined {
  const run = tx.table("runs").find({ pipeline: id }, { limit: 1 })[0];
  return run && runLineFor(who, tx, run, vault);
}

/** `shown`: an older version, with its own name and images. */
function view(
  who: Caller,
  tx: ReadTx,
  row: Row<"pipelines">,
  vault: Vault | undefined,
  shown?: Row<"pipeline_versions">,
): PipelineView {
  const newest = tx.table("pipeline_versions").get(versionId(row.id, row.version));
  const { version, images } = shown ?? { version: row.version, images: newest?.images ?? {} };
  const lastRun = lastRunOf(who, tx, row, vault);
  const savedInputs = savedInputsOf(tx, row.id).map(({ name, values }) => ({
    name,
    values,
    complete: newest ? pipelineText.inputs(newest.compiled.pipeline, values).ok : false,
  }));
  return {
    id: row.id,
    project: row.project,
    name: shown?.compiled.pipeline.name ?? row.name,
    on: row.on,
    version,
    ...(lastRun && { lastRun }),
    images: Object.entries(images).map(([name, { digest, problem }]) => ({
      name,
      state: digest ? "ready" : problem ? "failed" : "fetching",
      ...(problem && { problem }),
    })),
    savedInputs,
    ...(who.key?.may === "use_everything" && { savedInputsRevision: row.savedInputsRevision ?? 0 }),
  };
}

/**
 * An image that was approved for the version before keeps its digest; every other one is fetched by
 * a job.
 */
function imagesOf(tx: Tx, version: string, compiled: Compiled, before: Images): Images {
  const names = new Set(
    compiled.steps.flatMap(({ step }) => (step.type === "script" ? [step.image] : [])),
  );
  const images: Images = {};
  for (const name of names) {
    const digest = before[name]?.digest;
    images[name] = digest ? { digest } : {};
    if (!digest)
      tx.jobs.add({
        key: `prepare_image:${version}:${name}`,
        job: { do: "prepare_image", version, image: name },
      });
  }
  return images;
}

/**
 * Sends the full list of approved image digests with a version that only grows, saved in
 * `settings`.
 */
export async function sendAllowedImages({
  store,
  backend,
}: Pick<Ports, "store" | "backend">): Promise<void> {
  const { digests, version, tools } = store.change((tx) => {
    const current = Number(
      (tx.table("settings").get("images_version")?.value as number | undefined) ?? 0,
    );
    const next = current + 1;
    tx.table("settings").remove("images_version");
    tx.table("settings").add({ id: "images_version", value: next });
    const found = tx
      .table("pipeline_versions")
      .find()
      .flatMap((row) => Object.values(row.images).flatMap(({ digest }) => digest ?? []));
    const tools = tx
      .table("tool_definitions")
      .find()
      .map(({ id, digest, enabled }) => ({ name: id, digest, enabled }));
    return { digests: [...new Set(found)], version: next, tools };
  });
  if (tools.length) await backend.set_allowed_images(digests, version, tools);
  else await backend.set_allowed_images(digests, version);
}

/**
 * Works on the job `prepare_image`. Throws if the runner can't be reached, so that the job is tried
 * again.
 */
export async function prepareImage(
  { store, backend, clock }: Pick<Ports, "store" | "backend" | "clock">,
  version: string,
  image: string,
): Promise<void> {
  if (!store.read((tx) => tx.table("pipeline_versions").get(version)?.images[image]?.digest)) {
    const answer = await backend.prepare_image(image);
    store.change((tx) => {
      const row = tx.table("pipeline_versions").get(version);
      if (!row || row.images[image]?.digest) return;
      const found = answer.ok
        ? { digest: answer.value.digest }
        : { problem: answer.problems[0]?.text ?? "The image can't be fetched." };
      tx.table("pipeline_versions").replace(row, {
        ...row,
        images: { ...row.images, [image]: found },
      });
      changed(tx, clock.now(), "pipelines");
    });
  }
  await sendAllowedImages({ store, backend });
}

export const makePipelines: Make<Pipelines> = ({ store, clock, agents, vault }, all) => {
  /** Also refuses what an agent step can't do yet, so that nobody finds out only at the start. */
  function check(tx: ReadTx, project: ProjectId, pipeline: Pipeline, before?: Row<"pipelines">) {
    const previous =
      before && tx.table("pipeline_versions").get(versionId(before.id, before.version));
    const expanded = resolveSavedAgents(tx, pipeline, previous?.savedAgents);
    if (!expanded.ok) return expanded;
    const { compiled, copies } = expanded.value;
    const able = all().agents.check(compiled);
    if (!able.ok) return able;
    for (const { step, repair } of compiled.steps) {
      const key = repair?.of ?? step.id;
      const copy = Object.hasOwn(copies, key) ? copies[key] : undefined;
      if (step.type !== "agent" || !copy) continue;
      const model = checkAgentModel(tx, agents, step, `${copy.name}@${copy.version.version}`);
      if (!model.ok) return model;
    }
    const tools = checkTools(tx, compiled, project);
    if (!tools.ok) return tools;
    const lists = copyModelLists(tx, compiled, agents);
    return lists.ok ? ok({ ...expanded.value, modelLists: lists.value }) : lists;
  }
  const missing = () => refuse("not_found", "There is no such pipeline.");
  const noProject = () => refuse("not_found", "There is no such project.");

  function save(
    tx: Tx,
    who: Caller,
    project: ProjectId,
    yaml: string,
    compiled: Compiled,
    copies: Row<"pipeline_versions">["savedAgents"],
    modelLists: NonNullable<Row<"pipeline_versions">["modelLists"]>,
    before?: Row<"pipelines">,
    on = before?.on ?? true,
  ) {
    const by = who.actor;
    const id = before?.id ?? (clock.newId() as PipelineId);
    const version = (before?.version ?? 0) + 1;
    const row = { ...before, id, project, name: compiled.pipeline.name, on, version };
    const old = before && tx.table("pipeline_versions").get(versionId(id, before.version));
    const images = imagesOf(tx, versionId(id, version), compiled, old?.images ?? {});
    tx.table("pipeline_versions").add({
      id: versionId(id, version),
      pipeline: id,
      version,
      yaml,
      compiled,
      ...(copies && Object.keys(copies).length && { savedAgents: copies }),
      ...(modelLists.length && { modelLists }),
      images,
      by,
      at: clock.now(),
    });
    if (before) tx.table("pipelines").replace(before, row);
    else tx.table("pipelines").add(row);
    changed(tx, clock.now(), "pipelines", by);
    return ok(view(who, tx, row, vault));
  }

  function prepareSave(
    tx: ReadTx,
    project: ProjectId,
    yaml: string,
    before?: Row<"pipelines">,
    on?: boolean,
  ) {
    const parsed = pipelineText.read(yaml);
    if (!parsed.ok) return parsed;
    const checked = check(tx, project, parsed.value, before);
    if (!checked.ok) return checked;
    const { compiled, copies, modelLists } = checked.value;
    return ok({
      compiled,
      save: (write: Tx, who: Caller) =>
        save(write, who, project, yaml, compiled, copies, modelLists, before, on),
    });
  }

  return {
    updateAgent(who, id, basedOn, name, version) {
      return store.change((tx) => {
        const head = tx.table("saved_agents").get(name);
        if (!head || head.deleted || head.archived || head.version !== version)
          return refuse("changed_meanwhile", "This saved agent changed meanwhile. Open it again.");
        const before = pipelineOf(tx, id);
        if (!before || !projectOf(tx, before.project)) return missing();
        if (before.version !== basedOn)
          return refuse(
            "changed_meanwhile",
            "Somebody saved this pipeline meanwhile. Load it again.",
          );
        const old = tx.table("pipeline_versions").get(versionId(id, basedOn));
        if (!old) return missing();
        const read = pipelineText.read(old.yaml);
        if (!read.ok) return read;
        let updated = false;
        const updateFix = <T extends Pipeline["steps"][number]>(item: T): T => {
          const copy = old.savedAgents?.[item.id];
          if (
            !("fix" in item) ||
            !item.fix?.use ||
            copy?.name !== name ||
            copy.version.version >= version
          )
            return item;
          updated = true;
          return { ...item, fix: { ...item.fix, use: newRef } };
        };
        const newRef = [name, version].join("@");
        const next = mapSteps(read.value, (step) => {
          const copy = old.savedAgents?.[step.id];
          if (step.type !== "agent" || copy?.name !== name || copy.version.version >= version)
            return updateFix(step);
          updated = true;
          return { ...step, use: `${name}@${version}` };
        });
        next.steps = next.steps.map((item) => ("parallel" in item ? updateFix(item) : item));
        if (!updated)
          return refuse(
            "invalid",
            "This pipeline has no steps using an older version of this saved agent.",
          );
        const { yaml, lostComments } = pipelineText.write(next, old.yaml);
        if (lostComments.length)
          return refuse(
            "invalid",
            "Updating this pipeline would remove YAML comments. Edit it directly.",
          );
        const parsed = pipelineText.read(yaml);
        if (!parsed.ok) return parsed;
        const checked = check(tx, before.project, parsed.value, before);
        if (!checked.ok) return checked;
        const result = save(
          tx,
          who,
          before.project,
          yaml,
          checked.value.compiled,
          checked.value.copies,
          checked.value.modelLists,
          before,
        );
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "pipeline.save",
          about: id,
          allowed: true,
        });
        return result;
      });
    },

    compiled(id, version) {
      return store.read((tx) => {
        const row = pipelineOf(tx, id);
        const found =
          row && tx.table("pipeline_versions").get(versionId(id, version ?? row.version));
        if (!found) return missing();
        const approved = Object.entries(found.images).flatMap(([name, { digest }]) =>
          digest ? [name] : [],
        );
        return ok({ compiled: found.compiled, version: found.version, images: approved });
      });
    },

    async "pipeline.list"(who, { project, next }) {
      return ok(
        store.read((tx) => {
          const rows = tx
            .table("pipelines")
            .find({ ...(project && { project }) })
            .filter(
              (row) =>
                row.removedAt === undefined &&
                allowsProject(who, row.project) &&
                allowsPipeline(who, row.id) &&
                (!next || row.id < next),
            );
          const items = rows.slice(0, PAGE).map((row) => view(who, tx, row, vault));
          const last = rows.length > PAGE ? rows[PAGE - 1]?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },
    async "pipeline.get"(who, { id, version }) {
      return store.read((tx) => {
        const row = pipelineOf(tx, id);
        const found =
          row && tx.table("pipeline_versions").get(versionId(id, version ?? row.version));
        return row && found
          ? ok({ ...view(who, tx, row, vault, found), yaml: found.yaml })
          : missing();
      });
    },
    async "pipeline.check"(_who, { project, id, yaml }) {
      const parsed = pipelineText.read(yaml);
      return store.read((tx) => {
        if (!projectOf(tx, project)) return noProject();
        const before = id && pipelineOf(tx, id);
        if (id && (!before || before.project !== project)) return missing();
        const checked = parsed.ok ? check(tx, project, parsed.value, before) : parsed;
        const warnings = checked.ok ? warningsOf(tx, checked.value.compiled) : [];
        return ok({
          problems: checked.ok ? [] : checked.problems,
          ...(warnings.length && { warnings }),
        });
      });
    },
    async "pipeline.catalog"(who, { project, id }) {
      return store.read((tx) => {
        if (!projectOf(tx, project)) return noProject();
        if (id && pipelineOf(tx, id)?.project !== project) return missing();
        return ok(
          catalogOf(tx, project, who.key?.may === "use_everything" && who.key.projects !== "all"),
        );
      });
    },
    async "pipeline.propose"(who, { project, id, basedOn, yaml, why }) {
      const key = who.key;
      if (!key || (!key.propose && key.may !== "use_everything"))
        return refuse("not_allowed", "The owner can allow proposals on the Keys page.");
      const parsed = pipelineText.read(yaml);
      return store.change((tx) => {
        if (!projectOf(tx, project)) return noProject();
        const before = id && pipelineOf(tx, id);
        if (id && (!before || before.project !== project)) return missing();
        const version = before && (basedOn ?? before.version);
        const base =
          before && version !== undefined
            ? tx.table("pipeline_versions").get(versionId(before.id, version))
            : undefined;
        if (before && !base)
          return refuse(
            "changed_meanwhile",
            "That version is unavailable. Read the pipeline and propose the change again.",
          );
        const checked = parsed.ok ? check(tx, project, parsed.value, before) : parsed;
        const table = tx.table("pipeline_proposals");
        const open = table.find({ key: key.id, state: "open" });
        const same = open.find((row) => {
          if (row.project !== project || row.pipeline !== id) return false;
          if (id) return true;
          const previous = pipelineText.read(row.yaml);
          return parsed.ok && previous.ok && previous.value.name === parsed.value.name;
        });
        if (!same && open.length >= 20)
          return refuse(
            "not_allowed",
            "This key has 20 open proposals. The owner can review them in the Inbox.",
          );
        if (same) table.replace(same, { ...same, state: "replaced" });
        const warnings = checked.ok ? warningsOf(tx, checked.value.compiled) : [];
        const row: Proposal = {
          id: clock.newId() as ProposalId,
          key: key.id,
          keyName: key.name,
          project,
          pipeline: id,
          basedOn: version,
          baseYaml: base?.yaml ?? "",
          yaml,
          why,
          problems: checked.ok ? [] : checked.problems,
          ...(warnings.length && { warnings }),
          state: "open",
        };
        table.add(row);
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          key: key.name,
          action: "pipeline.propose",
          about: row.id,
          allowed: true,
        });
        changed(tx, clock.now(), "pipelines", who.actor);
        return ok(proposalStatus(row));
      });
    },
    async "pipeline.proposal"(who, { id }) {
      return store.read((tx) => {
        const row = tx.table("pipeline_proposals").get(id);
        if (!row || (who.key && who.key.may !== "use_everything" && row.key !== who.key.id))
          return refuse("not_found", "There is no such proposal.");
        return ok(
          who.key && who.key.may !== "use_everything" ? proposalStatus(row) : proposalView(tx, row),
        );
      });
    },
    async "pipeline.proposals"(_who, { pipeline, next }) {
      return store.read((tx) => {
        const open = tx.table("pipeline_proposals").find({ state: "open", pipeline });
        const rows = next ? open.filter(({ id }) => id < next) : open;
        const items = rows.slice(0, 10).map((row) => proposalView(tx, row));
        return ok({
          items,
          openCount: open.length,
          ...(rows.length > 10 && { next: items.at(-1)?.id }),
        });
      });
    },
    async "pipeline.decide_proposal"(who, input) {
      const parsed =
        input.decision === "save" && input.yaml !== undefined
          ? pipelineText.read(input.yaml)
          : undefined;
      return store.change((tx) => {
        const table = tx.table("pipeline_proposals");
        const row = table.get(input.id);
        if (!row || row.state !== "open")
          return refuse("changed_meanwhile", "This proposal has already been decided or replaced.");
        let decided: Proposal;
        if (input.decision === "reject")
          decided = { ...row, state: "rejected", reason: input.reason };
        else {
          if (!projectOf(tx, row.project)) return noProject();
          const before = row.pipeline && pipelineOf(tx, row.pipeline);
          const edited = input.yaml !== undefined;
          if (
            row.pipeline &&
            (!before || before.version !== (edited ? input.basedOn : row.basedOn))
          )
            return refuse(
              "changed_meanwhile",
              "The pipeline changed meanwhile. Open the proposal in the editor and review it before saving.",
            );
          const read = parsed ?? pipelineText.read(row.yaml);
          if (!read.ok) return read;
          const checked = check(tx, row.project, read.value, before);
          if (!checked.ok) return checked;
          const { compiled, copies, modelLists } = checked.value;
          const saved = save(
            tx,
            who,
            row.project,
            input.yaml ?? row.yaml,
            compiled,
            copies,
            modelLists,
            before,
          );
          if (!saved.ok) return saved;
          decided = {
            ...row,
            state: "saved",
            savedPipeline: saved.value.id,
            savedVersion: saved.value.version,
          };
        }
        table.replace(row, decided);
        changed(tx, clock.now(), "pipelines", who.actor);
        return ok(proposalStatus(decided));
      });
    },
    prepareSave,
    async "pipeline.save"(who, { project, id, basedOn, yaml, on }) {
      return store.change((tx) => {
        if (!projectOf(tx, project)) return noProject();
        const before = id && pipelineOf(tx, id);
        if (id && (!before || before.project !== project)) return missing();
        if (before && before.version !== basedOn)
          return refuse(
            "changed_meanwhile",
            who.key?.may === "use_everything"
              ? `This pipeline is now version ${before.version}. Load it again.`
              : "Somebody saved this pipeline meanwhile. Load it again.",
          );
        const prepared = prepareSave(tx, project, yaml, before, on);
        if (!prepared.ok) return prepared;
        const result = prepared.value.save(tx, who);
        if (result.ok && who.key?.may === "use_everything")
          tx.table("audit").add({
            id: clock.newId(),
            at: clock.now(),
            by: who.actor,
            entry: who.entry,
            key: who.key.name,
            action: "pipeline.save",
            about: result.value.id,
            allowed: true,
          });
        return result;
      });
    },
    async "pipeline.delete"(who, { id, basedOn }) {
      return store.change((tx) => {
        const row = pipelineOf(tx, id);
        if (!row) return missing();
        if ((basedOn !== undefined || who.key?.may === "use_everything") && basedOn !== row.version)
          return refuse(
            "changed_meanwhile",
            `This pipeline is now version ${row.version}. Read it again before deleting.`,
          );
        if (
          tx
            .table("runs")
            .find({ pipeline: id })
            .some((run) => unfinished(run.state))
        )
          return refuse("changed_meanwhile", "A run of this pipeline isn't over. Stop it first.");
        tx.table("pipelines").replace(row, { ...row, removedAt: clock.now() });
        tx.table("settings").remove(savedInputsKey(id));
        removeSchedulesForPipeline(tx, id, clock.now());
        stopCheckingStarts(tx, clock, { pipeline: id });
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "pipeline.delete",
          about: `${row.name} (${id})`,
          allowed: true,
        });
        changed(tx, clock.now(), "pipelines", who.actor);
        changed(tx, clock.now(), "triggers", who.actor);
        return ok(null);
      });
    },
    async "pipeline.examples"(who, { project }, request) {
      if (!project || who.key || (who.entry !== "app" && who.entry !== "public_app"))
        return ok(examples({}, "public", () => true));
      if (!store.read((tx) => projectOf(tx, project))) return noProject();
      const services = all();
      const ready = store.read((tx) =>
        (agents?.list() ?? []).filter((agent) => readyLogin(tx, agent)),
      );
      const [lists, tools, connections, secrets, trusted] = await Promise.all([
        services.agents["agent.model_lists"](who, {}, request),
        services.tools["tool.list"](who, {}, request),
        services.connections["connection.list"](who, {}, request),
        services.connections["secret.list"](who, {}, request),
        services.projects["project.trusted_repos.get"](who, { project }, request),
      ]);
      const first = lists.ok ? lists.value[0] : undefined;
      const choice = first ? { pick_from: first.name } : ready[0] ? { agent: ready[0] } : {};
      const active = connections.ok
        ? connections.value.filter(({ on, state }) => on && state !== "broken")
        : [];
      const github = active.find(
        ({ kind, address }) => kind === "github" && address === "https://github.com",
      );
      const defaults = tools.ok
        ? tools.value.filter(
            (tool) => tool.defaults.includes(project) && tool.projects.includes(project),
          )
        : [];
      const githubLogin = defaults.find(({ tool }) => tool === "gh");
      const gitlab = defaults.find(({ tool }) => tool === "glab");
      const providers: ("github" | "gitlab")[] = [];
      if (githubLogin?.ready) providers.push("github");
      if (gitlab?.ready) providers.push("gitlab");
      if (!providers.length)
        providers.push(
          gitlab || (!github && active.some(({ kind }) => kind === "gitlab")) ? "gitlab" : "github",
        );
      const gitlabConnection = active.find(({ kind }) => kind === "gitlab");
      const gitlabHost =
        (gitlab ? gitlab.host : gitlabConnection?.address?.slice("https://".length)) ??
        "gitlab.com";
      return ok(
        examples(
          choice,
          github?.name ?? "public",
          ({ kind, name }) => {
            switch (kind) {
              case "agent":
                return !ready.some(
                  (agent) =>
                    !first ||
                    first.levels.some((level) => level.some((option) => option.agent === agent)),
                );
              case "connection":
                return name === "GitHub"
                  ? !github
                  : !active.some(
                      ({ kind, address }) =>
                        kind === "gitlab" && address === `https://${gitlabHost}`,
                    );
              case "repository":
                return !(
                  trusted.ok &&
                  trusted.value.repos.some(
                    (repo) => URL.parse(repo)?.origin === "https://github.com",
                  )
                );
              case "secret": {
                const available = secrets.ok
                  ? secrets.value.filter((secret) => secret.name === name)
                  : [];
                return !(
                  available.find((secret) => secret.project === project) ??
                  available.find((secret) => !secret.project)
                )?.on;
              }
              case "tool":
                return !(name === "GitHub" ? githubLogin : gitlab)?.ready;
            }
          },
          providers,
          gitlabHost,
        ),
      );
    },
    async "pipeline.save_inputs"(who, { id, name, values, basedOn }) {
      return store.change((tx) => {
        const row = pipelineOf(tx, id);
        if (!row) return missing();
        const revision = row.savedInputsRevision ?? 0;
        if ((who.key?.may === "use_everything" || basedOn !== undefined) && revision !== basedOn)
          return refuse(
            "changed_meanwhile",
            `Saved inputs are now at revision ${revision}. Read the pipeline again.`,
          );
        const key = savedInputsKey(id);
        const current = savedInputsOf(tx, id).filter((entry) => entry.name !== name);
        if (values !== null) {
          const newest = tx.table("pipeline_versions").get(versionId(id, row.version));
          if (!newest) return missing();
          const checked = pipelineText.inputs(newest.compiled.pipeline, values);
          if (!checked.ok) return checked;
          current.push({ name, values: checked.value, revision: clock.newId() });
          current.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        }
        tx.table("settings").remove(key);
        if (current.length > 0) tx.table("settings").add({ id: key, value: current });
        const updated = { ...row, savedInputsRevision: revision + 1 };
        tx.table("pipelines").replace(row, updated);
        changed(tx, clock.now(), "pipelines", who.actor);
        return ok(view(who, tx, updated, vault));
      });
    },
  };
};
