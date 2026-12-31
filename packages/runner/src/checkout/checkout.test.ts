import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionId } from "@runvo/core";
import type { LaunchSpec } from "@runvo/protocol";
import {
  CHECKOUT_MAX_SECONDS,
  checkoutScript,
  checkoutTemplate,
  isCommitSha,
  parseRepoUrl,
  parseSourceCheckResult,
  SAFE_GIT_ENV,
  SAFE_GIT_FLAGS,
  SOURCE_CHECK_MAX_SECONDS,
  sourceCheckScript,
} from "./index";

const DIGEST = `runvo-helper@sha256:${"a".repeat(64)}`;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const TEST_IMAGE = "runvo-helper-test";

function makeSpec(overrides: Partial<LaunchSpec> = {}): LaunchSpec {
  return {
    owner: "start-1/checkout",
    epoch: 1,
    execution: "exec-1" as ExecutionId,
    startKey: "page:1",
    generation: 1,
    kind: "checkout",
    image: DIGEST,
    env: { RUNVO_GIT_URL: "https://github.com/example/repo", RUNVO_GIT_COMMIT: COMMIT },
    secrets: [],
    tools: [],
    files: { from: "empty", siblings: {} },
    hosts: ["github.com"],
    limits: { seconds: 900, cpu: 1, memoryMb: 512, diskMb: 1024, logMb: 10 },
    ...overrides,
  };
}

describe("parseRepoUrl", () => {
  test("accepts clean public HTTPS URLs", () => {
    expect(parseRepoUrl("https://github.com/example/repo")).toEqual({
      ok: true,
      value: { url: "https://github.com/example/repo", host: "github.com" },
    });
    expect(parseRepoUrl("https://git.example.com/org/sub/repo.git")).toEqual({
      ok: true,
      value: { url: "https://git.example.com/org/sub/repo.git", host: "git.example.com" },
    });
  });

  test("refuses non-HTTPS, credentials, query, fragment and missing path", () => {
    expect(parseRepoUrl("http://github.com/example/repo").ok).toBe(false);
    expect(parseRepoUrl("git://github.com/example/repo").ok).toBe(false);
    expect(parseRepoUrl("file:///tmp/repo").ok).toBe(false);
    expect(parseRepoUrl("https://user:pass@github.com/example/repo").ok).toBe(false);
    expect(parseRepoUrl("https://token@github.com/example/repo").ok).toBe(false);
    expect(parseRepoUrl("https://github.com/example/repo?a=1").ok).toBe(false);
    expect(parseRepoUrl("https://github.com/example/repo#main").ok).toBe(false);
    expect(parseRepoUrl("https://github.com/").ok).toBe(false);
    expect(parseRepoUrl("not a url").ok).toBe(false);
  });
});

describe("checkoutTemplate", () => {
  test("enforces user 1000, no caps, readonly rootfs, safe git env and exact host", () => {
    const tpl = checkoutTemplate(
      makeSpec(),
      "net-1",
      [{ volume: "v", subpath: "s", at: "/workspace", readOnly: false }],
      { "runvo-test": "P3" },
      "http://proxy:8080",
    );
    expect(tpl.User).toBe("1000:1000");
    expect(tpl.WorkingDir).toBe("/workspace");
    expect(tpl.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(tpl.HostConfig.SecurityOpt).toEqual(["no-new-privileges"]);
    expect(tpl.HostConfig.ReadonlyRootfs).toBe(true);
    expect(tpl.HostConfig.Init).toBe(true);
    expect(tpl.HostConfig.NetworkMode).toBe("net-1");
    expect(tpl.Env).toContain("GIT_CONFIG_NOSYSTEM=1");
    expect(tpl.Env).toContain("GIT_TERMINAL_PROMPT=0");
    expect(tpl.Env).toContain("HOME=/tmp");
    expect(tpl.Env).toContain("https_proxy=http://proxy:8080");
    expect(SAFE_GIT_FLAGS).toContain("http.followRedirects=false");
    expect(SAFE_GIT_FLAGS).toContain("core.hooksPath=/dev/null");
    expect(SAFE_GIT_FLAGS).toContain("submodule.recurse=false");
    expect(SAFE_GIT_FLAGS).toContain("protocol.file.allow=never");
  });

  test("refuses any_public, mismatched host, secrets, tools, login, bad commit and excessive timeout", () => {
    expect(() => checkoutTemplate(makeSpec({ hosts: "any_public" }), "net", [], {})).toThrow();
    expect(() => checkoutTemplate(makeSpec({ hosts: ["evil.example"] }), "net", [], {})).toThrow();
    expect(() =>
      checkoutTemplate(makeSpec({ hosts: ["github.com", "evil.example"] }), "net", [], {}),
    ).toThrow();
    expect(() =>
      checkoutTemplate(
        makeSpec({ secrets: [{ id: "s" as never, version: 1, as: "TOK", value: "x" }] }),
        "net",
        [],
        {},
      ),
    ).toThrow();
    expect(() =>
      checkoutTemplate(
        makeSpec({ tools: [{ tool: "gh", id: "l" as never, folder: "f" }] }),
        "net",
        [],
        {},
      ),
    ).toThrow();
    expect(() =>
      checkoutTemplate(makeSpec({ login: { id: "l" as never, folder: "f" } }), "net", [], {}),
    ).toThrow();
    expect(() =>
      checkoutTemplate(
        makeSpec({ env: { RUNVO_GIT_URL: "https://github.com/a/b", RUNVO_GIT_COMMIT: "main" } }),
        "net",
        [],
        {},
      ),
    ).toThrow();
    expect(() =>
      checkoutTemplate(
        makeSpec({
          limits: {
            seconds: CHECKOUT_MAX_SECONDS + 1,
            cpu: 1,
            memoryMb: 512,
            diskMb: 1024,
            logMb: 10,
          },
        }),
        "net",
        [],
        {},
      ),
    ).toThrow();
    expect(() =>
      checkoutTemplate(
        makeSpec({
          kind: "source_check",
          env: { RUNVO_GIT_URL: "https://github.com/a/b", RUNVO_GIT_REF: "main" },
          limits: {
            seconds: SOURCE_CHECK_MAX_SECONDS + 1,
            cpu: 1,
            memoryMb: 512,
            diskMb: 1024,
            logMb: 10,
          },
        }),
        "net",
        [],
        {},
      ),
    ).toThrow();
  });

  test.each(["refs/pull/23/head", "refs/merge-requests/23/head"])(
    "accepts the provider ref %s for pinned checkout",
    (ref) => {
      const spec = makeSpec();
      spec.env.RUNVO_GIT_PULL_REF = ref;
      expect(checkoutTemplate(spec, "net", [], {}).Env).toContain(`RUNVO_GIT_PULL_REF=${ref}`);
      spec.env.RUNVO_GIT_PULL_REF = "refs/heads/main";
      expect(() => checkoutTemplate(spec, "net", [], {})).toThrow("provider pull request ref");
    },
  );

  test("isCommitSha accepts 40 and 64 lowercase hex only", () => {
    expect(isCommitSha(COMMIT)).toBe(true);
    expect(isCommitSha("b".repeat(64))).toBe(true);
    expect(isCommitSha("main")).toBe(false);
    expect(isCommitSha("A".repeat(40))).toBe(false);
    expect(isCommitSha("a".repeat(39))).toBe(false);
  });

  test("parseSourceCheckResult extracts the last valid JSON line", () => {
    expect(parseSourceCheckResult(["noise", `{"commit":"${COMMIT}","onBranch":true}`])).toEqual({
      commit: COMMIT,
      onBranch: true,
    });
    expect(parseSourceCheckResult([`{"commit":"${COMMIT}","onBranch":false}`])).toEqual({
      commit: COMMIT,
      onBranch: false,
    });
    expect(
      parseSourceCheckResult(["not json", '{"commit":"bad","onBranch":true}']),
    ).toBeUndefined();
  });
});

test("checkout peels an annotated workspace tag and still requires the approved commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "runvo-tag-"));
  try {
    const git = (args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: dir });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git(["init", "-q", "repo"]);
    git([
      "-C",
      "repo",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "first",
    ]);
    const commit = git(["-C", "repo", "rev-parse", "HEAD"]);
    git([
      "-C",
      "repo",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "tag",
      "-am",
      "Release",
      "v1",
    ]);
    const checkout = (name: string, approved: string) => {
      const workspace = mkdtempSync(join(dir, name));
      const shell = checkoutScript()
        .replaceAll("/workspace", '"$WORKSPACE"')
        .replaceAll("'protocol.file.allow=never'", "'protocol.file.allow=always'");
      return Bun.spawnSync(["sh", "-ec", shell], {
        env: {
          PATH: process.env.PATH,
          ...SAFE_GIT_ENV,
          WORKSPACE: workspace,
          RUNVO_GIT_URL: `file://${dir}/repo`,
          RUNVO_GIT_REF: "refs/tags/v1",
          RUNVO_GIT_COMMIT: approved,
        },
      });
    };
    expect(checkout("approved-", commit).exitCode).toBe(0);
    expect(checkout("mismatch-", COMMIT).exitCode).toBe(4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runInDocker(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("docker checkout integration against local HTTPS git server", () => {
  test("source_check accepts branch commit, refuses fork commit, checkout gets exact commit with no hooks/credentials, redirect refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runvo-p3-"));
    try {
      const script = [
        "set -eu",
        // Generate self-signed cert for localhost.
        'bun -e \'import { spawnSync } from "node:child_process"; const r = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", "/tmp/key.pem", "-out", "/tmp/cert.pem", "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]); if (r.status !== 0) process.exit(1);\'',
        // Create a bare git repo with a main branch commit and an unadvertised fork commit on
        // refs/pull/1/head.
        "mkdir -p /tmp/gitroot /tmp/work /tmp/ws",
        "git init --bare -b main /tmp/gitroot/repo.git >/dev/null",
        "git -C /tmp/gitroot/repo.git config http.uploadpack true",
        "git -C /tmp/gitroot/repo.git config uploadpack.allowAnySHA1InWant true",
        "git -C /tmp/gitroot/repo.git config uploadpack.allowReachableSHA1InWant true",
        "git -C /tmp/work init -b main >/dev/null",
        'git -C /tmp/work config user.email "test@example.com"',
        'git -C /tmp/work config user.name "Test"',
        'echo "hello" > /tmp/work/file.txt',
        "git -C /tmp/work add file.txt",
        'git -C /tmp/work commit -m "main commit" >/dev/null',
        'MAIN_SHA="$(git -C /tmp/work rev-parse HEAD)"',
        "git -C /tmp/work remote add origin /tmp/gitroot/repo.git",
        "git -C /tmp/work push origin main >/dev/null 2>&1",
        // Fork commit NOT on any refs/heads/*, pushed to refs/pull/1/head.
        "git -C /tmp/work checkout -b fork-branch >/dev/null 2>&1",
        'echo "from fork" > /tmp/work/fork.txt',
        "git -C /tmp/work add fork.txt",
        'git -C /tmp/work commit -m "fork commit" >/dev/null',
        'FORK_SHA="$(git -C /tmp/work rev-parse HEAD)"',
        "git -C /tmp/work push origin HEAD:refs/pull/1/head >/dev/null 2>&1",
        // Also create a branch literally named $FORK_SHA pointing at main, and a tag named
        // "onlytag".
        'git -C /tmp/work push origin "$MAIN_SHA:refs/heads/$FORK_SHA" >/dev/null 2>&1',
        'git -C /tmp/work tag onlytag "$MAIN_SHA"',
        "git -C /tmp/work push origin refs/tags/onlytag >/dev/null 2>&1",
        // Write a tiny Bun HTTPS server serving git smart-http and a /redirect.git endpoint to
        // another host.
        `cat > /tmp/server.ts << 'EOF'
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
const cert = readFileSync("/tmp/cert.pem");
const key = readFileSync("/tmp/key.pem");
const port = 18443;
const gitExecPath = (await new Response(spawn("git", ["--exec-path"]).stdout).text()).trim();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  tls: { cert, key },
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/redirect.git")) {
      return new Response(null, { status: 302, headers: { Location: "https://other.invalid/repo.git" + url.pathname.slice("/redirect.git".length) + url.search } });
    }
    const body = Buffer.from(await req.arrayBuffer());
    const env = {
      ...process.env,
      GIT_PROJECT_ROOT: "/tmp/gitroot",
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: req.method,
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers.get("content-type") ?? "",
      CONTENT_LENGTH: String(body.length),
    };
    const child = spawn(gitExecPath + "/git-http-backend", [], { env });
    child.stdin.write(body);
    child.stdin.end();
    const out: Buffer[] = [];
    for await (const chunk of child.stdout) out.push(Buffer.from(chunk));
    const full = Buffer.concat(out);
    const sep = full.indexOf("\\r\\n\\r\\n");
    const hdr = full.subarray(0, sep).toString("utf8");
    const payload = full.subarray(sep + 4);
    const headers = new Headers();
    let status = 200;
    for (const line of hdr.split("\\r\\n")) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k.toLowerCase() === "status") status = Number(v.split(" ")[0]);
      else headers.set(k, v);
    }
    return new Response(payload, { status, headers });
  },
});
console.log("READY " + server.port);
EOF`,
        "bun /tmp/server.ts > /tmp/server.log 2>&1 &",
        "SERVER_PID=$!",
        "trap 'kill $SERVER_PID 2>/dev/null || true' EXIT",
        "for i in $(seq 1 30); do grep -q READY /tmp/server.log && break; sleep 0.1; done",
        "export GIT_SSL_CAINFO=/tmp/cert.pem",
        `cat > /tmp/source_check.sh << 'RUNVO_SC_EOF'\n${sourceCheckScript()}\nRUNVO_SC_EOF`,
        `cat > /tmp/checkout.sh << 'RUNVO_CO_EOF'\n${checkoutScript()}\nRUNVO_CO_EOF`,
        // 1) source_check on main branch -> onBranch:true
        `export RUNVO_GIT_URL="https://127.0.0.1:18443/repo.git"`,
        `export RUNVO_GIT_REF="main"`,
        `MAIN_JSON="$(/bin/sh -e /tmp/source_check.sh)"`,
        'echo "MAIN_JSON=$MAIN_JSON"',
        // 2) source_check on fork commit -> onBranch:false (even though a branch is named
        // $FORK_SHA!)
        `export RUNVO_GIT_REF="$FORK_SHA"`,
        `FORK_JSON="$(/bin/sh -e /tmp/source_check.sh)"`,
        'echo "FORK_JSON=$FORK_JSON"',
        // 2b) explicit refs/heads/onlytag must NOT fall through to refs/tags/onlytag
        `export RUNVO_GIT_REF="refs/heads/onlytag"`,
        `if /bin/sh -e /tmp/source_check.sh >/dev/null 2>&1; then echo "HEAD_FALLTHROUGH=true"; else echo "HEAD_FALLTHROUGH=false"; fi`,
        // 3) redirect to another host is refused
        `export RUNVO_GIT_URL="https://127.0.0.1:18443/redirect.git"`,
        `export RUNVO_GIT_REF="main"`,
        `if /bin/sh -e /tmp/source_check.sh >/dev/null 2>&1; then echo "REDIRECT_ALLOWED=true"; else echo "REDIRECT_ALLOWED=false"; fi`,
        // 4) checkout exact main commit into empty /workspace
        `export RUNVO_GIT_URL="https://127.0.0.1:18443/repo.git"`,
        `export RUNVO_GIT_COMMIT="$MAIN_SHA"`,
        `mkdir -p /workspace`,
        `/bin/sh -e /tmp/checkout.sh`,
        'echo "CHECKED_OUT=$(cat /workspace/file.txt)"',
        'echo "HEAD=$(git -C /workspace rev-parse HEAD)"',
        'echo "MAIN_SHA=$MAIN_SHA"',
        'if [ -d /workspace/.git/hooks ]; then echo "HOOKS_LEFT=true"; else echo "HOOKS_LEFT=false"; fi',
        // 5) script step lists the checked-out files from /workspace
        "echo \"STEP_LIST=$(ls -1 /workspace | tr '\\n' ',')\"",
        "rm -rf /workspace/.git /workspace/file.txt",
        'export RUNVO_GIT_PULL_REF="refs/pull/1/head"',
        // The expected commit is still available on main, but the pull ref points elsewhere.
        'if /bin/sh -e /tmp/checkout.sh >/dev/null 2>&1; then echo "MOVED_HEAD_ALLOWED=true"; else echo "MOVED_HEAD_ALLOWED=false"; fi',
        "rm -rf /workspace/.git",
        'export RUNVO_GIT_COMMIT="$FORK_SHA"',
        "/bin/sh -e /tmp/checkout.sh",
        'test "$(git -C /workspace rev-parse HEAD)" = "$FORK_SHA"',
        'echo "FORK_CHECKED_OUT=true"',
      ].join("\n");

      const res = await runInDocker([
        "run",
        "--rm",
        "--label",
        "runvo-test=P3",
        "--user",
        "0:0",
        "--network",
        "none",
        ...Object.entries(SAFE_GIT_ENV).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        TEST_IMAGE,
        "/bin/sh",
        "-c",
        script,
      ]);
      if (res.code !== 0) {
        throw new Error(
          `Docker integration failed (${res.code}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
        );
      }
      const mainLine =
        res.stdout
          .split("\n")
          .find((l) => l.startsWith("MAIN_JSON="))
          ?.slice("MAIN_JSON=".length) ?? "";
      const forkLine =
        res.stdout
          .split("\n")
          .find((l) => l.startsWith("FORK_JSON="))
          ?.slice("FORK_JSON=".length) ?? "";
      expect(parseSourceCheckResult([mainLine])?.onBranch).toBe(true);
      expect(parseSourceCheckResult([forkLine])?.onBranch).toBe(false);
      expect(res.stdout).toContain("HEAD_FALLTHROUGH=false");
      expect(res.stdout).toContain("REDIRECT_ALLOWED=false");
      expect(res.stdout).toContain("CHECKED_OUT=hello");
      expect(res.stdout).toContain("HOOKS_LEFT=false");
      expect(res.stdout).toContain("STEP_LIST=file.txt,");
      expect(res.stdout).toContain("MOVED_HEAD_ALLOWED=false");
      expect(res.stdout).toContain("FORK_CHECKED_OUT=true");
      const head = res.stdout
        .split("\n")
        .find((l) => l.startsWith("HEAD="))
        ?.slice("HEAD=".length);
      const mainSha = res.stdout
        .split("\n")
        .find((l) => l.startsWith("MAIN_SHA="))
        ?.slice("MAIN_SHA=".length);
      expect(head).toBe(mainSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe.skipIf(process.env.RUNVO_ONLINE !== "1")("online public repository checkout", () => {
  test("checks out a small public HTTPS repo at an exact commit", async () => {
    const res = await runInDocker([
      "run",
      "--rm",
      "--label",
      "runvo-test=P3",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "-e",
      "RUNVO_GIT_URL=https://github.com/octocat/Hello-World.git",
      "-e",
      "RUNVO_GIT_REF=master",
      ...Object.entries(SAFE_GIT_ENV).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      TEST_IMAGE,
      "/bin/sh",
      "-e",
      "-c",
      sourceCheckScript(),
    ]);
    expect(res.code).toBe(0);
    expect(parseSourceCheckResult(res.stdout.split("\n"))?.onBranch).toBe(true);
  }, 60_000);
});
