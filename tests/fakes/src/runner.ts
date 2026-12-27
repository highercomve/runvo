import type { ExecutionId } from "@runvo/core";
import { ok } from "@runvo/core";
import type { ProxyRule, ProxyRules } from "@runvo/protocol";
import type { Disk, Networks, StepFiles } from "@runvo/runner";

/** For the start part of the runner: networks without Docker. */
export function fakeNetworks(): Networks & { made: Set<ExecutionId>; restored: ExecutionId[][] } {
  const made = new Set<ExecutionId>();
  const restored: ExecutionId[][] = [];
  return {
    made,
    /** Each time the rules were given back, and to whom. */
    restored,
    async make(execution) {
      made.add(execution);
      return { name: "none" };
    },
    remove: async (execution) => void made.delete(execution),
    restore: async (alive) => void restored.push(alive),
  };
}
/** Step files without a disk: no mounts, an empty output. */
export function fakeStepFiles(output = ""): StepFiles {
  return {
    prepare: async () => ok({ mounts: [] }),
    sync: async () => {},
    collect: async () => ok({ output, artifacts: [] }),
    publish: async (_, as) => ok({ hash: `hash of ${as}` }),
    takeBack: async () => ok(null),
    copy: async () => ok(null),
    async *artifact() {},
    remove: async () => {},
  };
}
export function fakeProxy(): ProxyRules & { rules: Map<string, ProxyRule> } {
  const rules = new Map<string, ProxyRule>();
  return { rules, set: async (rule) => void rules.set(rule.network, rule), remove: async (network) => void rules.delete(network), list: async () => [...rules.values()] };
}
export function fakeDisk(freeMb: () => number = () => 1000): Disk {
  let ballast = false;
  return {
    free: async () => ({ mb: freeMb(), inodesPercent: 50 }),
    level: async () => undefined,
    ensureBallast: async () => {
      ballast = true;
      return true;
    },
    dropBallast: async () => {
      const had = ballast;
      ballast = false;
      return had;
    },
    hasBallast: async () => ballast,
    measureAttempts: async () => new Map(),
    pickVictim: async (executions) => ({ victim: executions[0], usage: new Map(), overLimit: [] }),
    watch: () => () => {},
  };
}
