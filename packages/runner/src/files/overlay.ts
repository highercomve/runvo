import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { RunnerSettings } from "../interfaces";
import { isGone, labelsOf, openDocker, Refused } from "../start/docker";
import { errorCode } from "./tree";

type Volume = { Name: string; Driver: string; Mountpoint: string; Labels: Record<string, string> | null; Options: Record<string, string> | null };

export const workspaceLimit = 20_000_000_000;

export async function overlayInput(attempt: string) {
  let text: string;
  try {
    text = await readFile(join(attempt, "overlay", "lower"), "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
  const [kind, id, bytes] = text.split(" ");
  const limit = Number(bytes);
  if ((kind !== "generation" && kind !== "attempt") || !id || !Number.isSafeInteger(limit) || limit <= 0 || limit > workspaceLimit) {
    throw new Error("Invalid workspace input.");
  }
  return { kind, id, limit };
}

export function overlayVolumes(settings: RunnerSettings) {
  const docker = openDocker(settings.dockerSocket);
  const labels = { ...labelsOf(settings), "runvo.volume": "workspace" };
  const inspect = (name: string) => docker.ask<Volume>("GET", `/volumes/${encodeURIComponent(name)}`);
  const nameOf = (execution: string) => `runvo-${settings.installation}-workspace-${execution}`;
  const ours = (volume: Volume) => volume.Driver === "local" && Object.entries(labels).every(([key, value]) => volume.Labels?.[key] === value);
  return {
    async make(execution: string, lower: string, storage: string) {
      const files = await inspect(settings.filesVolume);
      const root = files.Options?.type === "none" && files.Options.o === "bind" ? (files.Options.device ?? "") : files.Mountpoint;
      // The paths are interpreted in the daemon's mount namespace.
      if (files.Driver !== "local" || !isAbsolute(root) || /[:,\\\n]/.test(root)) return undefined;
      const name = nameOf(execution);
      const options = {
        type: "overlay",
        device: "overlay",
        o: [`lowerdir=${join(root, lower)}`, `upperdir=${join(root, storage, "upper")}`, `workdir=${join(root, storage, "work")}`, "index=on", "redirect_dir=on", "metacopy=off"].join(","),
      };
      const volume = await docker.ask<Volume>("POST", "/volumes/create", { Name: name, Driver: "local", DriverOpts: options, Labels: labels });
      if (volume.Name !== name || !ours(volume) || !Object.entries(options).every(([key, value]) => volume.Options?.[key] === value)) {
        throw new Error("The workspace volume belongs to different files.");
      }
      return name;
    },
    async remove(execution: string) {
      const name = nameOf(execution);
      try {
        if (!ours(await inspect(name))) throw new Error("The workspace volume belongs to a different installation.");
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
