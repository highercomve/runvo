import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, MEMORY_FOLDER } from "@runvo/core";
import { launchSpec, type SharedMemories } from "@runvo/protocol";
import * as tree from "../files/tree";
import type { RunnerSettings } from "../interfaces";
import { agentFiles, loginPath } from "./agent-files";
import { mountsFor } from "./containers";
import { openDocker, withContainer } from "./docker";

const targets = {
  claude: "/etc/claude-code/.claude/skills",
  codex: "/home/agent/.agents/skills",
  agy: "/home/agent/.gemini/config/skills",
};

const cliNames = ["claude", "codex", "agy"] as const;
const config = "/home/agent/.gemini/config";
const executionId = () => id<"execution">().parse(Bun.randomUUIDv7());
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const skillText = (text = "Keep notes.") =>
  `---\nname: review\ndescription: Review a patch\n---\n${text}`;

function bundle(text?: string) {
  const entry = { name: "review", files: [{ path: "SKILL.md", text: skillText(text) }] };
  return { hash: digest([{ name: entry.name, revision: digest(entry) }]), items: [entry] };
}

async function lab() {
  const root = await mkdtemp(join(tmpdir(), "runvo-skills-"));
  const installation = `skills-${Bun.randomUUIDv7()}`;
  const homes = Object.fromEntries(
    cliNames.map((name) => [name, { image: "agent", homeFolder: join(root, name) }]),
  );
  const shared = join(root, "shared");
  const run = join(root, "run");
  const login = executionId();
  const settings: RunnerSettings = {
    installation,
    dockerSocket: "",
    database: "",
    filesFolder: root,
    filesVolume: "",
    proxySocket: "",
    proxyContainer: "",
    labels: {},
    graceSeconds: 0,
    sharedFolder: shared,
    agent: { homes, runFolder: run, serverGroup: process.getgid?.() ?? 2000 },
  };
  const folders = [shared, run, ...cliNames.map((cli) => join(root, cli))];
  await Promise.all(folders.map((folder) => mkdir(folder)));
  const loginFolder = (cli: string) => join(root, cli, loginPath(login));
  const parts = agentFiles(settings);
  if (!parts?.shared) throw new Error("No skill cache");
  return {
    root,
    installation,
    shared,
    cache: parts.shared,
    folders,
    loginFolder,
    prepare: async (
      cli: string,
      skills: ReturnType<typeof bundle> | undefined,
      signIn = false,
      memories?: SharedMemories,
    ) => {
      if (!signIn) await mkdir(loginFolder(cli), { recursive: true });
      const execution = executionId();
      const agent = skills || memories;
      const spec = launchSpec.parse({
        owner: "run/review",
        epoch: 0,
        execution,
        startKey: "one",
        generation: 1,
        kind: agent ? "agent" : "ask_cli",
        image: "agent",
        skills,
        memories,
        ...(agent
          ? { agent: { agent: cli, permissions: "allow", callLimit: 10 } }
          : { ask: { agent: cli, command: ["models"] } }),
        login: { id: login, folder: loginPath(login) },
        env: {},
        secrets: [],
        tools: [],
        files: { from: "none", siblings: {} },
        hosts: [],
        limits: { seconds: 30, cpu: 1, memoryMb: 128, diskMb: 128, logMb: 10 },
      });
      return parts.prepare(cli, spec, agent ? execution : undefined, signIn);
    },
    close: () => rm(root, { recursive: true, force: true }),
  };
}

test("a half-written skill set is rebuilt before it can be mounted, and unneeded sets are removed", async () => {
  const t = await lab();
  try {
    const skills = bundle();
    const partial = join(t.shared, "sets", `.partial-${skills.hash}`);
    await mkdir(partial, { recursive: true });
    await writeFile(join(partial, "incomplete"), "partial");
    const [mounts, other] = await Promise.all([
      t.prepare("claude", skills),
      t.prepare("codex", skills),
    ]);
    expect(mounts.find(({ at }) => at === targets.claude)).toEqual({
      volume: `${t.installation}-agent-shared`,
      subpath: `sets/${skills.hash}/skills`,
      at: targets.claude,
      readOnly: true,
    });
    expect(other.find(({ at }) => at === targets.codex)?.subpath).toBe(
      `sets/${skills.hash}/skills`,
    );
    expect(other.some(({ at }) => at === targets.claude)).toBe(false);
    expect(await readdir(join(t.shared, "sets"))).toEqual([skills.hash]);
    expect(
      await readFile(join(t.shared, "sets", skills.hash, "skills/review/SKILL.md"), "utf8"),
    ).toBe(skillText());
    const changed = bundle("New content");
    await t.prepare("claude", changed);
    expect(
      await readFile(join(t.shared, "sets", skills.hash, "skills/review/SKILL.md"), "utf8"),
    ).toBe(skillText());
    await t.cache.tidy(() => new Set([skills.hash]));
    expect(await readdir(join(t.shared, "sets"))).toEqual([skills.hash]);
    await t.cache.tidy(() => new Set());
    expect(await readdir(join(t.shared, "sets"))).toEqual([]);
  } finally {
    await t.close();
  }
});

test("agy refuses a link at the nested target, and sign-ins and model checks get no skills", async () => {
  const t = await lab();
  try {
    const signIn = await t.prepare("agy", undefined, true);
    const modelCheck = await t.prepare("agy", undefined);
    for (const mounts of [signIn, modelCheck]) {
      expect(mounts.some(({ at }) => at === targets.agy)).toBe(false);
      expect(mounts.find(({ at }) => at === config)).toMatchObject({
        subpath: "steps/empty",
        readOnly: true,
      });
    }
    const target = join(t.loginFolder("agy"), "config/skills");
    await symlink(t.shared, target);
    await expect(t.prepare("agy", bundle())).rejects.toThrow(
      "A mount folder in this login is invalid.",
    );
    expect(await readdir(t.shared)).toEqual([]);
    await rm(target);
    const mounts = await t.prepare("agy", bundle());
    expect(mounts.find(({ at }) => at === config)).toMatchObject({
      subpath: `sets/${bundle().hash}/config`,
      readOnly: true,
    });
    expect(mounts.find(({ at }) => at === targets.agy)).toMatchObject({
      subpath: `sets/${bundle().hash}/skills`,
      readOnly: true,
    });
  } finally {
    await t.close();
  }
});

test("an interrupted removal leaves no published set and its remainder is swept", async () => {
  const t = await lab();
  try {
    const skills = bundle();
    const sets = join(t.shared, "sets");
    await t.prepare("claude", skills);
    const remove = spyOn(tree, "removeTree").mockImplementationOnce(async (path) => {
      await rm(join(path, "skills/review/SKILL.md"));
      throw new Error("Removal was interrupted.");
    });
    try {
      await expect(t.cache.tidy(() => new Set())).rejects.toThrow("Removal was interrupted.");
    } finally {
      remove.mockRestore();
    }
    expect(await readdir(sets)).not.toContain(skills.hash);
    await t.prepare("claude", skills);
    await t.cache.tidy(() => new Set([skills.hash]));
    expect(await readdir(sets)).toEqual([skills.hash]);
    expect(await readFile(join(sets, skills.hash, "skills/review/SKILL.md"), "utf8")).toBe(
      skillText(),
    );
  } finally {
    await t.close();
  }
});

async function docker(...args: string[]) {
  const command = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(20_000),
  });
  const [code, out, error] = await Promise.all([
    command.exited,
    new Response(command.stdout).text(),
    new Response(command.stderr).text(),
  ]);
  if (code) throw new Error(error);
  return out;
}

test.skipIf(process.env.RUNVO_DOCKER !== "1")(
  "Docker mounts shared skills read-only by subpath for Claude, Codex and agy",
  async () => {
    const t = await lab();
    const volume = `${t.installation}-agent-shared`;
    const agyHome = `${t.installation}-agent-home-agy`;
    const label = `runvo.test=${t.installation}`;
    const engine = openDocker("/var/run/docker.sock");
    const made: string[] = [];
    try {
      for (const [name, folder] of [
        [volume, t.shared],
        [agyHome, join(t.root, "agy")],
      ] as const) {
        await docker(
          "volume",
          "create",
          "--label",
          label,
          "--opt",
          "type=none",
          "--opt",
          "o=bind",
          "--opt",
          `device=${folder}`,
          name,
        );
        made.push(name);
      }
      for (const cli of cliNames) {
        await t.prepare(cli, undefined, true);
        const mounts = (await t.prepare(cli, bundle())).filter(
          ({ at }) =>
            at === targets[cli] ||
            (cli === "agy" && (at === config || at === "/home/agent/.gemini")),
        );
        const body = [
          'cat "$1/review/SKILL.md"',
          'if touch "$1/write-test" 2>/dev/null; then exit 1; fi',
          'if mv "$1/review" "$1/renamed" 2>/dev/null; then exit 1; fi',
          'if [ "$2" = agy ]; then test "$(ls -A "$(dirname "$1")")" = skills; fi',
        ].join("\n");
        await withContainer(
          engine,
          {
            Image: "runvo-helper-test",
            Labels: { "runvo.test": t.installation },
            User: "0:0",
            Cmd: ["/bin/sh", "-ec", body, "test", targets[cli], cli],
            HostConfig: { ReadonlyRootfs: true, NetworkMode: "none", Mounts: mountsFor(mounts) },
          },
          async (id) => {
            expect(await docker("start", "-a", id)).toBe(skillText());
            const seen = await engine.ask<{
              Mounts: { Name: string; Destination: string; RW: boolean }[];
            }>("GET", `/containers/${id}/json`);
            for (const { at } of mounts.filter(
              ({ volume }) => volume === `${t.installation}-agent-shared`,
            )) {
              expect(seen.Mounts).toContainEqual(
                expect.objectContaining({ Name: volume, Destination: at, RW: false }),
              );
            }
          },
        );
      }
    } finally {
      const found = await docker("ps", "-aq", "--filter", `label=${label}`).catch(() => "");
      for (const name of found.trim().split("\n").filter(Boolean))
        await docker("rm", "-f", name).catch(() => "");
      for (const name of made.reverse()) await docker("volume", "rm", name);
      await t.close();
    }
  },
  90_000,
);

const project = "01900000-0000-7000-8000-000000000001";
const memory = "01900000-0000-7000-8000-000000000002.md";

const memories = (scope = project) => {
  const files = [
    { path: `global/${memory}`, text: "# Shared lesson\n" },
    { path: `projects/${scope}/${memory}`, text: "# Local lesson\n" },
  ];
  return { files, hash: digest(files) };
};

test("memories share the skill cache and mount only the scopes in the snapshot", async () => {
  const t = await lab();
  try {
    const bundle = memories();
    const other = memories("01900000-0000-7000-8000-000000000003");
    await t.prepare("codex", undefined, false, other);
    const mixed = [
      ...bundle.files,
      ...other.files.filter(({ path }) => path.startsWith("projects/")),
    ];
    await expect(
      t.prepare("claude", undefined, false, { files: mixed, hash: digest(mixed) }),
    ).rejects.toThrow("invalid paths");
    for (const cli of cliNames) {
      const mounts = await t.prepare(cli, undefined, false, bundle);
      const seen = mounts.filter(({ at }) => at.startsWith(MEMORY_FOLDER));
      expect(seen.map(({ at }) => at)).toEqual([
        `${MEMORY_FOLDER}/global`,
        `${MEMORY_FOLDER}/projects/${project}`,
      ]);
      expect(
        seen.every(
          ({ readOnly, subpath }) =>
            readOnly && subpath.startsWith(`sets/${bundle.hash}/memories/`),
        ),
      ).toBe(true);
    }
    expect(
      await readFile(
        join(t.shared, "sets", bundle.hash, "memories", "projects", project, memory),
        "utf8",
      ),
    ).toBe("# Local lesson\n");
    expect(
      (await t.prepare("claude", undefined)).some(({ at }) => at.startsWith(MEMORY_FOLDER)),
    ).toBe(false);
    expect(
      (await t.prepare("claude", undefined, true, bundle)).some(({ at }) =>
        at.startsWith(MEMORY_FOLDER),
      ),
    ).toBe(false);
    await t.cache.tidy(() => new Set([bundle.hash]));
    expect(await readdir(join(t.shared, "sets"))).toEqual([bundle.hash]);
  } finally {
    await t.close();
  }
});

test.skipIf(process.env.RUNVO_DOCKER !== "1")(
  "Docker mounts approved memories read-only by scope for Claude, Codex and agy",
  async () => {
    const t = await lab();
    const volume = `${t.installation}-agent-shared`;
    const engine = openDocker("/var/run/docker.sock");
    const label = `runvo.test=${t.installation}`;
    let made = false;
    try {
      await docker(
        "volume",
        "create",
        "--label",
        label,
        "--opt",
        "type=none",
        "--opt",
        "o=bind",
        "--opt",
        `device=${t.shared}`,
        volume,
      );
      made = true;
      await t.prepare("claude", undefined, false, memories("01900000-0000-7000-8000-000000000003"));
      for (const cli of cliNames) {
        const mounts = (await t.prepare(cli, undefined, false, memories())).filter(
          ({ volume: name }) => name === volume,
        );
        const body = [
          'cat "$1/global/$3" "$1/projects/$2/$3"',
          'test "$(ls -A "$1/projects")" = "$2"',
          'if touch "$1/global/write-test" 2>/dev/null; then exit 1; fi',
          'if mv "$1/projects/$2/$3" "$1/projects/$2/renamed" 2>/dev/null; then exit 1; fi',
        ].join("\n");
        await withContainer(
          engine,
          {
            Image: "runvo-helper-test",
            Labels: { "runvo.test": t.installation },
            User: "0:0",
            Cmd: ["/bin/sh", "-ec", body, "test", MEMORY_FOLDER, project, memory],
            HostConfig: { ReadonlyRootfs: true, NetworkMode: "none", Mounts: mountsFor(mounts) },
          },
          async (id) => {
            expect(await docker("start", "-a", id)).toBe("# Shared lesson\n# Local lesson\n");
          },
        );
      }
    } finally {
      const found = await docker("ps", "-aq", "--filter", `label=${label}`).catch(() => "");
      for (const name of found.trim().split("\n").filter(Boolean))
        await docker("rm", "-f", name).catch(() => "");
      if (made) await docker("volume", "rm", volume);
      await t.close();
    }
  },
  90_000,
);
