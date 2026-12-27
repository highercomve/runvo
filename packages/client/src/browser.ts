import { notBuilt } from "@runvo/core";
import type { Platform } from "./interfaces";

export const browserPlatform = (): Platform => notBuilt("Platform");
