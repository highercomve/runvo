import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  ECDH,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import type { PushSubscription } from "@runvo/core";
import type { Push } from "@runvo/ports";

const HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "push.apple.com",
  "notify.windows.com",
];

const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]+$/;
const CURVE = "prime256v1";
/**
 * Apple refuses messages without a contact. This one names nobody, so that a push service learns
 * nothing about the owner.
 */
const CONTACT = "mailto:push@example.com";
const from64 = (value: string) => Buffer.from(value, "base64url");

function endpoint(value: string) {
  if (value.length > 2048 || !/^https:\/\/[^\s\\#]+$/i.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    !url ||
    url.username ||
    url.password ||
    url.port ||
    !DNS_NAME.test(url.hostname) ||
    value.split("/")[2]?.includes("@")
  )
    return undefined;
  return HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
    ? url
    : undefined;
}

function valid(subscription: PushSubscription) {
  if (!endpoint(subscription.endpoint)) return false;
  const publicKey = from64(subscription.p256dh);
  const auth = from64(subscription.auth);
  if (
    publicKey.length !== 65 ||
    publicKey[0] !== 4 ||
    auth.length !== 16 ||
    publicKey.toString("base64url") !== subscription.p256dh ||
    auth.toString("base64url") !== subscription.auth
  )
    return false;
  try {
    ECDH.convertKey(publicKey, CURVE);
    return true;
  } catch {
    return false;
  }
}

/** RFC 8291 uses one final RFC 8188 record, with a fresh salt and key for each delivery. */
export function encryptPush(
  subscription: Pick<PushSubscription, "auth" | "p256dh">,
  text: Uint8Array,
  salt: Uint8Array,
  sender: ECDH,
) {
  const publicKey = sender.getPublicKey();
  const receiver = from64(subscription.p256dh);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), receiver, publicKey]);
  const shared = sender.computeSecret(receiver);
  const ikm = hkdfSync("sha256", shared, from64(subscription.auth), info, 32);
  const key = new Uint8Array(hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16));
  const nonce = new Uint8Array(hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12));
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const header = Buffer.alloc(21);
  header.set(salt);
  header.writeUInt32BE(4096, 16);
  header[20] = publicKey.length;
  return Buffer.concat([
    header,
    publicKey,
    cipher.update(text),
    cipher.update(Uint8Array.of(2)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function authorization(
  origin: string,
  { publicKey, privateKey }: ReturnType<Push["makeKey"]>,
  now: number,
) {
  const coordinates = from64(publicKey);
  const key = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: coordinates.subarray(1, 33).toString("base64url"),
      y: coordinates.subarray(33).toString("base64url"),
      d: privateKey,
    },
  });
  const jwt = `${encoded({ typ: "JWT", alg: "ES256" })}.${encoded({ aud: origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: CONTACT })}`;
  const signature = sign("sha256", Buffer.from(jwt), { key, dsaEncoding: "ieee-p1363" }).toString(
    "base64url",
  );
  return `vapid t=${jwt}.${signature}, k=${publicKey}`;
}

export function browserPush(
  request: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Push {
  return {
    makeKey() {
      const key = createECDH(CURVE);
      const publicKey = key.generateKeys().toString("base64url");
      const scalar = key.getPrivateKey();
      const privateKey = Buffer.alloc(32);
      privateKey.set(scalar, privateKey.length - scalar.length);
      return { publicKey, privateKey: privateKey.toString("base64url") };
    },
    valid,
    async send(subscription, message, key, now) {
      const url = endpoint(subscription.endpoint);
      if (!url) return "gone";
      try {
        const sender = createECDH(CURVE);
        sender.generateKeys();
        const encrypted = encryptPush(
          subscription,
          Buffer.from(JSON.stringify(message)),
          randomBytes(16),
          sender,
        );
        const response = await request(url, {
          method: "POST",
          headers: {
            authorization: authorization(url.origin, key, now),
            "content-encoding": "aes128gcm",
            "content-type": "application/octet-stream",
            ttl: "604800",
            urgency: "high",
          },
          body: new Uint8Array(encrypted),
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        void response.body?.cancel().catch(() => {});
        return response.status === 404 || response.status === 410
          ? "gone"
          : response.ok
            ? "sent"
            : "retry";
      } catch {
        return "retry";
      }
    },
  };
}
