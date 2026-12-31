// The version: written once, stamped into the images by ./setup and ./update. What needs Docker
// itself is in version-docker.test.ts.
import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "@runvo/core";
import { version } from "../../package.json";

const REPO = resolve(import.meta.dir, "../..");
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const newFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo version "));
  folders.push(folder);
  return folder;
};

const GIT = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "a",
  GIT_AUTHOR_EMAIL: "a@example.com",
  GIT_COMMITTER_NAME: "a",
  GIT_COMMITTER_EMAIL: "a@example.com",
};

function run(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined> = GIT,
): string {
  const done = Bun.spawnSync(command, { cwd, env });
  if (done.exitCode) throw new Error(`${command.join(" ")}: ${done.stderr}`);
  return done.stdout.toString().trim();
}

const git = (cwd: string, ...args: string[]) => run(["git", ...args], cwd);
const commit = (cwd: string, name: string) => git(cwd, "commit", "-q", "--allow-empty", "-m", name);
const packageJson = (name: string) => `{\n  "name": "runvo",\n  "version": "${name}"\n}\n`;

function repository(): string {
  const folder = newFolder();
  writeFileSync(join(folder, "package.json"), packageJson("0.1.0"));
  git(folder, "init", "-q");
  git(folder, "add", ".");
  commit(folder, "one");
  return folder;
}

const stampOf = (folder: string) =>
  build
    .strict()
    .parse(
      JSON.parse(
        run(
          [
            "bash",
            "-c",
            'set -euo pipefail; ROOT="$1"; . "$2"; read_stamp; printf %s "$stamp"',
            "bash",
            folder,
            join(REPO, "docker/stamp.sh"),
          ],
          folder,
        ),
      ),
    );

test("the version is written in the root package.json and nowhere else", () => {
  expect(version).toMatch(/^\d+\.\d+\.\d+/);
  const wrong: string[] = [];
  for (const pattern of [
    "{packages,apps}/*/{package.json,*.ts}",
    "{packages,apps}/*/src/**/*.{ts,tsx}",
  ])
    for (const file of new Bun.Glob(pattern).scanSync({ cwd: REPO })) {
      if (/\.test\.tsx?$/.test(file)) continue;
      const text = readFileSync(join(REPO, file), "utf8");
      for (const [found, value] of text.matchAll(
        /\bversion["']?\s*[:=]\s*["'](\d+\.\d[\w.-]*)["']/gi,
      )) {
        // The version of Electrobun, which builds the app.
        if (file === "apps/desktop/hutch.config.ts" && text.includes(`electrobun: {\n    ${found}`))
          continue;
        wrong.push(`${file}: ${value}`);
      }
    }
  expect(wrong).toEqual([]);
});

test("the stamp knows the commit, its distance from the tag of this version, and changes in the folder", () => {
  const folder = repository();
  const head = () => git(folder, "rev-parse", "HEAD");
  // No tag yet, and a tag of another version doesn't help.
  git(folder, "tag", "v0.0.9");
  expect(stampOf(folder)).toEqual({
    version: "0.1.0",
    commit: head(),
    date: git(folder, "show", "-s", "--format=%cI"),
  });
  git(folder, "tag", "-a", "-m", "x", "v0.1.0");
  expect(stampOf(folder)).toMatchObject({ commit: head(), after: 0 });
  for (let n = 0; n < 12; n++) commit(folder, `later ${n}`);
  expect(stampOf(folder)).toMatchObject({ commit: head(), after: 12 });
  expect(stampOf(folder).modified).toBeUndefined();
  git(folder, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(folder, "new.sql"), "");
  expect(stampOf(folder).modified).toBe(true);
  rmSync(join(folder, "new.sql"));
  writeFileSync(join(folder, "package.json"), packageJson("0.2.0"));
  expect(stampOf(folder)).toEqual({
    version: "0.2.0",
    commit: head(),
    date: expect.any(String),
    modified: true,
  });
  // A tag that this commit doesn't come from.
  git(folder, "checkout", "-q", "--", ".");
  git(folder, "checkout", "-q", "--orphan", "other");
  commit(folder, "elsewhere");
  expect(stampOf(folder).after).toBeUndefined();
});

test("without git, inside another repository or in a shallow copy nothing is guessed", () => {
  const folder = repository();
  git(folder, "tag", "v0.1.0");
  commit(folder, "two");
  commit(folder, "three");
  const inside = join(folder, "copy");
  mkdirSync(inside);
  writeFileSync(join(inside, "package.json"), packageJson("0.1.0"));
  expect(stampOf(inside)).toEqual({ version: "0.1.0" });
  rmSync(inside, { recursive: true });
  const shallow = join(newFolder(), "shallow");
  git(folder, "clone", "-q", "--depth", "2", `file://${folder}`, shallow);
  git(shallow, "fetch", "-q", "--depth", "1", "origin", "tag", "v0.1.0");
  expect(stampOf(shallow)).toEqual({
    version: "0.1.0",
    commit: git(folder, "rev-parse", "HEAD"),
    date: expect.any(String),
  });
  // Here the tag is there, but not all commits since it.
  git(folder, "checkout", "-q", "-b", "side", "v0.1.0");
  commit(folder, "side one");
  commit(folder, "side two");
  git(folder, "checkout", "-q", "--detach", "v0.1.0");
  git(folder, "merge", "-q", "--no-ff", "-m", "both", "side");
  git(folder, "checkout", "-q", "-B", "both");
  expect(stampOf(folder).after).toBe(3);
  const partly = join(newFolder(), "partly");
  git(folder, "clone", "-q", "--depth", "2", "--branch", "both", `file://${folder}`, partly);
  git(partly, "fetch", "-q", "origin", "tag", "v0.1.0");
  expect(git(partly, "rev-list", "--count", "v0.1.0..HEAD")).toBe("2");
  expect(stampOf(partly)).toEqual({
    version: "0.1.0",
    commit: git(folder, "rev-parse", "HEAD"),
    date: expect.any(String),
  });
  rmSync(join(folder, ".git"), { recursive: true });
  expect(stampOf(folder)).toEqual({ version: "0.1.0" });
});

test("the stamp is the last layer of an image, so the packages stay in the cache", () => {
  for (const part of [
    "server",
    "runner",
    "proxy",
    "helper",
    "setup",
    "agent-claude",
    "agent-codex",
    "agent-agy",
    "tool-gh",
    "tool-glab",
  ]) {
    const lines = readFileSync(join(REPO, `docker/Dockerfile.${part}`), "utf8").split("\n");
    const stamp = lines.indexOf('ARG RUNVO_BUILD="{}"');
    expect(stamp).toBeGreaterThan(0);
    expect(lines[stamp + 1]).toMatch(
      /^RUN (?:mkdir -p \/app && )?printf .*"\$RUNVO_BUILD" > (?:\/app\/)?build\.json$/,
    );
    const after = lines.slice(stamp + 2).filter((line) => /^(FROM|COPY|ADD|RUN)\b/.test(line));
    if (part.startsWith("tool-")) {
      expect(after[0]).toBe("FROM scratch");
      expect(after.at(-1)).toBe("COPY --from=stamp /app/build.json /app/build.json");
      expect(after.slice(1, -1).every((line) => /^COPY --from=(download|footer) /.test(line))).toBe(
        true,
      );
    } else {
      expect(after).toEqual([]);
    }
    expect(lines.slice(0, stamp).join("\n")).not.toContain("RUNVO_BUILD");
  }
});

test("the version of an agent or tool in its label is the one its build compared with --version", () => {
  for (const [part, program, name] of [
    ["agent-claude", "claude", "CLI_VERSION"],
    ["agent-codex", "codex", "CLI_VERSION"],
    ["agent-agy", "agy", "CLI_VERSION"],
    ["tool-gh", "/tools/gh", "GH_VERSION"],
    ["tool-glab", "/tools/glab", "GLAB_VERSION"],
  ]) {
    const text = readFileSync(join(REPO, `docker/Dockerfile.${part}`), "utf8");
    expect([part, text.match(new RegExp(`^ARG ${name}=[\\d.]+$`, "gm"))?.length]).toEqual([
      part,
      1,
    ]);
    expect(text).toContain(`runvo.program-version="$${name}"`);
    expect(text).toMatch(new RegExp(`^RUN .*${program} --version.*\\$${name}"`, "m"));
    // Nowhere as a number that could stay behind.
    const number = new RegExp(`^ARG ${name}=([\\d.]+)$`, "m").exec(text)?.[1] ?? "none";
    expect(text.split(number).length).toBe(2);
  }
});

test("image builds reject a different complete version token or a failing version command", () => {
  for (const [part, program, variable, output] of [
    ["agent-claude", "claude", "CLI_VERSION", "1.2.3 (Claude Code)"],
    ["agent-codex", "codex", "CLI_VERSION", "codex-cli 1.2.3"],
    ["agent-agy", "agy", "CLI_VERSION", "agy 1.2.3"],
    ["tool-gh", "/tools/gh", "GH_VERSION", "gh version 1.2.3 (date)"],
    ["tool-glab", "/tools/glab", "GLAB_VERSION", "glab 1.2.3 (45c9976d)"],
  ] as const) {
    const instructions = readFileSync(join(REPO, `docker/Dockerfile.${part}`), "utf8");
    const line =
      instructions
        .split("\n")
        .find((line) => line.startsWith("RUN ") && line.includes(`${program} --version`)) ?? "";
    const check = line
      .slice(4)
      .replace(/^npm .*?npm cache clean --force && /, "")
      .replace(program, "program");
    for (const [message, status, accepted] of [
      [output, "0", true],
      [output.replace("1.2.3", "1.2.3-rc.1"), "0", false],
      [output, "1", false],
    ] as const) {
      const done = Bun.spawnSync(
        [
          "sh",
          "-c",
          `program() { printf '%s\\n' "$OUTPUT"; return "$STATUS"; }; rm() { :; }; ${check}`,
        ],
        {
          env: { ...process.env, [variable]: "1.2.3", STATUS: status, OUTPUT: message },
        },
      );
      expect([part, message, status, done.exitCode === 0]).toEqual([
        part,
        message,
        status,
        accepted,
      ]);
    }
  }
});

/** A folder with the real scripts and a pretended Docker that writes down each build. */
function installation(docker: string) {
  const folder = repository();
  for (const part of [
    "docker",
    "packages/db/src/migrations",
    "apps",
    "tests/fakes",
    "bin",
    ".runvo",
  ])
    mkdirSync(join(folder, part), { recursive: true });
  for (const part of [
    "setup",
    "update",
    "docker/agent-home.sh",
    "docker/backup-folder.sh",
    "docker/schemas.sh",
    "docker/stamp.sh",
    "docker/Dockerfile.agent-codex",
    "bun.lock",
    ".gitignore",
  ])
    cpSync(join(REPO, part), join(folder, part));
  writeFileSync(join(folder, ".gitignore"), "\nbin/\nbuilds\nbuilt/\norder\n", { flag: "a" });
  git(folder, "add", ".");
  commit(folder, "scripts");
  writeFileSync(join(folder, "bin/docker"), docker, { mode: 0o755 });
  const env = {
    ...GIT,
    PATH: `${join(folder, "bin")}:${process.env.PATH}`,
    BUILDS: join(folder, "builds"),
  };
  const builds = () => {
    const lines = existsSync(env.BUILDS) ? readFileSync(env.BUILDS, "utf8").trim().split("\n") : [];
    rmSync(env.BUILDS, { force: true });
    return new Map(lines.map((line) => [/Dockerfile\.(\S+)/.exec(line)?.[1] ?? "", line]));
  };

  const setting = (name: string) =>
    new RegExp(`^${name}=(.*)$`, "m").exec(readFileSync(join(folder, ".runvo.env"), "utf8"))?.[1];
  return { folder, env, builds, setting };
}

function expectStamped(builds: Map<string, string>, folder: string) {
  const stamp = stampOf(folder);
  expect([...builds.keys()].sort()).toEqual([
    "agent-codex",
    "helper",
    "proxy",
    "runner",
    "server",
    "setup",
    "tool-gh",
    "tool-glab",
  ]);
  for (const [part, line] of builds) {
    for (const label of [
      `runvo.version=${stamp.version}`,
      `runvo.commit=${stamp.commit}`,
      `runvo.date=${stamp.date}`,
    ])
      expect([part, line]).toEqual([part, expect.stringContaining(`--label ${label}`)]);
    const file = `--build-arg RUNVO_BUILD=${JSON.stringify(stamp)}`;
    expect([part, line]).toEqual([part, expect.stringContaining(file)]);
  }
}

test("./setup stamps every image and only dates a changed installation", () => {
  const { folder, env, builds, setting } = installation(`#!/bin/bash
case "$1 $2" in
  build*)
    printf '%s\\n' "$*" >> "$BUILDS"
    if [[ "$*" = *Dockerfile.server* ]]; then mkdir -p built; git rev-parse HEAD > built/server; fi ;;
  'image inspect')
    if [[ "\${*: -1}" = *-server:local && -f built/server ]]; then cat built/server; else echo sha256:id; fi ;;
  'volume inspect') if [[ "$*" = *-f* ]]; then name="\${*: -1}"; name="\${name#$(sed -n 's/^RUNVO_INSTALLATION=//p' .runvo.env)-}"; echo "$(sed -n 's/^RUNVO_INSTALLATION=//p' .runvo.env)/$name"; fi ;;
esac
`);
  const before = Math.floor(Date.now() / 1000) * 1000;
  run(["bash", "./setup"], folder, env);
  expectStamped(builds(), folder);
  expect(Date.parse(setting("RUNVO_UPDATED_AT") ?? "")).toBeGreaterThanOrEqual(before);
  const past = "2020-01-01T00:00:00Z";
  writeFileSync(
    join(folder, ".runvo.env"),
    readFileSync(join(folder, ".runvo.env"), "utf8").replace(
      /^RUNVO_UPDATED_AT=.*$/m,
      `RUNVO_UPDATED_AT=${past}`,
    ),
  );
  run(["bash", "./setup"], folder, env);
  expect(setting("RUNVO_UPDATED_AT")).toBe(past);
  commit(folder, "a new build");
  run(["bash", "./setup"], folder, env);
  expect(Date.parse(setting("RUNVO_UPDATED_AT") ?? "")).toBeGreaterThan(Date.parse(past));
});

test("./setup stamps even the temporary image that verifies a backup", () => {
  const { folder, env, builds } = installation(`#!/bin/bash
case "$1" in
  build) printf '%s\\n' "$*" >> "$BUILDS" ;;
  run) exit 1 ;;
esac
`);
  mkdirSync(join(folder, "built"));
  writeFileSync(join(folder, "built/backup.rvb"), "");
  const result = Bun.spawnSync(
    ["bash", "./setup", "--from", "built/backup.rvb", "--yes-unsealed"],
    { cwd: folder, env },
  );
  expect(result.exitCode).toBe(1);
  const stamp = stampOf(folder);
  const verify = builds().get("setup");
  expect(verify).toContain("--label runvo.version=" + stamp.version);
  expect(verify).toContain("--label runvo.commit=" + stamp.commit);
  expect(verify).toContain("--label runvo.date=" + stamp.date);
  expect(verify).toContain(`--build-arg RUNVO_BUILD=${JSON.stringify(stamp)}`);
  expect(existsSync(join(folder, ".runvo.env"))).toBe(false);
});

test("./update stamps every image, also when only the commit is new, and notes when it really updated", () => {
  const { folder, env, builds, setting } = installation(`#!/bin/bash
tag="\${*: -1}"
case "$1 $2" in
  build*)
    printf '%s\\n' "$*" >> "$BUILDS"
    while [ "$1" != -t ]; do shift; done
    mkdir -p built; touch "built/$2" ;;
  'image inspect') if [[ "$tag" = runvo-* ]]; then test -f "built/$tag" || exit 1; fi; echo sha256:id ;;
  'volume inspect') if [[ "$4" = *runvo.volume* ]]; then echo "this/\${tag#this-}"; elif [ "$3" = -f ]; then echo this; fi ;;
  'run --rm') echo 1; if [ "$tag" != version ]; then echo 1; fi ;;
  'ps -q')
    case "$*" in
      *service=runner*) echo runner ;;
      *service=server*) echo server ;;
      *service=tailscale*) echo tailscale ;;
    esac ;;
  compose*)
    case "$*" in
      *'up '*tailscale) echo tailscale >> order ;;
      *'up '*server) echo server >> order ;;
    esac ;;
  'exec server')
    if [ "$3" = sh ]; then printf '1\\n1\\n'; elif [ "$tag" = finish ]; then echo finish >> order; fi ;;
  'exec runner') printf '1\\n1\\n' ;;
  'exec -u') if [[ "$*" = *' drain'* ]]; then echo quiet; fi ;;
esac
`);
  writeFileSync(join(folder, ".runvo.env"), "RUNVO_INSTALLATION=this\nRUNVO_PROJECT=this\n");
  writeFileSync(join(folder, ".runvo/installation.json"), '{"ready":true}');
  const update = () => run(["bash", "./update"], folder, env);
  const past = "2020-01-01T00:00:00Z";
  const makeOld = () =>
    writeFileSync(
      join(folder, ".runvo.env"),
      readFileSync(join(folder, ".runvo.env"), "utf8").replace(
        /^RUNVO_UPDATED_AT=.*$/m,
        `RUNVO_UPDATED_AT=${past}`,
      ),
    );
  update();
  expect(readFileSync(join(folder, "order"), "utf8")).toBe("tailscale\nserver\nfinish\n");
  expectStamped(builds(), folder);
  expect(Date.parse(setting("RUNVO_UPDATED_AT") ?? "")).toBeGreaterThan(Date.parse(past));
  makeOld();
  update();
  expect(builds().size).toBe(0);
  expect(setting("RUNVO_UPDATED_AT")).toBe(past);
  commit(folder, "only a text");
  update();
  expectStamped(builds(), folder);
  expect(setting("RUNVO_UPDATED_AT")).not.toBe(past);
});

test("the server, runner and proxy are told when they were updated", () => {
  const compose = readFileSync(join(REPO, "docker/compose.prod.yml"), "utf8");
  for (const part of ["server", "runner", "proxy"]) {
    const service = compose.split(`\n  ${part}:\n`)[1]?.split(/\n {0,2}\S/)[0];
    expect(service).toContain(`RUNVO_UPDATED_AT: \${RUNVO_UPDATED_AT:-}`);
  }
});
