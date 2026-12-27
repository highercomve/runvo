import { notBuilt } from "@runvo/core";
import type { Make, Starts } from "../interfaces";

export const makeStarts: Make<Starts> = () => notBuilt("Starts");
