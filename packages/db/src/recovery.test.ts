import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { newRecoveryKey, readRecoveryKey, sealMaster } from "./recovery";

const read = (key: string) => {
  const result = readRecoveryKey(key);
  if (!result.ok) throw new Error("not read");
  return result.value;
};

test("the recovery key opens the master key that was sealed with its public half, however it is typed", () => {
  const master = randomBytes(32);
  const key = newRecoveryKey();
  expect(key).toMatch(/^RUNVO(-[A-Z2-9]{7}){8}$/);
  const sealed = sealMaster(master, read(key).publicKey);
  for (const typed of [
    key,
    key.toLowerCase(),
    key.replaceAll("-", " "),
    ` ${key.slice(6).replaceAll("-", "")}\n`,
  ]) {
    expect(read(typed).open(sealed)).toEqual({ ok: true, value: master });
    expect(read(typed).seal).toEqual(read(key).seal);
  }
  expect(JSON.stringify(sealed)).not.toContain(master.toString("base64url"));
});

test("another key, a changed box and a typing mistake are refused with words", () => {
  const key = newRecoveryKey();
  const sealed = sealMaster(randomBytes(32), read(key).publicKey);
  expect(read(newRecoveryKey()).open(sealed)).toMatchObject({
    ok: false,
    problems: [{ text: "This recovery key belongs to another installation." }],
  });
  const box = Buffer.from(sealed.box, "base64url");
  box[0] = (box[0] ?? 0) ^ 1;
  expect(read(key).open({ ...sealed, box: box.toString("base64url") }).ok).toBe(false);
  for (let i = 6; i < key.length; i++) {
    if (key[i] === "-") continue;
    const wrong = `${key.slice(0, i)}${key[i] === "A" ? "B" : "A"}${key.slice(i + 1)}`;
    expect(readRecoveryKey(wrong).ok).toBe(false);
  }
  for (const wrong of ["", "RUNVO", key.slice(0, -1), `${key}A`])
    expect(readRecoveryKey(wrong).ok).toBe(false);
});

test("a master key sealed by an earlier version can still be opened", () => {
  // Made only for this test. If these lines stop working, no backup made before can be restored.
  const key = "RUNVO-CLGXH95-SYPA3K3-D2YEUZC-PFBFRD3-QHHWGMX-9KU2VED-X4F54G7-KX55J8Q";
  const sealed = {
    from: "jS-lsYyJ5XA92tuHRYRmDjONWNrVg4j5WCokSBo7yVM",
    nonce: "bbGEbDWtVLmtG7C9",
    box: "VWHRcm89zsRGSbr9tXwfTY80Re7e_vbM5fxsC5I5M1dscoUhZwW87z5S80aSlq9_",
  };
  expect(read(key).open(sealed)).toEqual({ ok: true, value: Buffer.alloc(32, 7) });
  expect(read(key).seal.toString("hex")).toBe(
    "5cf925836021ba05777f395393d3937c2a0414821fbfd365723f16e170716727",
  );
});
