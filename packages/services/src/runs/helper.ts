import type { ExecutionId, ModelChoice } from "@runvo/core";
import { type Backend, explainerHosts, type ShimCommand, type ShimEvent } from "@runvo/ports";

type Spec = Parameters<Backend["launch"]>[0];

export function helperSpec(
  kind: "explainer" | "learner",
  execution: ExecutionId,
  choice: Omit<ModelChoice, "model"> & { model?: string },
  login: Spec["login"],
  from: Spec["files"]["from"],
): Spec {
  return {
    execution,
    owner: `${kind}/${execution}`,
    startKey: `${kind}:${execution}`,
    epoch: 0,
    generation: 1,
    kind,
    image: "agent",
    agent: {
      ...choice,
      permissions: "allow",
      explainer: true,
      ...(kind === "learner" && { learner: true }),
      callLimit: 50,
    },
    login,
    env: {},
    secrets: [],
    tools: [],
    hosts: [...(explainerHosts(choice.agent) ?? [])],
    files: { from, siblings: {} },
    limits: { seconds: 600, cpu: 1, memoryMb: 2048, diskMb: 2000, logMb: 2 },
  };
}

export const quiet = (facts: Awaited<ReturnType<Backend["inspect"]>>) =>
  !facts || facts.state === "over" || facts.state === "never_started";

export async function helperTurn(
  backend: Backend,
  id: ExecutionId,
  deadline?: number,
  observe?: (event: ShimEvent) => void,
) {
  let ready = false;
  let cursor = 0;
  const turns = new Map<number, string>();
  let ended: Extract<ShimEvent, { is: "turn_ended" }> | undefined;
  let interrupted = false;
  try {
    for await (const event of backend.read_spool(id, 0)) {
      cursor = event.number;
      observe?.(event);
      if (event.is === "ready") ready = true;
      if (event.is === "turn_began" && event.message) turns.set(event.turn, event.message);
      if (
        event.is === "turn_ended" &&
        turns.has(event.turn) &&
        (deadline === undefined || event.at < deadline)
      )
        ended = event;
    }
  } catch {
    interrupted = true;
  }
  return { ready, cursor, turns, ended, interrupted };
}

export async function sendHelper(
  backend: Backend,
  id: ExecutionId,
  cursor: number,
  command: string,
  text: string,
  wanted: () => boolean,
) {
  return sendAgentCommand(backend, id, cursor, { do: "message", id: command, text }, wanted);
}

export async function sendAgentCommand(
  backend: Backend,
  id: ExecutionId,
  cursor: number,
  command: ShimCommand,
  wanted: () => boolean,
) {
  const line = await backend.connect_shim(id);
  try {
    line.events(cursor);
    if (wanted()) return await line.send(command);
  } finally {
    line.close();
  }
}
