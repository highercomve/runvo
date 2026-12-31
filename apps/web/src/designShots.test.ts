import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("shots captures the same built app and fixture twice", async () => {
  const folder = await mkdtemp(join(tmpdir(), "runvo-design-shots-"));
  const cwd = resolve(import.meta.dir, "../../..");
  try {
    const capture = async (name: string) => {
      const out = join(folder, name);
      const proc = Bun.spawn([process.execPath, "run", "shots", out], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if (code) throw new Error(stdout + stderr);
      return out;
    };
    const [a, b] = await Promise.all([capture("a"), capture("b")]);
    const first = await Bun.file(join(a, "shots.json")).json();
    const second = await Bun.file(join(b, "shots.json")).json();
    expect(first.missing).toEqual([]);
    expect(first).toEqual(second);
    for (const name of [
      "01-first-use",
      "04-settings-menu",
      "06-project-empty",
      "09-run-activity",
      "10-run-failed",
      "12-inbox-question",
      "15-stop-dialog",
    ]) {
      expect(first.pictures).toContainEqual(
        expect.objectContaining({ file: `${name}-390-dark.webp` }),
      );
    }
    expect(first.pictures).not.toContainEqual(
      expect.objectContaining({ file: "04-settings-menu-1440-light.webp" }),
    );
    for (const width of [1440, 390]) {
      for (const theme of ["light", "dark"]) {
        expect(first.pictures).toContainEqual(
          expect.objectContaining({ file: `42-inbox-empty-${width}-${theme}.webp`, width, theme }),
        );
      }
    }
    for (const file of [
      "10-run-failed-390-light.webp",
      "10-run-failed-390-dark.webp",
      "11-run-waiting-390-light.webp",
      "11-run-waiting-390-dark.webp",
      "12-inbox-question-390-dark.webp",
    ]) {
      const matches = Buffer.from(await Bun.file(join(a, file)).arrayBuffer()).equals(
        Buffer.from(await Bun.file(join(b, file)).arrayBuffer()),
      );
      expect(matches, file).toBe(true);
    }
    const total = first.pictures.reduce(
      (size: number, { file }: { file: string }) => size + Bun.file(join(a, file)).size,
      0,
    );
    expect(total).toBeLessThanOrEqual(12_900_000);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 240_000);
