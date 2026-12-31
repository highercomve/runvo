// What the About page, its copy and `runvo version` say about the versions that run.
import { type RunningBuild, shortCommit, type Time, type Told, versionText } from "@runvo/core";

export type Part = RunningBuild | { unknown: string };
export type AboutTool = { name: string; image?: string; version: Told };

export type About = {
  updatedAt?: Time;
  parts: { server: RunningBuild; runner: Part; proxy: Part };
  schema: number;
  agents: { name: string; version: Told }[];
  tools: AboutTool[];
  added: AboutTool[];
  underneath: { name: string; version: Told }[];
};

export type PartName = keyof About["parts"];
export const PARTS: readonly PartName[] = ["server", "runner", "proxy"];
export const DIFFERS = "runs another version than the rest";
const SOURCE = "https://github.com/highercomve/runvo";

export const commitLink = (commit: string): string => `${SOURCE}/commit/${commit}`;

export const toldText = (told: Told): string =>
  "version" in told ? told.version : `unknown: ${told.unknown}`;

/**
 * The parts outside the largest group with one version. Without a largest group nobody can say who
 * is right, so all are named.
 */
export function differingParts({ parts }: About): PartName[] {
  const groups = new Map<string, PartName[]>();
  for (const name of PARTS) {
    const part = parts[name];
    if ("unknown" in part) continue;
    const key = JSON.stringify([part.version, part.commit, part.modified]);
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  const [largest, second, ...others] = [...groups.values()].sort((a, b) => b.length - a.length);
  if (!largest || !second) return [];
  return [...(largest.length > second.length ? [] : largest), ...second, ...others.flat()];
}

const day = (time: string | Time): string => new Date(time).toISOString().slice(0, 10);
export const unknownDate = "unknown: the build didn't record a commit date";
export const unknownUpdate = "unknown: it wasn't noted yet";

function partText(part: Part, differs: boolean): string {
  if ("unknown" in part) return toldText(part);
  const text = versionText(part);
  const commit = part.commit && shortCommit(part.commit);
  return [
    text,
    commit && !text.includes(commit) && `commit ${commit}`,
    part.date ? `from ${day(part.date)}` : `commit date ${unknownDate}`,
    part.modified && "modified",
    differs && DIFFERS,
    `updated ${part.updatedAt === undefined ? unknownUpdate : day(part.updatedAt)}`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * One line each. `shareable` is for a bug report: added tools are only counted, since their names
 * and images say something about the owner.
 */
export function aboutText(
  about: About,
  { shareable = false, desktop }: { shareable?: boolean; desktop?: string } = {},
): string[] {
  const differing = differingParts(about);
  const told = (items: { name: string; version: Told }[]) =>
    items.map(({ name, version }) => `${name}: ${toldText(version)}`);

  const tools = (items: AboutTool[]) =>
    items.map(
      ({ name, image, version }) =>
        `${name}: ${toldText(version)}${image ? ` (image ${image})` : ""}`,
    );
  return [
    `Runvo: ${partText({ ...about.parts.server, updatedAt: about.updatedAt }, false)}`,
    ...PARTS.map((name) => `${name}: ${partText(about.parts[name], differing.includes(name))}`),
    ...(desktop ? [`Desktop app: ${desktop}`] : []),
    `Database schema: ${about.schema}`,
    ...told(about.agents),
    ...(shareable ? told(about.tools) : tools(about.tools)),
    ...(shareable
      ? about.added.length
        ? [`Added tools: ${about.added.length}`]
        : []
      : tools(about.added)),
    ...told(about.underneath),
  ];
}
