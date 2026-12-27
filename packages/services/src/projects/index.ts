import { notBuilt } from "@runvo/core";
import type { Make, Projects } from "../interfaces";

export const makeProjects: Make<Projects> = () => notBuilt("Projects");
