import { notBuilt } from "@runvo/core";
import type { Make, Pipelines } from "../interfaces";

export const makePipelines: Make<Pipelines> = () => notBuilt("Pipelines");
