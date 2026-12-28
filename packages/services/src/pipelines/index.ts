import type { PipelineView, RunLine } from "@runvo/api";
import { type Actor, type Compiled, ok, type PipelineId, type ProjectId, pipelineText, type Result, refuse, type Value } from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import type { Make, Pipelines } from "../interfaces";
import { allowsProject } from "../people";
import { projectOf, unfinished } from "../projects";
import { stopCheckingStarts } from "../starts/check";
import { changed } from "../system";
import { checkTools } from "../tools";
import { formatStartedBy, removeSchedulesForPipeline } from "../triggers";
import { examples } from "./examples";

const PAGE = 50;
type Images = Row<"pipeline_versions">["images"];
const versionId = (pipeline: PipelineId, version: number): string => `${pipeline}/${version}`;
export const savedInputsKey = (pipeline: PipelineId): string => `saved_inputs:${pipeline}`;
export type SavedInputEntry = { name: string; values: Record<string, Value> };

export function savedInputsOf(tx: ReadTx, pipeline: PipelineId): SavedInputEntry[] {
  const raw = tx.table("settings").get(savedInputsKey(pipeline))?.value;
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is SavedInputEntry => Boolean(entry && typeof entry === "object" && typeof entry.name === "string" && entry.values && typeof entry.values === "object"));
}

function compile(yaml: string): Result<Compiled> {
  const read = pipelineText.read(yaml);
  return read.ok ? pipelineText.compile(read.value) : read;
}

function pipelineOf(tx: ReadTx, id: PipelineId): Row<"pipelines"> | undefined {
  const row = tx.table("pipelines").get(id);
  return row?.removedAt === undefined ? row : undefined;
}

function lastRunOf(tx: ReadTx, { id, name }: Row<"pipelines">): RunLine | undefined {
  const run = tx.table("runs").find({ pipeline: id }, { limit: 1 })[0];
  if (!run) return undefined;
  const startedBy = formatStartedBy(tx, run.by, run.begin);
  return { id: run.id, pipeline: id, name, state: run.state, startedBy, begin: run.begin, ...(run.end !== undefined && { end: run.end }), trust: run.trust };
}

/** `shown`: an older version, with its own name and images. */
function view(tx: ReadTx, row: Row<"pipelines">, shown?: Row<"pipeline_versions">): PipelineView {
  const newest = tx.table("pipeline_versions").get(versionId(row.id, row.version));
  const { version, images } = shown ?? { version: row.version, images: newest?.images ?? {} };
  const lastRun = lastRunOf(tx, row);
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
    images: Object.entries(images).map(([name, { digest, problem }]) => ({ name, state: digest ? "ready" : problem ? "failed" : "fetching", ...(problem && { problem }) })),
    savedInputs,
  };
}

/** An image that was approved for the version before keeps its digest; every other one is fetched by a job. */
function imagesOf(tx: Tx, version: string, compiled: Compiled, before: Images): Images {
  const names = new Set(compiled.steps.flatMap(({ step }) => (step.type === "script" ? [step.image] : [])));
  const images: Images = {};
  for (const name of names) {
    const digest = before[name]?.digest;
    images[name] = digest ? { digest } : {};
    if (!digest) tx.jobs.add({ key: `prepare_image:${version}:${name}`, job: { do: "prepare_image", version, image: name } });
  }
  return images;
}

/** Sends the full list of approved image digests with a version that only grows, saved in `settings`. */
export async function sendAllowedImages({ store, backend }: Pick<Ports, "store" | "backend">): Promise<void> {
  const { digests, version } = store.change((tx) => {
    const current = Number((tx.table("settings").get("images_version")?.value as number | undefined) ?? 0);
    const next = current + 1;
    tx.table("settings").remove("images_version");
    tx.table("settings").add({ id: "images_version", value: next });
    const found = tx
      .table("pipeline_versions")
      .find()
      .flatMap((row) => Object.values(row.images).flatMap(({ digest }) => digest ?? []));
    return { digests: [...new Set(found)], version: next };
  });
  await backend.set_allowed_images(digests, version);
}

/** Works on the job `prepare_image`. Throws if the runner can't be reached, so that the job is tried again. */
export async function prepareImage({ store, backend, clock }: Pick<Ports, "store" | "backend" | "clock">, version: string, image: string): Promise<void> {
  if (!store.read((tx) => tx.table("pipeline_versions").get(version)?.images[image]?.digest)) {
    const answer = await backend.prepare_image(image);
    store.change((tx) => {
      const row = tx.table("pipeline_versions").get(version);
      if (!row) return;
      const found = answer.ok ? { digest: answer.value.digest } : { problem: answer.problems[0]?.text ?? "The image can't be fetched." };
      tx.table("pipeline_versions").replace(row, { ...row, images: { ...row.images, [image]: found } });
      changed(tx, clock.now(), "pipelines");
    });
  }
  await sendAllowedImages({ store, backend });
}

export const makePipelines: Make<Pipelines> = ({ store, clock }, all) => {
  /** Also refuses what an agent step can't do yet, so that nobody finds out only at the start. */
  function check(yaml: string): Result<Compiled> {
    const checked = compile(yaml);
    const able = checked.ok ? all().agents.check(checked.value) : checked;
    return able.ok ? checked : able;
  }
  const missing = () => refuse("not_found", "There is no such pipeline.");
  const noProject = () => refuse("not_found", "There is no such project.");

  function save(tx: Tx, by: Actor, project: ProjectId, yaml: string, compiled: Compiled, before?: Row<"pipelines">) {
    const id = before?.id ?? (clock.newId() as PipelineId);
    const version = (before?.version ?? 0) + 1;
    const row = { id, project, name: compiled.pipeline.name, on: before?.on ?? true, version };
    const old = before && tx.table("pipeline_versions").get(versionId(id, before.version));
    const images = imagesOf(tx, versionId(id, version), compiled, old?.images ?? {});
    tx.table("pipeline_versions").add({ id: versionId(id, version), pipeline: id, version, yaml, compiled, images, by, at: clock.now() });
    if (before) tx.table("pipelines").replace(before, row);
    else tx.table("pipelines").add(row);
    changed(tx, clock.now(), "pipelines", by);
    return ok(view(tx, row));
  }

  return {
    compiled(id, version) {
      return store.read((tx) => {
        const row = pipelineOf(tx, id);
        const found = row && tx.table("pipeline_versions").get(versionId(id, version ?? row.version));
        if (!found) return missing();
        const approved = Object.entries(found.images).flatMap(([name, { digest }]) => (digest ? [name] : []));
        return ok({ compiled: found.compiled, version: found.version, images: approved });
      });
    },

    async "pipeline.list"(who, { project, next }) {
      return ok(
        store.read((tx) => {
          const rows = tx
            .table("pipelines")
            .find({ ...(project && { project }) })
            .filter((row) => row.removedAt === undefined && allowsProject(who, row.project) && (!next || row.id < next));
          const items = rows.slice(0, PAGE).map((row) => view(tx, row));
          const last = rows.length > PAGE ? rows[PAGE - 1]?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },
    async "pipeline.get"(_who, { id, version }) {
      return store.read((tx) => {
        const row = pipelineOf(tx, id);
        const found = row && tx.table("pipeline_versions").get(versionId(id, version ?? row.version));
        return row && found ? ok({ ...view(tx, row, found), yaml: found.yaml }) : missing();
      });
    },
    async "pipeline.check"(_who, { project, yaml }) {
      if (!store.read((tx) => projectOf(tx, project))) return noProject();
      const compiled = check(yaml);
      const checked = compiled.ok ? store.read((tx) => checkTools(tx, compiled.value, project)) : compiled;
      return ok({ problems: checked.ok ? [] : checked.problems });
    },
    async "pipeline.save"(who, { project, id, basedOn, yaml }) {
      const checked = check(yaml);
      if (!checked.ok) return checked;
      return store.change((tx) => {
        if (!projectOf(tx, project)) return noProject();
        const tools = checkTools(tx, checked.value, project);
        if (!tools.ok) return tools;
        const before = id && pipelineOf(tx, id);
        if (id && (!before || before.project !== project)) return missing();
        if (before && before.version !== basedOn) return refuse("changed_meanwhile", "Somebody saved this pipeline meanwhile. Load it again.");
        return save(tx, who.actor, project, yaml, checked.value, before);
      });
    },
    async "pipeline.delete"(who, { id }) {
      return store.change((tx) => {
        const row = pipelineOf(tx, id);
        if (!row) return missing();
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
        stopCheckingStarts(tx, clock, id);
        changed(tx, clock.now(), "pipelines", who.actor);
        changed(tx, clock.now(), "triggers", who.actor);
        return ok(null);
      });
    },
    async "pipeline.examples"() {
      return ok(examples);
    },
    async "pipeline.save_inputs"(who, { id, name, values }) {
      return store.change((tx) => {
        const row = pipelineOf(tx, id);
        if (!row) return missing();
        const key = savedInputsKey(id);
        const current = savedInputsOf(tx, id).filter((entry) => entry.name !== name);
        if (values !== null) {
          const newest = tx.table("pipeline_versions").get(versionId(id, row.version));
          if (!newest) return missing();
          const checked = pipelineText.inputs(newest.compiled.pipeline, values);
          if (!checked.ok) return checked;
          current.push({ name, values: checked.value });
          current.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        }
        tx.table("settings").remove(key);
        if (current.length > 0) tx.table("settings").add({ id: key, value: current });
        changed(tx, clock.now(), "pipelines", who.actor);
        return ok(view(tx, row));
      });
    },
  };
};
