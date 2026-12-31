import { LABEL } from "@runvo/protocol";
import type { RunnerSettings } from "../interfaces";

export const labelsOf = (
  settings: Pick<RunnerSettings, "labels" | "installation">,
): Record<string, string> => ({
  ...settings.labels,
  [LABEL.installation]: settings.installation,
  [LABEL.role]: "execution",
});

/** Docker answered and said no. Any other error means that nobody knows whether it was done. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    text: string,
  ) {
    super(text);
  }
}

export const isGone = (error: unknown): boolean => error instanceof Refused && error.status === 404;

/**
 * Removes a container only if it is ours: a name alone proves nothing. Ends without an error only
 * when ours is gone.
 */
export async function removeOurs(
  docker: Docker,
  name: string,
  labels: Record<string, string>,
): Promise<void> {
  const find = () =>
    docker
      .ask<{ Id: string; Config: { Labels: Record<string, string> | null } }>(
        "GET",
        `/containers/${name}/json`,
      )
      .catch((error) => {
        if (isGone(error)) return undefined;
        throw error;
      });

  const isOurs = (found: Awaited<ReturnType<typeof find>>) =>
    found !== undefined &&
    Object.entries(labels).every(([label, value]) => found.Config.Labels?.[label] === value);
  const found = await find();
  if (!found || !isOurs(found)) return;
  try {
    await docker.ask("DELETE", `/containers/${found.Id}?force=1&v=1`);
  } catch (error) {
    // 409: Docker is already removing it.
    if (!isGone(error) && !(error instanceof Refused && error.status === 409)) throw error;
  }
  if (isOurs(await find())) throw new Error("Docker hasn't removed the container yet.");
}

export type Docker = {
  ask<T = null>(method: string, path: string, body?: unknown, seconds?: number): Promise<T>;
  open(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response>;
};

export function openDocker(socket: string): Docker {
  async function open(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const answer = await fetch(`http://docker/v1.48${path}`, {
      unix: socket,
      method,
      // On a kept connection Bun may send a request a second time by itself. A `start` must never
      // be repeated.
      keepalive: false,
      timeout: false,
      headers: { "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(signal && { signal }),
    });
    if (answer.ok || answer.status === 304) return answer;
    const text = await answer.text();
    throw new Refused(answer.status, messageIn(text) || `Docker answered ${answer.status}.`);
  }
  return {
    open,
    async ask(method, path, body, seconds = 10) {
      const answer = await open(method, path, body, AbortSignal.timeout(seconds * 1000));
      const text = await answer.text();
      return text ? JSON.parse(text) : null;
    },
  };
}

function messageIn(text: string): string {
  try {
    return String(JSON.parse(text).message ?? "");
  } catch {
    return text;
  }
}

const temporaries = new Set<string>();
const HELPER = "runvo-helper-";

/** A helper container that no longer belongs to anything this process does. */
export const isLeftover = (name: string): boolean =>
  name.startsWith(HELPER) && !temporaries.has(name);

/** Makes a container that belongs to no execution and removes it again, whatever happens. */
export async function withContainer<T>(
  docker: Docker,
  body: { Labels: Record<string, string>; [more: string]: unknown },
  work: (id: string) => Promise<T>,
): Promise<T> {
  const name = `${HELPER}${crypto.randomUUID()}`;
  temporaries.add(name);
  try {
    const made = await docker.ask<{ Id: string }>("POST", `/containers/create?name=${name}`, body);
    return await work(made.Id);
  } finally {
    // What can't be removed now is found by the sweep.
    await removeOurs(docker, name, body.Labels).catch(() => {});
    temporaries.delete(name);
  }
}
