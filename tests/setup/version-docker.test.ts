// What only Docker can show about the version stamp. Runs with RUNVO_DOCKER=1; builds the real
// images, so it needs the internet and some minutes.
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { version } from "../../package.json";

const REPO = resolve(import.meta.dir, "../..");
const id = randomBytes(6).toString("hex");
const label = `runvo.test=version-${id}`;
const images: string[] = [];

async function docker(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const job = Bun.spawn(["docker", ...args], { cwd: REPO, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    job.exited,
    new Response(job.stdout).text(),
    new Response(job.stderr).text(),
  ]);
  return { code, out: out.trim(), err };
}

async function good(...args: string[]): Promise<string> {
  const { code, out, err } = await docker(...args);
  if (code) throw new Error(`docker ${args.join(" ")}: ${err}`);
  return out;
}

async function build(
  part: string,
  stamp: { version: string; commit: string; date: string; after: number },
) {
  const image = `runvo-version-${id}-${part}:${images.length}`;
  images.push(image);
  const { code, out, err } = await docker(
    "build",
    "--progress=plain",
    "--label",
    label,
    "--label",
    `runvo.version=${stamp.version}`,
    "--label",
    `runvo.commit=${stamp.commit}`,
    "--label",
    `runvo.date=${stamp.date}`,
    "--build-arg",
    `RUNVO_BUILD=${JSON.stringify(stamp)}`,
    "-f",
    `docker/Dockerfile.${part}`,
    "-t",
    image,
    /^(tool-|helper)/.test(part) ? "docker" : ".",
  );
  if (code) throw new Error(err);
  return { image, progress: `${out}\n${err}` };
}

const stampFor = (letter: string) => ({
  version,
  commit: letter.repeat(40),
  date: "2027-01-04T09:00:00Z",
  after: 12,
});

async function stampedFile(image: string) {
  const folder = await mkdtemp(join(tmpdir(), "runvo-image-stamp-"));
  let container: string | undefined;
  try {
    container = await good("create", "--label", label, image, "/unused");
    const file = join(folder, "build.json");
    await good("cp", `${container}:/app/build.json`, file);
    return await Bun.file(file).json();
  } finally {
    if (container) await good("rm", container);
    await rm(folder, { recursive: true, force: true });
  }
}

describe.skipIf(process.env.RUNVO_DOCKER !== "1")("the version in real images", () => {
  afterAll(async () => {
    if (images.length) await docker("image", "rm", "-f", ...images);
  });

  test.each(["server", "runner", "proxy"])(
    "another commit changes only the last layer of the %s image, and its program reads it",
    async (part) => {
      const layers: string[][] = [];
      for (const letter of ["a", "b"]) {
        const stamp = stampFor(letter);
        const { image, progress } = await build(part, stamp);
        const said = await good(
          "run",
          "--rm",
          "--network",
          "none",
          "--label",
          label,
          image,
          "bun",
          "-e",
          'import { ownBuild } from "./packages/protocol/src"; console.log(JSON.stringify(ownBuild()))',
        );
        expect(JSON.parse(said)).toEqual(stamp);
        if (letter === "b") {
          const installs = [...progress.matchAll(/^#(\d+) \[[^\]\n]+\] RUN bun install[^\n]*$/gm)];
          expect(installs).toHaveLength(part === "server" ? 2 : 1);
          for (const [, step] of installs)
            expect(progress).toMatch(new RegExp(`^#${step} CACHED$`, "m"));
        }
        layers.push(
          JSON.parse(await good("image", "inspect", "-f", "{{json .RootFS.Layers}}", image)),
        );
      }
      const [first = [], second = []] = layers;
      expect(second.slice(0, -1)).toEqual(first.slice(0, -1));
      expect(second.at(-1)).not.toBe(first.at(-1));
    },
    900_000,
  );

  test.each([
    ["agent-claude", "claude", /^(\S+) \(Claude Code\)/],
    ["agent-codex", "codex", /^codex-cli (\S+)$/],
    ["agent-agy", "agy", /(?:^|\s)(\d+\.\d+\S*)/],
    ["tool-gh", "/tools/gh", /^gh version (\S+)/],
    ["tool-glab", "/tools/glab", /^glab (\d\S*)/],
  ])(
    "the label of %s is what the program itself says",
    async (part, program, token) => {
      const stamp = stampFor("a");
      const { image } = await build(part, stamp);
      const labelled = await good(
        "image",
        "inspect",
        "-f",
        '{{index .Config.Labels "runvo.program-version"}}',
        image,
      );
      expect(labelled).toMatch(/^\d+\.\d+/);
      const output = await good(
        "run",
        "--rm",
        "--network",
        "none",
        "--label",
        label,
        "--entrypoint",
        program,
        image,
        "--version",
      );
      expect(token.exec(output)?.[1]).toBe(labelled);
      expect(await stampedFile(image)).toEqual(stamp);
    },
    900_000,
  );

  test.each(["helper", "setup"])(
    "the %s image carries the build stamp",
    async (part) => {
      const stamp = stampFor("a");
      const { image } = await build(part, stamp);
      expect(await stampedFile(image)).toEqual(stamp);
    },
    900_000,
  );
});
