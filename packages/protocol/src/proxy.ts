// What the runner tells the egress proxy (CONTRACTS 7). HTTP over a unix socket that only those two
// share: `PUT /rules`, `DELETE /rules/<network>`, `GET /rules`.
import { id } from "@runvo/core";
import { z } from "zod";

export const PROXY_SOCKET = "/run/runvo-proxy/proxy.sock";
/** Where steps reach the proxy in their own network. */
export const PROXY_PORT = 3128;

const proxyHosts = z.union([
  z.array(z.string()),
  z.literal("any_public"),
  z.strictObject({
    hosts: z.union([z.array(z.string()), z.literal("any_public")]),
    toolHosts: z.array(z.string()),
  }),
]);

export type ProxyHosts = z.infer<typeof proxyHosts>;

export const proxyRule = z.strictObject({
  /**
   * The network's id, and its subnet: a caller is known by the network it calls from. An unknown
   * one gets nothing.
   */
  network: z.string(),
  subnet: z.string(),
  execution: id<"execution">(),
  hosts: proxyHosts,
  /** The machine's own addresses and others that are never allowed. */
  never: z.array(z.string()),
});

export type ProxyRule = z.infer<typeof proxyRule>;

/** The runner's side. Every call answers only once the rule really holds. */
export interface ProxyRules {
  set(rule: ProxyRule): Promise<void>;
  remove(network: string): Promise<void>;
  list(): Promise<ProxyRule[]>;
}
