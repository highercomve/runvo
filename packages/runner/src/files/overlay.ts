import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { RunnerSettings } from "../interfaces";
import { isGone, labelsOf, openDocker, Refused } from "../start/docker";

import { errorCode } from "./tree";

type Volume = {
  Name: string;
  Driver: string;
  Mountpoint: string;
  Labels: Record<string, string> | null;
  Options: Record<string, string> | null;
};

type Writable = { upper: string; work: string; volatile?: true };

export const workspaceLimit = 20_000_000_000;

export async function overlayInput(attempt: string) {
  try {
    const text = await readFile(join(attempt, "copy", "lower"), "utf8");
    return { limit: Number(text.split(" ")[2]) };
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export function overlayVolumes(settings: RunnerSettings) {
  const docker = openDocker(settings.dockerSocket);
  const labels = { ...labelsOf(settings), "runvo.volume": "workspace" };
  const inspect = (name: string) =>
    docker.ask<Volume>("GET", `/volumes/${encodeURIComponent(name)}`);
  const nameOf = (execution: string) => `runvo-${settings.installation}-workspace-${execution}`;
  const ours = (volume: Volume) =>
    volume.Driver === "local" &&
    Object.entries(labels).every(([key, value]) => volume.Labels?.[key] === value);

  const optionsFor = async (lowers: string[], writable?: Writable) => {
    const files = await inspect(settings.filesVolume);
    const root =
      files.Options?.type === "none" && files.Options.o === "bind"
        ? (files.Options.device ?? "")
        : files.Mountpoint;
    // The paths are interpreted in the daemon's mount namespace.
    if (files.Driver !== "local" || !isAbsolute(root) || /[:,\\\n]/.test(root)) return undefined;
    if (
      files.Options &&
      Object.keys(files.Options).length &&
      !(files.Options.type === "none" && files.Options.o === "bind")
    )
      return undefined;
    const path = (part: string) => {
      if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(part))
        throw new Error("Invalid workspace path.");
      return join(root, part);
    };
    return {
      type: "overlay",
      device: "overlay",
      o: [
        `lowerdir=${lowers.map(path).join(":")}`,
        ...(writable
          ? [`upperdir=${path(writable.upper)}`, `workdir=${path(writable.work)}`]
          : ["ro"]),
        "index=off",
        "redirect_dir=off",
        "metacopy=off",
        ...(writable?.volatile ? ["volatile"] : []),
      ].join(","),
    };
  };

  const fits = (options: Awaited<ReturnType<typeof optionsFor>>) =>
    options && Buffer.byteLength(options.o) < 4000;
  return {
    async fits(lowers: string[], storage: string, work: string) {
      return fits(await optionsFor(lowers, { upper: join(storage, "upper"), work }));
    },
    async make(execution: string, lowers: string[], writable?: Writable) {
      const name = nameOf(execution);
      const options = await optionsFor(lowers, writable);
      if (!options || !fits(options)) return undefined;
      const volume = await docker.ask<Volume>("POST", "/volumes/create", {
        Name: name,
        Driver: "local",
        DriverOpts: options,
        Labels: labels,
      });
      if (
        volume.Name !== name ||
        !ours(volume) ||
        !Object.entries(options).every(([key, value]) => volume.Options?.[key] === value)
      ) {
        throw new Error("The workspace volume belongs to different files.");
      }
      return name;
    },
    async privateExecutions() {
      const prefix = nameOf("");
      const filter = encodeURIComponent(
        JSON.stringify({ label: Object.entries(labels).map(([key, value]) => `${key}=${value}`) }),
      );
      const { Volumes } = await docker.ask<{ Volumes: Volume[] | null }>(
        "GET",
        `/volumes?filters=${filter}`,
      );
      return (Volumes ?? []).flatMap((volume) =>
        ours(volume) &&
        volume.Name.startsWith(prefix) &&
        /-private-(?:probe|[01])$/.test(volume.Name)
          ? [volume.Name.slice(prefix.length, volume.Name.lastIndexOf("-private-"))]
          : [],
      );
    },
    async remove(execution: string) {
      const name = nameOf(execution);
      try {
        if (!ours(await inspect(name)))
          throw new Error("The workspace volume belongs to a different installation.");
        await docker.ask("DELETE", `/volumes/${encodeURIComponent(name)}`);
        return true;
      } catch (error) {
        if (isGone(error)) return true;
        // An exited container can still hold a reference until cleanup removes it.
        if (error instanceof Refused && error.status === 409) return false;
        throw error;
      }
    },
  };
}
