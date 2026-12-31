import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("browser preparation presents a CA bundle to HTTPS apt in the slim image", () => {
  const folder = mkdtempSync(join(tmpdir(), "try-prepare-"));
  try {
    mkdirSync(join(folder, ".git"));
    writeFileSync(
      join(folder, "apt-get"),
      `#!/bin/sh
set -eu
case "$*" in
  update)
    bundle=$(sed -n 's/^Acquire::https::CAInfo "\\(.*\\)";$/\\1/p' "$APT_CONFIG")
    test -n "$bundle" && test -s "$bundle" && grep -q 'BEGIN CERTIFICATE' "$bundle" ;;
  "-s "*) echo "Inst browser-dep" ;;
  "download browser-dep") touch browser-dep.deb ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(folder, "node"),
      '#!/bin/sh\ncase "$*" in *playwright*|*chromium.launch*) exit 0 ;; esac\nexec "$TEST_NODE" "$@"\n',
      { mode: 0o700 },
    );
    writeFileSync(join(folder, "dpkg-deb"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const result = Bun.spawnSync(["sh", join(import.meta.dir, "prepare.sh")], {
      cwd: folder,
      env: {
        ...process.env,
        PATH: `${folder}:${process.env.PATH}`,
        TEST_NODE: Bun.which("node") ?? process.execPath,
      },
    });
    expect({ exit: result.exitCode, error: result.stderr.toString() }).toEqual({
      exit: 0,
      error: "",
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test.skipIf(process.env.RUNVO_DOCKER !== "1")(
  "browser preparation launches Chromium in node:24-trixie-slim",
  () => {
    const workspace = join(import.meta.dir, "../..");
    const result = Bun.spawnSync(
      [
        "docker",
        "run",
        "--rm",
        "--label",
        "runvo.test=try-prepare",
        "--memory",
        "2g",
        "--tmpfs",
        "/dev/shm:exec,size=1g",
        "--tmpfs",
        "/workspace/.git:exec,size=512m",
        "--volume",
        `${workspace}:/workspace:ro`,
        "--workdir",
        "/workspace",
        "node:24-trixie-slim",
        "timeout",
        "149",
        "sh",
        "tests/try/prepare.sh",
      ],
      { timeout: 180_000 },
    );
    expect({
      code: result.exitCode,
      log: result.exitCode ? result.stdout.toString() + result.stderr.toString() : "",
    }).toEqual({ code: 0, log: "" });
  },
  185_000,
);
