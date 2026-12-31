import { chmodSync, lstatSync, mkdirSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { CHAT_SECRET_FOLDER, compileSecretMask, reached, secretForms } from "@runvo/core";
import { AGENT_USER, type TurnSecret } from "@runvo/protocol";
import { asUser } from "./spawn";

const writeSecret = `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[1], await Bun.stdin.bytes(), { flag: "wx", mode: 0o400 });`;

export function turnSecrets(folder = CHAT_SECRET_FOLDER, uid = AGENT_USER) {
  const files = new Map<string, Timer>();
  const known = new Set<string>();
  const sameUser = uid === process.getuid?.();
  const writer = [...(sameUser ? [] : asUser(uid)), process.execPath, "-e", writeSecret, "--"];
  let mask: ReturnType<typeof compileSecretMask> | undefined;

  function drop(path: string) {
    clearTimeout(files.get(path));
    files.delete(path);
    rmSync(path, { recursive: true, force: true });
  }
  return {
    get mask() {
      return mask;
    },
    put(secrets: TurnSecret[]) {
      if (!secrets.length) return true;
      const made: string[] = [];
      try {
        const root = lstatSync(folder);
        if (
          !root.isDirectory() ||
          root.uid !== process.getuid?.() ||
          root.mode & 0o022 ||
          statfsSync(folder).type !== 0x01021994
        )
          return false;
        if (!sameUser && (root.gid !== uid || (root.mode & 0o2010) !== 0o2010)) return false;
        for (const secret of secrets)
          for (const { value } of secret.files) {
            known.add(value);
          }
        mask = compileSecretMask(secretForms([...known]));
        for (const { id, files: values, ms } of secrets) {
          const path = join(folder, id);
          mkdirSync(path, { mode: 0o710 });
          made.push(path);
          // The root-owned parent is searchable but writable only by the shim.
          if (!sameUser) chmodSync(path, 0o730);
          for (const { name, value } of values) {
            const file = join(path, name);
            const written = Bun.spawnSync([...writer, file], {
              cwd: "/",
              stdin: Buffer.from(value),
              stdout: "ignore",
              stderr: "ignore",
              timeout: 2000,
            });
            if (!written.success) throw new Error("The temporary file could not be written.");
          }
          if (!sameUser) chmodSync(path, 0o710);
          files.set(
            path,
            setTimeout(() => drop(path), ms),
          );
        }
        reached("shim.chat_secret_installed");
        return true;
      } catch {
        for (const path of made) drop(path);
        return false;
      }
    },
    clear() {
      for (const path of files.keys()) drop(path);
    },
  };
}
