import { notBuilt } from "@runvo/core";
import type { MakeClient } from "./interfaces";

export * from "./interfaces";
export const makeClient: MakeClient = () => notBuilt("Client");
