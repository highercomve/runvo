import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { ok, type Result, refuse } from "@runvo/core";

/** The master key, readable only with the recovery key. All parts are base64url. */
export type SealedMaster = { from: string; nonce: string; box: string };

/** What the private half opens. `seal` signs backups (HMAC-SHA256). */
export type Recovery = {
  publicKey: string;
  seal: Buffer;
  open(sealed: SealedMaster): Result<Buffer>;
};

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 letters, without I, O, 0 and 1
const PREFIX = "RUNVO";
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const text = (data: Uint8Array) => Buffer.from(data).toString("base64url");
const bytes = (data: string) => Buffer.from(data, "base64url");

const derive = (secret: Uint8Array, salt: Uint8Array, use: string) =>
  Buffer.from(hkdfSync("sha256", secret, salt, use, 32));

const checksum = (seed: Uint8Array) =>
  createHash("sha256").update("runvo recovery check").update(seed).digest().subarray(0, 3);

const rawPublic = (key: KeyObject) => bytes(key.export({ format: "jwk" }).x ?? "");

const publicKeyOf = (raw: string) =>
  createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw }, format: "jwk" });

/**
 * The private half as words for paper: `RUNVO-XXXXX-…`. 32 random bytes and 3 to notice a typing
 * mistake.
 */
export function newRecoveryKey(): string {
  const seed = randomBytes(32);
  let bits = "";
  for (const byte of Buffer.concat([seed, checksum(seed)]))
    bits += byte.toString(2).padStart(8, "0");
  const letters = (bits.match(/.{5}/g) ?? [])
    .map((five) => LETTERS[Number.parseInt(five, 2)])
    .join("");
  return [PREFIX, ...(letters.match(/.{1,7}/g) ?? [])].join("-");
}

/** Small letters, spaces and missing dashes don't matter. */
export function readRecoveryKey(typed: string): Result<Recovery> {
  const wrong = refuse(
    "invalid",
    "This isn't a complete recovery key. Check it for typing mistakes.",
  );
  const letters = typed
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(new RegExp(`^${PREFIX}`), "");
  if (letters.length !== 56 || [...letters].some((letter) => !LETTERS.includes(letter)))
    return wrong;
  const bits = [...letters]
    .map((letter) => LETTERS.indexOf(letter).toString(2).padStart(5, "0"))
    .join("");
  const all = Buffer.from((bits.match(/.{8}/g) ?? []).map((eight) => Number.parseInt(eight, 2)));
  const seed = all.subarray(0, 32);
  if (!checksum(seed).equals(all.subarray(32))) return wrong;
  const none = Buffer.alloc(0);
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_X25519, derive(seed, none, "runvo recovery box")]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = text(rawPublic(createPublicKey(privateKey)));
  return ok({
    publicKey,
    seal: derive(seed, none, "runvo backup seal"),
    open(sealed) {
      try {
        const box = bytes(sealed.box);
        const key = derive(
          diffieHellman({ privateKey, publicKey: publicKeyOf(sealed.from) }),
          Buffer.concat([bytes(sealed.from), bytes(publicKey)]),
          "runvo master key",
        );
        const cipher = createDecipheriv("aes-256-gcm", key, bytes(sealed.nonce), {
          authTagLength: 16,
        }).setAuthTag(box.subarray(-16));
        return ok(Buffer.concat([cipher.update(box.subarray(0, -16)), cipher.final()]));
      } catch {
        return refuse("invalid", "This recovery key belongs to another installation.");
      }
    },
  });
}

/** Needs only the public half, so a new master key can be sealed without asking the owner. */
export function sealMaster(master: Uint8Array, publicKey: string): SealedMaster {
  const once = generateKeyPairSync("x25519");
  const from = rawPublic(once.publicKey);
  const key = derive(
    diffieHellman({ privateKey: once.privateKey, publicKey: publicKeyOf(publicKey) }),
    Buffer.concat([from, bytes(publicKey)]),
    "runvo master key",
  );
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  return {
    from: text(from),
    nonce: text(nonce),
    box: text(Buffer.concat([cipher.update(master), cipher.final(), cipher.getAuthTag()])),
  };
}
