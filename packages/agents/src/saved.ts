import { refuse } from "@runvo/core";
import type { AgentProcess, StartOptions } from "./interfaces";

export const unreadableSession = () =>
  refuse("unavailable", "The saved conversation is missing, incomplete, or unreadable.");

/**
 * File readers run as the agent. A stalled reader may hold its pipe open, even after being killed.
 */
export async function checkFile<T>(
  { spawn }: StartOptions,
  command: string[],
  cwd: string,
  env: Record<string, string>,
  read: (process: AgentProcess) => Promise<T>,
): Promise<T | undefined> {
  const deadline = performance.now() + 30_000;
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => resolve(undefined), 30_000);
  let reader: AgentProcess | undefined;
  try {
    reader = spawn(command, { cwd, env, helper: true });
    const result = await Promise.race([read(reader), promise]);
    return performance.now() < deadline ? result : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    reader?.kill();
  }
}
