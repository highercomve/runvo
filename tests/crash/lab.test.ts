import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeImages } from "../../packages/runner/src";
import { Lab } from "./lab";

const repo = resolve(import.meta.dir, "../..");
const ID = `sha256:${"a".repeat(64)}`;

test("a lab needs only the image that the README builds, also when Docker has no digest for it", async () => {
  // A Docker right after the build in the README: it knows one image, by its name alone.
  const folder = mkdtempSync(join(tmpdir(), "runvo-lab-"));
  mkdirSync(join(folder, "bin"));
  const script = `#!/bin/sh\ncase "$*" in\n*"image inspect"*runvo-helper-test) echo ${ID};;\n*"image inspect"*) echo "No such image" >&2; exit 1;;\nesac\n`;
  writeFileSync(join(folder, "bin", "docker"), script, { mode: 0o755 });
  const path = process.env.PATH;
  const real = globalThis.fetch;
  const created: string[] = [];
  const answer = async (url: URL, body: unknown) => {
    if (url.pathname.startsWith("/v1.48/images/")) {
      const known = /^\/v1\.48\/images\/runvo-helper-test(:latest)?\/json$/.test(url.pathname);
      return known
        ? Response.json({ Id: ID, RepoDigests: [], Config: { User: "1000:1000" } })
        : Response.json({ message: "No such image" }, { status: 404 });
    }
    if (url.pathname === "/v1.48/containers/create") {
      created.push(JSON.parse(String(body)).Image);
      return Response.json({ Id: "made" });
    }
    return Response.json({ Config: { Labels: {} } });
  };
  const docker = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (...[input, options]: Parameters<typeof fetch>) =>
        options && "unix" in options && options.unix === "/var/run/docker.sock"
          ? answer(new URL(String(input)), options.body)
          : real(input, options),
      { preconnect: real.preconnect },
    ),
  );
  const lab = new Lab();
  try {
    process.env.PATH = `${join(folder, "bin")}:${path}`;
    await lab.openDocker();
    const images = makeImages({
      installation: lab.installation,
      dockerSocket: lab.relaySocket,
      database: "",
      filesFolder: "",
      filesVolume: "",
      proxySocket: "",
      proxyContainer: "",
      labels: {},
      graceSeconds: 1,
    });
    expect(await images.fetch("runvo-helper-test")).toEqual({ digest: lab.image });
    expect(lab.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(await images.look(lab.image)).toMatchObject({ user: "1000:1000" });
    expect(created).toEqual(["runvo-helper-test"]);
  } finally {
    await lab.close();
    docker.mockRestore();
    process.env.PATH = path;
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the Docker tests start no stock image where the one of this repository will do", async () => {
  const found: string[] = [];
  for await (const file of new Bun.Glob("{apps,packages,tests}/**/*.ts").scan(repo)) {
    if (file.includes("node_modules") || file === "tests/crash/lab.test.ts") continue;
    const text = await Bun.file(join(repo, file)).text();
    if (
      !/\.test\.ts$|^tests\/crash\//.test(file) ||
      !/RUNVO_DOCKER|docker\.sock|\.\/lab"/.test(text)
    )
      continue;
    // Not here: the tools on Alpine and Debian, and the pipelines of a whole installation, which
    // always asks the registry.
    if (/debian:stable|oven\/bun:|FROM alpine|harnessnitor/.test(text)) found.push(file);
  }
  expect(found).toEqual([]);
});
