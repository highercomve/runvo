import type { Job, Ports } from "@runvo/ports";
import { prepareImage, sendAllowedImages } from "./pipelines";
import { cleanupCheck, deleteCheckFile } from "./starts/check";
import { lockRunner } from "./system";

/**
 * The jobs that `System`, `Pipelines` and `Starts` work on. `undefined`: the job is somebody
 * else's.
 */
export const jobsOfServices =
  (ports: Pick<Ports, "store" | "backend" | "clock">) =>
  (job: Job["job"]): Promise<void> | undefined => {
    if (job.do === "lock_runner") return lockRunner(ports);
    if (job.do === "allow_tool_images") return sendAllowedImages(ports);
    if (job.do === "prepare_image") return prepareImage(ports, job.version, job.image);
    if (job.do === "cleanup_check") return cleanupCheck(ports, job.execution, job.disposition);
    if (job.do === "delete_check_file") return deleteCheckFile(ports, job);
    return undefined;
  };
