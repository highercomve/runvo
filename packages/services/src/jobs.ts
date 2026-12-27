import type { Job, Ports } from "@runvo/ports";
import { prepareImage } from "./pipelines";
import { lockRunner } from "./system";

/** The jobs that `System` and `Pipelines` work on. `undefined`: the job is somebody else's. */
export const jobsOfServices =
  (ports: Pick<Ports, "store" | "backend" | "clock">) =>
  (job: Job["job"]): Promise<void> | undefined => {
    if (job.do === "lock_runner") return lockRunner(ports);
    if (job.do === "prepare_image") return prepareImage(ports, job.version, job.image);
    return undefined;
  };
