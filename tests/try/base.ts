import { cp, mkdir, readdir, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

/** The app of another commit under this commit's tool and stand-in data, so that a fault can be repeated there. */
export async function baseCopy(commit: string, to: string) {
  await mkdir(to);
  const packed = Bun.spawnSync(["git", "archive", "--format=tar", "--end-of-options", commit], {
    cwd: root,
  });
  if (packed.exitCode) throw Error(`Could not read ${commit}. ${packed.stderr.toString().trim()}`);
  if (Bun.spawnSync(["tar", "-x", "-C", to], { stdin: packed.stdout }).exitCode)
    throw Error(`Could not unpack ${commit}.`);
  await rm(join(to, "tests"), { recursive: true, force: true });
  await cp(join(root, "tests"), join(to, "tests"), { recursive: true, verbatimSymlinks: true });
  // Links between our packages are relative, so copied ones lead to the other commit. Only what was downloaded is shared.
  for await (const modules of new Bun.Glob("{apps,packages}/*/node_modules").scan({
    cwd: root,
    onlyFiles: false,
  })) {
    await cp(join(root, modules), join(to, modules), { recursive: true, verbatimSymlinks: true });
  }
  await mkdir(join(to, "node_modules"));
  for (const name of await readdir(join(root, "node_modules"))) {
    if (name === ".bun")
      await symlink(join(root, "node_modules/.bun"), join(to, "node_modules/.bun"));
    else
      await cp(join(root, "node_modules", name), join(to, "node_modules", name), {
        recursive: true,
        verbatimSymlinks: true,
      });
  }
}
