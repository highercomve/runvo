import { notBuilt } from "@runvo/core";
import type { Disk, RunnerSettings } from "../interfaces";

export const makeDisk = (_: RunnerSettings): Disk => notBuilt("Disk");
