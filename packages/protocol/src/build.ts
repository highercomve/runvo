import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Build, build, type RunningBuild } from "@runvo/core";
import { version } from "../../../package.json";

/**
 * What this program was built from. Read once at its start; outside an image there is no such file.
 */
export function ownBuild(file = join(import.meta.dir, "../../../build.json")): Build {
  try {
    return { ...build.parse(JSON.parse(readFileSync(file, "utf8"))), version };
  } catch {
    return { version };
  }
}

export function runningVersion(): RunningBuild {
  const updatedAt = Date.parse(process.env.RUNVO_UPDATED_AT ?? "");
  return { ...ownBuild(), ...(Number.isFinite(updatedAt) && { updatedAt }) };
}
