import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stepFooter } from "@runvo/core";

const template = "Written by Runvo · {pipeline} · run {run}";

const footer = stepFooter(
  { template, comments: true, descriptions: true },
  { pipeline: "Tests", step: "script", run: "01900000-0000-7000-8000-000000000001" },
);

if (!footer) throw new Error("Missing footer");
const { line } = footer;
const closingText = "Runvo run 01900000-0000-7000-8000-000000000002 failed: 3 tests are red";
const body = "-first line with 'quotes' and \"spaces\"\nsecond line\n";
const added = body + "\n" + line;
const large = "line of a big body\n".repeat(30_000);
const untouched = ["gh", "api", "/repos/example", "-b", body];

const cases: {
  args: string[];
  want?: string[];
  stdin?: string;
  file?: string;
  scope?: "comments" | "descriptions" | "off";
}[] = [
  {
    args: ["gh", "-R", "owner/space repo", "issue", "create", "--title=--body", "-b", body],
    want: ["-R", "owner/space repo", "issue", "create", "--title=--body", "-b", added],
  },
  {
    args: ["gh", "issue", "comment", "99", "--body=" + body],
    want: ["issue", "comment", "99", "--body=" + added],
  },
  {
    args: ["gh", "pr", "create", "--title", "--body", "--body", body],
    want: ["pr", "create", "--title", "--body", "--body", added],
  },
  {
    args: ["gh", "pr", "comment", "--edit-last", "-b", `before\n\n${line}\n\n${line}\n`],
    want: ["pr", "comment", "--edit-last", "-b", "before\n\n" + line],
  },
  {
    args: ["gh", "pr", "comment", "--edit-last", "-b", closingText],
    want: ["pr", "comment", "--edit-last", "-b", closingText + "\n\n" + line],
  },
  { args: ["gh", "pr", "review", "-cb" + body], want: ["pr", "review", "-cb=" + added] },
  { args: ["gh", "pr", "review", "--approve", "-b", added] },
  {
    args: ["gh", "pr", "review", "--comment", "--body-file", "-"],
    want: ["pr", "review", "--comment", "--body-file", "FILE"],
    stdin: large,
    file: large + "\n" + line,
  },
  {
    args: ["gh", "issue", "comment", "-F", "-body file.txt"],
    want: ["issue", "comment", "-F", "FILE"],
    file: large + "\n" + line,
  },
  {
    args: ["gh", "pr", "create", "--body-file=-body file.txt"],
    want: ["pr", "create", "--body-file=FILE"],
    file: large + "\n" + line,
  },
  {
    args: ["gh", "issue", "comment", "-F-"],
    want: ["issue", "comment", "-F=FILE"],
    stdin: body,
    file: added,
  },
  {
    args: ["gh", "pr", "review", "--comment", "-F", "-"],
    want: ["pr", "review", "--comment", "-F", "FILE"],
    stdin: " \n",
    file: " \n",
  },
  ...(process.arch === "x64"
    ? [
        {
          args: ["gh", "issue", "comment", "-b", "x".repeat(131_070)],
          want: ["issue", "comment", "--body-file=FILE"],
          file: `${"x".repeat(131_070)}\n\n${line}`,
        },
        { args: ["glab", "issue", "note", "1", "-m", "x".repeat(131_070)] },
      ]
    : []),
  {
    args: ["glab", "issue", "create", "-t", "a title", "-d", body],
    want: ["issue", "create", "-t", "a title", "-d", added],
  },
  {
    args: ["glab", "mr", "create", "--description=" + body],
    want: ["mr", "create", "--description=" + added],
  },
  {
    args: ["glab", "mr", "create", "--description", "x".repeat(64_000)],
    want: ["mr", "create", "--description", `${"x".repeat(64_000)}\n\n${line}`],
  },
  { args: ["glab", "issue", "note", "1", "-m", body], want: ["issue", "note", "1", "-m", added] },
  {
    args: ["glab", "mr", "note", "1", "--message", body],
    want: ["mr", "note", "1", "--message", added],
  },
  {
    args: ["glab", "mr", "note", "create", "1", "--message", body],
    want: ["mr", "note", "create", "1", "--message", added],
  },
  {
    args: ["glab", "mr", "note", "update", "1", "42", "-m", `before\n\n${closingText}`],
    want: ["mr", "note", "update", "1", "42", "-m", `before\n\n${closingText}\n\n${line}`],
  },
  { args: ["glab", "mr", "note", "1", "-m", ""] },
  { args: ["glab", "mr", "note", "create", "1", "-m", " \n"], stdin: body },
  { args: ["gh", "pr", "review", "--comment", "-b", ""] },
  ...[
    ["gh", "issue"],
    ["gh", "pr"],
    ["glab", "issue"],
    ["glab", "mr"],
  ].map(([tool = "", resource = ""]) => {
    const flag = tool === "gh" ? "-b" : "-d";
    return { args: [tool, resource, "new", flag, body], want: [resource, "new", flag, added] };
  }),
  { args: ["gh", "issue", "create", "-b", body], scope: "comments" },
  { args: ["gh", "issue", "comment", "-b", body], scope: "descriptions" },
  { args: ["glab", "issue", "note", "-m", body], scope: "off" },
  ...[
    untouched,
    ["gh", "release", "create", "v1", "-b", body],
    ["gh", "pr", "edit", "-b", body],
    ["gh", "issue", "comment", "4", "--delete-last", "-b", body],
    ["gh", "issue", "comment", "4", "--editor"],
    ["gh", "issue", "comment", "4", "-F", "missing"],
    ["gh", "issue", "create", "--title", "--body", "--template", "example"],
    ["gh", "pr", "create", "--fill"],
    ["gh", "pr", "create", "--web"],
    ["gh", "pr", "create", "--", "-b", body],
    ["glab", "mr", "create", "-d-"],
    ["glab", "mr", "note", "delete", "1", "42", "-m", body],
    ["glab", "release", "create", "--description", body],
  ].map((args) => ({ args })),
];

const go = Bun.which("go");
const busybox = Bun.which("busybox");
const shells = [["sh"], ...(busybox ? [[busybox, "sh"]] : [])];

function buildWrapper(go: string, path: string) {
  const build = Bun.spawnSync([go, "build", "-o", path, join(import.meta.dir, "main.go")], {
    env: { ...process.env, CGO_ENABLED: "0" },
  });
  expect(build.stderr.toString()).toBe("");
  expect(build.exitCode).toBe(0);
}

for (const shell of shells) {
  test.skipIf(!go || process.platform !== "linux")(
    `footer forwards writes and passthrough commands through ${shell.join(" ")}`,
    async () => {
      if (!go) throw new Error("Go is unavailable");
      const dir = await mkdtemp(join(tmpdir(), "runvo-footer-"));
      try {
        const wrappers = join(dir, "footer");
        await mkdir(wrappers);
        buildWrapper(go, join(wrappers, "gh"));
        await copyFile(join(wrappers, "gh"), join(wrappers, "glab"));
        const fake = join(dir, "fake.ts");
        await writeFile(
          fake,
          `
        import { readFileSync } from "node:fs";
        const args = process.argv.slice(2);
        let file;
        for (const [i, arg] of args.entries()) {
          const at = arg.indexOf("/proc/self/fd/");
          if (at >= 0) {
            file = readFileSync(arg.slice(at), "utf8");
            args[i] = arg.slice(0, at) + "FILE";
          }
        }
        console.log(JSON.stringify({ args, file, stdin: readFileSync(0, "utf8") }));
        console.error("real stderr");
        process.exit(47);
      `,
        );
        for (const tool of ["gh", "glab"]) {
          await writeFile(join(dir, tool), '#!/bin/sh\nexec "$RUNVO_BUN" "$RUNVO_FAKE" "$@"\n', {
            mode: 0o755,
          });
        }
        await writeFile(join(dir, "-body file.txt"), large);
        for (const { args, want, stdin, file, scope } of cases) {
          const [tool, ...rest] = args;
          if (!tool) throw new Error("Missing tool");
          const result = Bun.spawnSync(
            [...shell, "-c", 'exec "$@"', "runvo-test", join(wrappers, tool), ...rest],
            {
              cwd: dir,
              stdin: Buffer.from(stdin ?? "stdin stays"),
              env: {
                ...process.env,
                RUNVO_BUN: process.execPath,
                RUNVO_FAKE: fake,
                RUNVO_TOOL_FOOTER: line,
                RUNVO_TOOL_FOOTER_COMMENTS: Number(!scope || scope === "comments").toString(),
                RUNVO_TOOL_FOOTER_DESCRIPTIONS: Number(
                  !scope || scope === "descriptions",
                ).toString(),
              },
            },
          );
          expect(result.exitCode).toBe(47);
          expect(result.stderr.toString()).toBe("real stderr\n");
          expect({ command: rest.slice(0, 2), ...JSON.parse(result.stdout.toString()) }).toEqual({
            command: rest.slice(0, 2),
            args: want ?? rest,
            ...(file !== undefined && { file }),
            stdin: file !== undefined && stdin !== undefined ? "" : (stdin ?? "stdin stays"),
          });
        }
        expect((await readdir(dir)).sort()).toEqual([
          "-body file.txt",
          "fake.ts",
          "footer",
          "gh",
          "glab",
        ]);
        await writeFile(
          join(dir, "gh"),
          "#!/bin/sh\ntrap 'exit 53' TERM\nprintf 'ready\\n'\nwhile :; do sleep 0.05; done\n",
        );
        const child = Bun.spawn(
          [...shell, "-c", 'exec "$@"', "runvo-test", join(wrappers, "gh"), ...untouched.slice(1)],
          { stdout: "pipe" },
        );
        try {
          const reader = child.stdout.getReader();
          expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
          reader.releaseLock();
          child.kill("SIGTERM");
          expect(await child.exited).toBe(53);
        } finally {
          child.kill();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    90_000,
  );
}

// Point this at glab from Dockerfile.tool-glab to exercise the pinned CLI against a local API.
const pinnedGlab = process.env.RUNVO_TEST_GLAB;
test.skipIf(!go || !pinnedGlab || process.platform !== "linux")(
  "pinned glab sends the footer, and a text at the size limit without it",
  async () => {
    if (!go || !pinnedGlab) throw new Error("Go and glab are required");
    const dir = await mkdtemp(join(tmpdir(), "runvo-glab-footer-"));
    const descriptions: string[] = [];
    const notes: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const web = `${server.url}team/repo`;
        const project = {
          id: 1,
          path_with_namespace: "team/repo",
          default_branch: "main",
          web_url: web,
          http_url_to_repo: `${web}.git`,
          merge_requests_enabled: true,
        };
        const mr = {
          iid: 1,
          project_id: 1,
          source_project_id: 1,
          target_project_id: 1,
          web_url: project.web_url + "/-/merge_requests/1",
        };
        if (request.method === "POST" && path.endsWith("/merge_requests")) {
          descriptions.push((await request.json()).description);
          return Response.json(mr);
        }
        if (request.method === "POST" && path.endsWith("/discussions")) {
          notes.push((await request.json()).body);
          return Response.json({ id: "discussion", notes: [{ id: 1 }] });
        }
        if (path.endsWith("/merge_requests/1")) return Response.json(mr);
        if (path.endsWith("/users")) return Response.json([]);
        if (path.startsWith("/api/v4/projects/")) return Response.json(project);
        return new Response("Unexpected API request", { status: 404 });
      },
    });
    try {
      await mkdir(join(dir, "footer"));
      await copyFile(pinnedGlab, join(dir, "glab"));
      buildWrapper(go, join(dir, "footer/glab"));
      expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
      expect(
        Bun.spawnSync(["git", "-C", dir, "remote", "add", "origin", `${server.url}team/repo.git`])
          .exitCode,
      ).toBe(0);
      const config = join(dir, "config");
      await mkdir(config);
      const host = server.url.host;
      await writeFile(
        join(config, "config.yml"),
        JSON.stringify({
          hosts: { [host]: { api_host: host, api_protocol: "http", git_protocol: "http" } },
        }),
        { mode: 0o600 },
      );
      const run = async (args: string[]) => {
        const child = Bun.spawn([join(dir, "footer/glab"), ...args], {
          cwd: dir,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          env: {
            ...process.env,
            GLAB_CONFIG_DIR: config,
            GITLAB_HOST: server.url.origin,
            GLAB_NO_PROMPT: "true",
            GLAB_CHECK_UPDATE: "false",
            RUNVO_TOOL_FOOTER: line,
            RUNVO_TOOL_FOOTER_COMMENTS: "1",
            RUNVO_TOOL_FOOTER_DESCRIPTIONS: "1",
          },
        });
        const stderr = await child.stderr.text();
        expect(await child.exited, stderr).toBe(0);
      };
      await run([
        "mr",
        "new",
        "--description",
        "Body",
        "--title",
        "Title",
        "--source-branch",
        "feature",
        "--target-branch",
        "main",
        "--yes",
      ]);
      expect(descriptions).toEqual([`Body\n\n${line}`]);
      if (process.arch === "x64") {
        const message = "x".repeat(131_070);
        await run(["mr", "note", "create", "1", "-m", message]);
        expect(notes).toEqual([message]);
      }
    } finally {
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
