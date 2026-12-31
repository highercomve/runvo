import type { Images, RunnerSettings } from "../interfaces";
import { isGone, labelsOf, openDocker, Refused, withContainer } from "./docker";

import { createToolImageCheck } from "./tool-image";

const NAME = /^[a-z0-9][\w.\-/:@]*$/;

type Inspected = {
  RepoDigests: string[] | null;
  Config: {
    Labels?: Record<string, string>;
    User?: string;
    Env?: string[];
    Volumes?: Record<string, object> | null;
  } | null;
};

export function makeImages(settings: RunnerSettings): Images {
  const docker = openDocker(settings.dockerSocket);
  let approved = new Set<string>();
  const inspect = async (name: string) => {
    if (!NAME.test(name)) throw new Refused(400, "This isn't the name of an image.");
    return docker.ask<Inspected>("GET", `/images/${name}/json`);
  };

  async function hasShell(image: string): Promise<boolean> {
    // The container is never started: nothing of a new image runs just to look at it.
    const body = {
      Image: image,
      Cmd: ["/bin/sh"],
      Labels: labelsOf(settings),
      HostConfig: { NetworkMode: "none" },
    };
    return withContainer(docker, body, (id) =>
      docker
        .open(
          "HEAD",
          `/containers/${id}/archive?path=/bin/sh`,
          undefined,
          AbortSignal.timeout(10_000),
        )
        .then(
          () => true,
          (error) => {
            if (isGone(error)) return false;
            throw error;
          },
        ),
    );
  }

  async function pull(name: string) {
    if (!NAME.test(name)) throw new Refused(400, "This isn't the name of an image.");
    // Without a tag Docker would fetch all of them.
    const exact = /[:@][^/]*$/.test(name) ? name : `${name}:latest`;
    const answer = await docker.open(
      "POST",
      `/images/create?fromImage=${encodeURIComponent(exact)}`,
      undefined,
      AbortSignal.timeout(30 * 60_000),
    );
    // Docker says 200 first and reports problems in the lines that follow.
    for (const line of (await answer.text()).split("\n")) {
      const news: { error?: string } = line.trim() ? JSON.parse(line) : {};
      if (news.error) throw new Refused(500, news.error);
    }
    const digest = (await inspect(exact)).RepoDigests?.[0];
    if (!digest) throw new Refused(500, "Docker gave no digest for this image.");
    return digest;
  }

  const supportsImageMounts = async () => {
    const { DriverStatus } = await docker.ask<{ DriverStatus?: string[][] }>("GET", "/info");
    return DriverStatus?.some((entry) => entry.includes("io.containerd.snapshotter.v1")) ?? false;
  };
  return {
    supportsImageMounts,
    async fetchTool(name) {
      if (!(await supportsImageMounts()))
        throw new Refused(400, "Enable Docker’s containerd image store to mount tool images.");
      const digest = await pull(name);
      return { digest };
    },
    createToolCheck: (execution, digest, commands) =>
      createToolImageCheck(docker, settings, execution, digest, commands),
    async look(digest) {
      const { Config } = await inspect(digest);
      return {
        ...(Config?.Labels?.["runvo.tool-footer"] === "1" && { toolFooter: true }),
        user: Config?.User ?? "",
        volumes: Object.keys(Config?.Volumes ?? {}),
        path: Config?.Env?.findLast((entry) => entry.startsWith("PATH="))?.slice(5),
      };
    },
    async fetch(name) {
      const digest = await pull(name);
      if (!(await hasShell(digest)))
        throw new Refused(500, "This image has no /bin/sh, so it can't run a script.");
      return { digest };
    },
    allow: (digests) => {
      approved = new Set(digests);
    },
    allowed: (digest) => approved.has(digest),
  };
}
