import { notBuilt } from "@runvo/core";
import type { Make, People } from "../interfaces";

export const makePeople: Make<People> = () => notBuilt("People");
