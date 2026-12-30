import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_FILE, MARKER_FILE, openInstallation } from "./index";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "runvo-inst-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("openInstallation", () => {
  test("marks an empty volume and checks it successfully", async () => {
    const dir = tempDir();
    const inst = openInstallation("inst-one");
    expect((await inst.mark("app", dir)).ok).toBe(true);
    expect((await inst.check("app", dir)).ok).toBe(true);
    // Re-marking the same installation and volume is safe (crash retry during setup).
    expect((await inst.mark("app", dir)).ok).toBe(true);
  });

  test("ignores and removes leftover temp marker files when marking an empty volume", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, `${MARKER_FILE}.tmp.99999`), "partial");
    const inst = openInstallation("inst-one");
    expect((await inst.mark("app", dir)).ok).toBe(true);
    expect(readdirSync(dir)).toEqual([MARKER_FILE]);
    expect((await inst.check("app", dir)).ok).toBe(true);
  });

  test("refuses to mark a non-empty volume without writing a marker", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "existing.txt"), "data");
    const inst = openInstallation("inst-one");
    const res = await inst.mark("app", dir);
    expect(res.ok).toBe(false);
    expect(readdirSync(dir)).toEqual(["existing.txt"]);
  });

  test("refuses to check or hold a volume from another installation and writes nothing", async () => {
    const dir = tempDir();
    const other = openInstallation("inst-other");
    expect((await other.mark("app", dir)).ok).toBe(true);
    const before = readdirSync(dir);

    const mine = openInstallation("inst-mine");
    const checked = await mine.check("app", dir);
    expect(checked.ok).toBe(false);
    const held = await mine.hold("app", dir);
    expect(held.ok).toBe(false);
    expect(await mine.mark("app", dir)).toMatchObject({ ok: false });

    // No lock file or extra file was written.
    expect(readdirSync(dir)).toEqual(before);
    expect(readdirSync(dir)).not.toContain(LOCK_FILE);
  });

  test("refuses when volume name does not match marker", async () => {
    const dir = tempDir();
    const inst = openInstallation("inst-one");
    expect((await inst.mark("runner", dir)).ok).toBe(true);
    expect((await inst.check("app", dir)).ok).toBe(false);
    expect((await inst.hold("app", dir)).ok).toBe(false);
  });

  test("refuses when marker is missing or corrupted", async () => {
    const dir = tempDir();
    const inst = openInstallation("inst-one");
    expect((await inst.check("app", dir)).ok).toBe(false);
    writeFileSync(join(dir, MARKER_FILE), "not json");
    expect((await inst.check("app", dir)).ok).toBe(false);
  });

  test("hold acquires an exclusive lock that blocks a second holder and releases on process exit", async () => {
    const dir = tempDir();
    const inst = openInstallation("inst-one");
    expect((await inst.mark("app", dir)).ok).toBe(true);
    expect((await inst.hold("app", dir)).ok).toBe(true);

    // Second holder in the same process is rejected.
    const second = openInstallation("inst-one");
    expect((await second.hold("app", dir)).ok).toBe(false);

    // Child process holding a different volume releases lock when killed.
    const otherDir = tempDir();
    expect((await inst.mark("runner", otherDir)).ok).toBe(true);
    const holderScript = `
      import { openInstallation } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
      const res = await openInstallation("inst-one").hold("runner", ${JSON.stringify(otherDir)});
      if (!res.ok) process.exit(2);
      console.log("held");
      await new Promise(() => {});
    `;
    const proc = Bun.spawn(["bun", "-e", holderScript], { stdout: "pipe", stderr: "pipe" });
    const reader = proc.stdout.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value).trim()).toBe("held");

    expect((await openInstallation("inst-one").hold("runner", otherDir)).ok).toBe(false);
    proc.kill("SIGKILL");
    await proc.exited;
    expect((await openInstallation("inst-one").hold("runner", otherDir)).ok).toBe(true);
  });
});
