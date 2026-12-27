import { notBuilt } from "@runvo/core";
import type { Make, System } from "../interfaces";

export const makeSystem: Make<System> = () => notBuilt("System");
