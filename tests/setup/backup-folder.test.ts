import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

test("choosing a host backup folder records that exact folder and gives a command when it is missing or unwritable", () => {
  const base = mkdtempSync(join(tmpdir(), "runvo backup folder "));
  try {
    const folder = join(base, "other disk");
    const absent = join(base, "missing");
    const envFile = join(base, "env");
    const state = join(base, "state");
    const docker = join(base, "docker");
    mkdirSync(folder);
    mkdirSync(state);
    writeFileSync(envFile, `RUNVO_HOME=${root}\nRUNVO_SERVER_IMAGE=server-test\n`);
    writeFileSync(join(state, "installation.json"), '{"ready":true}');
    writeFileSync(
      docker,
      '#!/bin/sh\n[ "${FAIL_WRITE:-0}" = 0 ] && printf "%s\\n" "$*" >> "$MOUNT_CALLS"\n',
    );
    chmodSync(docker, 0o755);
    const calls = join(base, "mounts");
    const env = {
      ...process.env,
      PATH: `${base}:${process.env.PATH}`,
      RUNVO_ENV_FILE: envFile,
      RUNVO_STATE_DIR: state,
      MOUNT_CALLS: calls,
    };
    const missing = Bun.spawnSync([join(root, "setup"), "backup-folder", absent], { env });
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain("mkdir -p --");
    const denied = Bun.spawnSync([join(root, "setup"), "backup-folder", folder], {
      env: { ...env, FAIL_WRITE: "1" },
    });
    expect(denied.exitCode).toBe(1);
    expect(denied.stderr.toString()).toContain("mount it read-write");
    const selected = Bun.spawnSync([join(root, "setup"), "backup-folder", folder], { env });
    expect(selected.exitCode).toBe(0);
    expect(readFileSync(envFile, "utf8")).toContain(`RUNVO_BACKUP_FOLDER='${folder}'`);
    const check = Bun.spawnSync(
      [
        "bash",
        "-c",
        'source "$1"; ensure_backup_folder server-test',
        "test",
        join(root, "docker/backup-folder.sh"),
      ],
      {
        env: { ...env, ROOT: root, ENV_FILE: envFile, FAIL_WRITE: "1" },
      },
    );
    expect(check.exitCode).toBe(1);
    expect(check.stderr.toString()).toContain("./setup backup-folder");
    const invocations = readFileSync(calls, "utf8");
    expect(invocations).toContain("--user 2000:2000");
    for (const call of invocations.split(/\n(?=run --rm)/)) {
      expect(call).toContain(`--mount type=bind,source=${folder},target=/backups`);
      expect(call.match(/--mount/g)).toHaveLength(1);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("update retention recognizes both update filenames and keeps the three newest", () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo update retention "));
  try {
    const files = [
      "runvo-backup-20261201T040000-1.rvb",
      "runvo-backup-update-20261203T040000-2.rvb",
      "runvo-backup-20261203T040000-10.rvb",
      "runvo-backup-update-20261204T040000-11.rvb",
      "runvo-backup-20261201T010000Z.rvb",
      "runvo-backup-auto-20261201T040000Z-ff001122.rvb",
      "my file.rvb",
    ];
    for (const name of files) writeFileSync(join(folder, name), name);
    const result = Bun.spawnSync([
      "bash",
      "-c",
      'source "$1"; prune_update_backups "$2"',
      "test",
      join(root, "docker/backup-folder.sh"),
      folder,
    ]);
    expect(result.exitCode).toBe(0);
    expect(readdirSync(folder).sort()).toEqual(files.filter((_, index) => index !== 0).sort());
    writeFileSync(join(folder, "runvo-backup-update-20261205T040000-1.rvb"), "newer update");
    expect(
      Bun.spawnSync([
        "bash",
        "-c",
        'source "$1"; prune_update_backups "$2"',
        "test",
        join(root, "docker/backup-folder.sh"),
        folder,
      ]).exitCode,
    ).toBe(0);
    expect(readdirSync(folder)).not.toContain("runvo-backup-update-20261203T040000-2.rvb");
    expect(readFileSync(join(folder, "runvo-backup-20261201T010000Z.rvb"), "utf8")).toBe(
      "runvo-backup-20261201T010000Z.rvb",
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
