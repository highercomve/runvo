import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerSettings } from "../interfaces";
import { askVersions } from "./versions";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

/**
 * Docker's socket and the proxy's, with the raw stream that Docker answers an exec with: no length,
 * it just ends.
 */
function machine({
  docker,
  proxy,
}: {
  docker: (path: string, body: string) => string | number | undefined;
  proxy?: () => Response;
}) {
  const folder = mkdtempSync(join(tmpdir(), "runvo-versions-"));
  const asked: string[] = [];
  const rawPaths: string[] = [];
  const server: Server = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      const [head = "", body = ""] = chunk.toString().split("\r\n\r\n");
      const rawPath = (head.split(" ")[1] ?? "").replace("/v1.48", "");
      rawPaths.push(rawPath);
      const path = decodeURIComponent(rawPath);
      asked.push(`${head.split(" ")[0]} ${path}`);
      const answer = docker(path, body);
      if (answer === undefined) return;
      const status = typeof answer === "number" ? answer : 200;
      const type = path.includes("/start")
        ? "application/vnd.docker.raw-stream"
        : "application/json";
      socket.end(
        `HTTP/1.1 ${status} X\r\nContent-Type: ${type}\r\nConnection: close\r\n\r\n${typeof answer === "number" ? '{"message":"/secret/path of docker"}' : answer}`,
      );
    });
  });
  const dockerSocket = join(folder, "docker.sock");
  const proxySocket = join(folder, "proxy.sock");
  server.listen(dockerSocket);
  const control =
    proxy &&
    Bun.serve({
      unix: proxySocket,
      fetch: (request) =>
        new URL(request.url).pathname === "/version"
          ? proxy()
          : new Response(null, { status: 404 }),
    });
  cleanups.push(() => {
    server.close();
    void control?.stop(true);
    rmSync(folder, { recursive: true, force: true });
  });
  const settings: RunnerSettings = {
    installation: "this-one",
    dockerSocket,
    proxySocket,
    database: "",
    filesFolder: "",
    filesVolume: "",
    proxyContainer: "",
    labels: {},
    graceSeconds: 1,
    agent: {
      homes: {
        claude: { image: "sha256:claude", homeFolder: "" },
        codex: { image: "sha256:codex", homeFolder: "" },
      },
      runFolder: "",
      serverGroup: 0,
    },
    gh: { image: "sha256:gh", folder: "" },
    glab: { image: "sha256:glab", folder: "" },
  };
  return { settings, asked, rawPaths };
}

const image = (version?: string) =>
  JSON.stringify({ Config: { Labels: version ? { "runvo.program-version": version } : null } });

test("images, Docker, Tailscale and the proxy say their own version", async () => {
  const build = { version: "0.1.0", commit: "a".repeat(40), updatedAt: 123 };
  const { settings, asked } = machine({
    docker: (path) => {
      if (path.startsWith("/images/sha256:claude")) return image("2.1.358");
      if (path.startsWith("/images/sha256:codex")) return image();
      if (path.startsWith("/images/sha256:gh/")) return image("2.85.0");
      if (path.startsWith("/images/")) return 404;
      if (path === "/version") return '{"Version":"29.1.3"}';
      if (path.startsWith("/containers/json")) return '[{"Id":"tail"}]';
      if (path === "/containers/tail/exec") return '{"Id":"run"}';
      if (path === "/exec/run/start") return "1.104.7\r\n  tailscale commit: abc\r\n";
      return 500;
    },
    proxy: () => Response.json(build),
  });
  expect(await askVersions(settings)).toEqual({
    proxy: build,
    agents: {
      claude: { version: "2.1.358" },
      codex: { unknown: "its image doesn't name a version" },
      agy: { unknown: "it isn't installed" },
    },
    tools: {
      gh: { image: "sha256:gh", version: { version: "2.85.0" } },
      glab: { image: "sha256:glab", version: { unknown: "its image is missing" } },
    },
    docker: { version: "29.1.3" },
    tailscale: { version: "1.104.7" },
  });
  // Never a step or another installation, whatever its image is labelled with.
  const listed = asked.find((path) => path.includes("/containers/json")) ?? "";
  for (const label of [
    "runvo.installation=this-one",
    "runvo.role=service",
    "com.docker.compose.service=tailscale",
    '"status":["running"]',
  ])
    expect(listed).toContain(label);
});

test("what is missing or refuses is unknown with a reason, without Docker's own words", async () => {
  const { settings } = machine({
    docker: (path) =>
      path.startsWith("/containers/json")
        ? "[]"
        : path === "/version"
          ? '{"Version":"/etc/passwd of someone"}'
          : 500,
    proxy: () => new Response(null, { status: 404 }),
  });
  const answer = await askVersions(settings);
  expect(answer).toMatchObject({
    proxy: { unknown: "the proxy is too old to say it" },
    tools: { gh: { version: { unknown: "Docker didn't answer" } } },
    docker: { unknown: "Docker didn't say it" },
    tailscale: { unknown: "Tailscale isn't running" },
  });
  expect(JSON.stringify(answer)).not.toContain("/");
});

test("one that hangs doesn't hide the others, and ends before the server gives up", async () => {
  const { settings } = machine({
    docker: (path) =>
      path.startsWith("/exec")
        ? undefined
        : path.startsWith("/containers/json")
          ? '[{"Id":"tail"}]'
          : path.startsWith("/containers")
            ? '{"Id":"run"}'
            : path === "/version"
              ? '{"Version":"29.1.3"}'
              : image("1.2.3"),
  });
  const start = performance.now();
  const answer = await askVersions(settings);
  expect(performance.now() - start).toBeLessThan(2900);
  expect(answer).toMatchObject({
    tailscale: { unknown: "Tailscale didn't answer" },
    proxy: { unknown: "the proxy didn't answer" },
    docker: { version: "29.1.3" },
    agents: { claude: { version: "1.2.3" } },
  });
});

test("image references occupy one URL path segment", async () => {
  const { settings, rawPaths } = machine({ docker: () => image("2.85.0") });
  const ref = "registry.example/tools/gh:current";
  await askVersions({ ...settings, gh: { image: ref, folder: "" } });
  expect(rawPaths).toContain(`/images/${encodeURIComponent(ref)}/json`);
});

test("a proxy with an invalid build date is reported as unknown", async () => {
  const { settings } = machine({
    docker: () => 404,
    proxy: () => Response.json({ version: "1.0.0", date: "sometime" }),
  });
  expect(await askVersions(settings)).toMatchObject({
    proxy: { unknown: "the proxy gave invalid build information" },
  });
});
