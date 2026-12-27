import { notBuilt } from "@runvo/core";
import type { Platform } from "./interfaces";

export const bunPlatform = (_: { server: string; keepIn: string }): Platform => notBuilt("Platform");
