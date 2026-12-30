import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { ok, type Result, refuse } from "@runvo/core";
import type { Mask, Store, Vault } from "@runvo/ports";
import { makeMask } from "./mask";
import { newRecoveryKey, readRecoveryKey, type SealedMaster, sealMaster } from "./recovery";

type Box = { nonce: string; box: string };
type SecretBox = { key: Box; value: Box };
const data = (text: string) => Buffer.from(text, "base64url");
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const check = "Runvo master key check";
const KEPT_MASKS = 8;

function encrypt(key: Buffer, plain: Uint8Array, aad: string): Box {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  return {
    nonce: text(nonce),
    box: text(Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])),
  };
}

function decrypt(key: Buffer, saved: Box, aad: string): Buffer {
  const box = data(saved.box);
  const decipher = createDecipheriv("aes-256-gcm", key, data(saved.nonce));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(box.subarray(-16));
  return Buffer.concat([decipher.update(box.subarray(0, -16)), decipher.final()]);
}

function writeKey(folder: string, name: string, value: Buffer): void {
  const file = join(folder, name);
  const temporary = join(folder, `.${name}.${crypto.randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeSync(fd, value);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, file);
    const directory = openSync(folder, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch {
      /* no temporary file */
    }
    throw error;
  }
}

/**
 * A file may be ahead of the database after a crash; the database may never be ahead of the file.
 */
export function openVault(store: Store, folder: string): Result<Vault> {
  const current = store.read((tx) => tx.table("settings").get("keys")?.value);
  const version =
    typeof current === "object" && current !== null && "current" in current && current.current === 1
      ? 1
      : undefined;
  if (current !== undefined && version === undefined)
    return refuse("unavailable", "The keys cannot be read.");
  const file = join(folder, "master.1");
  if (version && !existsSync(file))
    return refuse("unavailable", "The master key is missing. Secrets are unavailable.");
  let master: Buffer;
  try {
    if (!existsSync(file)) writeKey(folder, "master.1", randomBytes(32));
    master = readFileSync(file);
  } catch {
    return refuse("unavailable", "The master key cannot be read. Secrets are unavailable.");
  }
  if (master.length !== 32)
    return refuse("unavailable", "The master key cannot be read. Secrets are unavailable.");
  const saved = store.read((tx) => tx.table("settings").get("keys_check")?.value);
  if (saved !== undefined) {
    try {
      if (
        typeof saved !== "object" ||
        saved === null ||
        !("nonce" in saved) ||
        !("box" in saved) ||
        typeof saved.nonce !== "string" ||
        typeof saved.box !== "string"
      )
        throw new Error();
      if (decrypt(master, { nonce: saved.nonce, box: saved.box }, "check").toString() !== check)
        throw new Error();
    } catch {
      return refuse(
        "unavailable",
        "The master key does not match this database. Secrets are unavailable.",
      );
    }
  } else if (version)
    return refuse("unavailable", "The master key cannot be checked. Secrets are unavailable.");
  if (!version)
    store.change((tx) => {
      tx.table("settings").add({ id: "keys", value: { current: 1 } });
      tx.table("settings").add({
        id: "keys_check",
        value: encrypt(master, Buffer.from(check), "check"),
      });
    });
  const sealHash = store.read((tx) => tx.table("settings").get("seal_hash")?.value);
  if (typeof sealHash === "string") {
    const sealFile = join(folder, "seal");
    const currentSeal = existsSync(sealFile) ? readFileSync(sealFile) : undefined;
    if (!currentSeal || createHash("sha256").update(currentSeal).digest("hex") !== sealHash) {
      const staged = join(folder, `seal.${sealHash}`);
      if (
        existsSync(staged) &&
        createHash("sha256").update(readFileSync(staged)).digest("hex") === sealHash
      ) {
        renameSync(staged, sealFile);
        const directory = openSync(folder, "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      }
    }
  }
  // Making one takes a moment for a long key, and a step asks for the same one again and again.
  const masks = new Map<string, Mask>();
  return ok({
    seal(value, id, secretVersion) {
      const key = randomBytes(32);
      const aad = `${id}/${secretVersion}`;
      const box: SecretBox = {
        key: encrypt(master, key, aad),
        value: encrypt(key, Buffer.from(value), aad),
      };
      return text(Buffer.from(JSON.stringify(box)));
    },
    open(sealed, id, secretVersion) {
      const box: SecretBox = JSON.parse(data(sealed).toString());
      const aad = `${id}/${secretVersion}`;
      return decrypt(decrypt(master, box.key, aad), box.value, aad).toString();
    },
    mask(values) {
      const key = createHash("sha256").update(JSON.stringify(values)).digest("hex");
      const mask = masks.get(key) ?? makeMask(values);
      masks.delete(key);
      masks.set(key, mask);
      for (const oldest of masks.keys()) if (masks.size > KEPT_MASKS) masks.delete(oldest);
      return mask;
    },
    makeRecovery() {
      const key = newRecoveryKey();
      const parsed = readRecoveryKey(key);
      if (!parsed.ok) throw new Error("Could not make a recovery key.");
      return {
        key,
        publicKey: parsed.value.publicKey,
        sealed: sealMaster(master, parsed.value.publicKey),
      };
    },
    stageRecovery(sealed: SealedMaster, typed) {
      const key = readRecoveryKey(typed);
      if (!key.ok) return key;
      const opened = key.value.open(sealed);
      if (
        !opened.ok ||
        opened.value.length !== master.length ||
        !timingSafeEqual(opened.value, master)
      )
        return refuse("invalid", "This recovery key does not open this installation.");
      const hash = createHash("sha256").update(key.value.seal).digest("hex");
      writeKey(folder, `seal.${hash}`, key.value.seal);
      return ok(hash);
    },
    activateRecovery(hash) {
      renameSync(join(folder, `seal.${hash}`), join(folder, "seal"));
      const directory = openSync(folder, "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    },
  });
}
