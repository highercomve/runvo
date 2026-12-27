import { notBuilt } from "@runvo/core";
import type { ProxyRules } from "@runvo/protocol";
import type { Networks, RunnerSettings } from "../interfaces";

export const makeNetworks = (_: RunnerSettings, __: ProxyRules): Networks => notBuilt("Networks");
/** The proxy over its unix socket. */
export const connectProxy = (_socket: string): ProxyRules => notBuilt("ProxyRules");
