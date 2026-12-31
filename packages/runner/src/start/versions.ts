import { runningBuild, type Told } from "@runvo/core";
import { AGENT_HOMES, LABEL, type RunnerVersions } from "@runvo/protocol";
import type { RunnerSettings } from "../interfaces";
import { isGone, openDocker } from "./docker";

/** Shorter than the server waits, so that one part that hangs doesn't hide the others. */
const LIMIT = 2000;
/** Whatever a program prints, only something like a version gets out. */
const VERSION = /^\w[\w.+~-]{0,60}$/;

/**
 * Asks what runs beside the runner itself. Never fails: what can't be asked is unknown, with a
 * reason of ours and never Docker's own words.
 */
export async function askVersions(
  settings: RunnerSettings,
): Promise<Omit<RunnerVersions, "runner">> {
  const docker = openDocker(settings.dockerSocket);
  const signal = AbortSignal.timeout(LIMIT);
  const get = async <T>(path: string): Promise<T> =>
    (await docker.open("GET", path, undefined, signal)).json();

  const told = (version: string | undefined, otherwise: string): Told =>
    version && VERSION.test(version) ? { version } : { unknown: otherwise };

  async function ofImage(image: string | undefined): Promise<Told> {
    if (!image) return { unknown: "it isn't installed" };
    try {
      const { Config } = await get<{ Config: { Labels?: Record<string, string> | null } | null }>(
        `/images/${encodeURIComponent(image)}/json`,
      );
      return told(Config?.Labels?.["runvo.program-version"], "its image doesn't name a version");
    } catch (error) {
      return { unknown: isGone(error) ? "its image is missing" : "Docker didn't answer" };
    }
  }

  async function ofProxy(): Promise<RunnerVersions["proxy"]> {
    try {
      const answer = await fetch("http://localhost/version", {
        unix: settings.proxySocket,
        signal,
      });
      if (!answer.ok) return { unknown: "the proxy is too old to say it" };
      const reported = runningBuild.safeParse(await answer.json());
      return reported.success
        ? reported.data
        : { unknown: "the proxy gave invalid build information" };
    } catch {
      return { unknown: "the proxy didn't answer" };
    }
  }

  async function ofDocker(): Promise<Told> {
    try {
      return told((await get<{ Version?: string }>("/version")).Version, "Docker didn't say it");
    } catch {
      return { unknown: "Docker didn't answer" };
    }
  }

  async function ofTailscale(): Promise<Told> {
    try {
      // The role keeps steps out: they carry the installation too, and any other label their image
      // brings.
      const label = [
        `${LABEL.installation}=${settings.installation}`,
        `${LABEL.role}=service`,
        "com.docker.compose.service=tailscale",
      ];
      const [container] = await get<{ Id: string }[]>(
        `/containers/json?filters=${encodeURIComponent(JSON.stringify({ label, status: ["running"] }))}`,
      );
      if (!container) return { unknown: "Tailscale isn't running" };
      const made = await docker.open(
        "POST",
        `/containers/${container.Id}/exec`,
        { Cmd: ["tailscale", "version"], AttachStdout: true, Tty: true },
        signal,
      );
      const { Id }: { Id: string } = await made.json();
      const said = await docker.open(
        "POST",
        `/exec/${Id}/start`,
        { Detach: false, Tty: true },
        signal,
      );
      return told((await said.text()).split("\n")[0]?.trim(), "Tailscale didn't say it");
    } catch {
      return { unknown: "Tailscale didn't answer" };
    }
  }

  const agents = Promise.all(
    Object.keys(AGENT_HOMES).map(
      async (cli) => [cli, await ofImage(settings.agent?.homes[cli]?.image)] as const,
    ),
  );
  async function tool(name: "gh" | "glab") {
    const image = settings[name]?.image;
    return { ...(image && { image }), version: await ofImage(image) };
  }
  const [proxy, clis, gh, glab, engine, tailscale] = await Promise.all([
    ofProxy(),
    agents,
    tool("gh"),
    tool("glab"),
    ofDocker(),
    ofTailscale(),
  ]);
  return {
    proxy,
    agents: Object.fromEntries(clis),
    tools: { gh, glab },
    docker: engine,
    tailscale,
  };
}
