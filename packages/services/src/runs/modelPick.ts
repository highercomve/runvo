import {
  type AgentStep,
  type Attempt,
  type Compiled,
  type LoginId,
  type ModelChoice,
  type ModelChoiceStatus,
  pickModel,
} from "@runvo/core";
import type { AgentCatalog, Ports, ReadTx, Row } from "@runvo/ports";
import { askUsage } from "../agents/logins";
import { lastThatRan, loginOf } from "./change";

type Login = { id: Row<"logins">["id"]; folder: string };

export function agentLoginsFor(tx: ReadTx, compiled: Compiled): (Login & { agent: string })[] {
  const names = new Set(
    compiled.steps.flatMap(({ step }) =>
      step.type !== "agent"
        ? []
        : Array.isArray(step.pick_from)
          ? step.pick_from.flat().map(({ agent }) => agent)
          : step.agent
            ? [step.agent]
            : [],
    ),
  );
  return [...names].flatMap((name) => {
    const login = loginOf(tx, name);
    return login?.folder ? [{ agent: name, id: login.id, folder: login.folder }] : [];
  });
}

export function approvalLoginChanged(tx: ReadTx, run: Row<"runs">) {
  return (
    run.trust === "run_as_trusted" &&
    run.approvedAgentLogins?.some(({ id, folder }) => {
      const current = tx.table("logins").get(id)?.folder;
      return current !== undefined && current !== folder;
    })
  );
}

export const canDisableWebSearch = (agent: string) => agent === "claude" || agent === "codex";

export function allowsAgentLogin(
  run: Row<"runs">,
  login: { id: Login["id"]; folder?: string } | undefined,
): boolean {
  return (
    run.trust === "trusted" ||
    (run.trust === "run_as_trusted" &&
      !!login &&
      !!run.approvedAgentLogins?.some(
        ({ id, folder }) => id === login.id && folder === login.folder,
      ))
  );
}

function candidates(step: AgentStep, agents: AgentCatalog | undefined) {
  return [
    ...new Set(
      Array.isArray(step.pick_from) ? step.pick_from.flat().map(({ agent }) => agent) : [],
    ),
  ].filter((agent) => agents?.list().includes(agent));
}

export async function refreshPickUsage(
  { store, clock, agents }: Ports,
  run: Row<"runs">,
  step: AgentStep,
  wanted: () => boolean,
  excluded: ReadonlyMap<LoginId, { resetAt?: number }> = new Map(),
) {
  const restricted = run.trust === "run_as_trusted" || step.network !== undefined;
  const due = store.change((tx) =>
    (approvalLoginChanged(tx, run) ? [] : candidates(step, agents)).flatMap((agent) => {
      if (restricted && !canDisableWebSearch(agent)) return [];
      const row = loginOf(tx, agent);
      if (
        !row?.folder ||
        excluded.has(row.id) ||
        row.expired ||
        !allowsAgentLogin(run, row) ||
        (row.usageFailedAt === undefined && row.usage && clock.now() - row.usage.at <= 600_000)
      )
        return [];
      askUsage(tx, clock, row.id, "now", row.folder);
      const check = tx.table("logins").get(row.id)?.usageAsk;
      return check && !check.stopping ? [{ login: row.id, execution: check.execution }] : [];
    }),
  );
  const until = clock.now() + 30_000;
  while (
    wanted() &&
    clock.now() < until &&
    store.read((tx) =>
      due.some(
        ({ login, execution }) => tx.table("logins").get(login)?.usageAsk?.execution === execution,
      ),
    )
  ) {
    await new Promise<void>((done) => void clock.after(Math.min(250, until - clock.now()), done));
  }
}

export function quotaLogins(run: Row<"runs">, step: string, now: number, switching?: Attempt) {
  const limited = new Map<LoginId, { resetAt?: number }>();
  for (const { id, step: name, quotaReached: quota } of run.facts.attempts) {
    if (name !== step || !quota) continue;
    const resetAt = quota.resetAt ?? quota.until;
    if (id !== switching?.id && resetAt <= now) continue;
    const previous = limited.get(quota.login)?.resetAt;
    limited.set(quota.login, { resetAt: Math.max(previous ?? 0, resetAt) });
  }
  return limited;
}

export function pickAfterQuota(
  tx: ReadTx,
  run: Row<"runs">,
  attempt: Attempt,
  agents: AgentCatalog | undefined,
  now: number,
  preferred?: ModelChoice,
) {
  const step = run.facts.compiled.steps.find(({ step }) => step.id === attempt.step)?.step;
  if (step?.type !== "agent") return { reasons: [] };
  return pickForAttempt(tx, run, step, agents, now, {
    excluded: quotaLogins(run, attempt.step, now, attempt),
    preferred,
  });
}

export function pickForAttempt(
  tx: ReadTx,
  run: Row<"runs">,
  step: AgentStep,
  agents: AgentCatalog | undefined,
  now: number,
  switching?: { excluded: ReadonlyMap<LoginId, { resetAt?: number }>; preferred?: ModelChoice },
) {
  const status = new Map<string, ModelChoiceStatus>();
  const changed = approvalLoginChanged(tx, run);
  const limited = switching?.excluded ?? quotaLogins(run, step.id, now);
  for (const agent of candidates(step, agents)) {
    const login = loginOf(tx, agent);
    const name = agents?.facts(agent).name ?? agent;
    const unavailable = changed
      ? "login needs approval"
      : (run.trust === "run_as_trusted" || step.network !== undefined) &&
          !canDisableWebSearch(agent)
        ? "cannot disable provider web search"
        : !login?.folder || login.expired
          ? "sign in first"
          : !allowsAgentLogin(run, login)
            ? "login needs approval"
            : undefined;
    status.set(agent, {
      name,
      unavailable,
      reachedLimit: login && limited.get(login.id),
      models: login?.models,
      windows: login?.usageFailedAt === undefined ? login?.usage?.windows : undefined,
    });
  }
  const maker = run.facts.attempts.findLast(({ step: id }) => id === step.other_maker_than);
  let other = lastThatRan(tx, maker?.id)?.agent;
  // Resume can carry a conversation that finished without starting another container.
  if (!other && maker?.state === "succeeded") {
    const made = run.facts.compiled.steps.find(({ step }) => step.id === maker.step)?.step;
    if (made?.type === "agent") other = maker.modelPick?.choice?.agent ?? made.agent;
  }
  return pickModel(
    Array.isArray(step.pick_from) ? step.pick_from : [],
    status,
    now,
    modelPickLimit(tx),
    other,
    switching,
  );
}

export function modelPickLimit(tx: ReadTx) {
  const value = tx.table("settings").get("app")?.value;
  const limit =
    value && typeof value === "object" && "modelPickUsageLimit" in value
      ? value.modelPickUsageLimit
      : undefined;
  return typeof limit === "number" && limit > 0 && limit <= 100 ? limit : 90;
}

export async function refreshQuotaChoice(
  ports: Ports,
  run: Row<"runs">,
  attempt: Attempt,
  wanted: () => boolean,
) {
  const step = run.facts.compiled.steps.find(({ step }) => step.id === attempt.step)?.step;
  if (step?.type === "agent")
    await refreshPickUsage(
      ports,
      run,
      step,
      wanted,
      quotaLogins(run, step.id, ports.clock.now(), attempt),
    );
}
