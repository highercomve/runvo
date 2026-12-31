import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "./host";
import { cleanLab, labRoot, rehearse } from "./rehearsal";

test.skipIf(process.env.RUNVO_DOCKER !== "1")(
  "real Docker: rehearsal updates a disposable installation to the next commit and removes it",
  async () => {
    const source = resolve(import.meta.dir, "..");
    const root = mkdtempSync(join(tmpdir(), "runvo-rehearsal-docker-"));
    const label = `rehearsal-${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const command = (...args: string[]) =>
      run(root, args, `Docker rehearsal fixture failed: ${args.join(" ")}`);
    try {
      await command("git", "clone", "--shared", "--", source, ".");
      mkdirSync(join(root, ".runvo"), { recursive: true });
      const from = await command("git", "rev-parse", "HEAD");
      await command(
        "git",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Rehearsal",
        "-c",
        "user.email=rehearsal@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Rehearsal target",
      );
      const commit = await command("git", "rev-parse", "HEAD");
      expect(commit).not.toBe(from);
      try {
        await rehearse(root, { run: "docker-rehearsal", label, from, commit });
        expect(existsSync(labRoot(root, label))).toBe(true);
      } finally {
        await cleanLab(root, label);
      }
      expect(existsSync(labRoot(root, label))).toBe(false);
      for (const list of [
        ["ps", "-aq"],
        ["volume", "ls", "-q"],
        ["network", "ls", "-q"],
        ["image", "ls", "-q"],
      ]) {
        expect(await command("docker", ...list, "--filter", `label=runvo.test=${label}`)).toBe("");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  1_800_000,
);
