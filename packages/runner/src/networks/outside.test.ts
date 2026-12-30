import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPublicIPv4, readOutsideFile } from "./addresses";

const dirs: string[] = [];

function tempFile(content?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "runvo-outside-test-"));
  dirs.push(dir);
  const file = join(dir, "outside.json");
  if (content !== undefined) writeFileSync(file, content);
  return file;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("isPublicIPv4 accepts public IPv4 and rejects private, reserved and non-IPv4 values", () => {
  expect(isPublicIPv4("1.2.3.4")).toBe(true);
  expect(isPublicIPv4("9.9.9.9")).toBe(true);
  for (const bad of [
    "127.0.0.1",
    "10.0.0.1",
    "192.168.1.1",
    "172.16.0.1",
    "100.64.0.1",
    "169.254.0.1",
    "0.0.0.0",
    "::1",
    "not-an-ip",
    "203.0.113.1",
  ]) {
    expect(isPublicIPv4(bad)).toBe(false);
  }
});

test("readOutsideFile validates freshness, shape and public IPv4 addresses with an injected clock", () => {
  const t0 = 1_700_000_000_000;
  const now = () => t0;
  const oneDay = 24 * 60 * 60 * 1000;

  expect(readOutsideFile(tempFile(), now)).toBeUndefined();
  expect(readOutsideFile(tempFile("not json"), now)).toBeUndefined();
  expect(
    readOutsideFile(tempFile(JSON.stringify({ addresses: ["1.2.3.4"] })), now),
  ).toBeUndefined();
  expect(
    readOutsideFile(
      tempFile(JSON.stringify({ addresses: ["1.2.3.4", "127.0.0.1"], readAt: t0 })),
      now,
    ),
  ).toBeUndefined();
  expect(
    readOutsideFile(tempFile(JSON.stringify({ addresses: ["192.168.0.1"], readAt: t0 })), now),
  ).toBeUndefined();
  expect(
    readOutsideFile(tempFile(JSON.stringify({ addresses: ["not-an-ip"], readAt: t0 })), now),
  ).toBeUndefined();
  expect(
    readOutsideFile(
      tempFile(JSON.stringify({ addresses: ["1.2.3.4"], readAt: t0 - oneDay - 1 })),
      now,
    ),
  ).toBeUndefined();
  expect(
    readOutsideFile(
      tempFile(JSON.stringify({ addresses: ["5.6.7.8", "1.2.3.4", "1.2.3.4"], readAt: t0 - 1000 })),
      now,
    ),
  ).toEqual(["1.2.3.4", "5.6.7.8"]);
});

test("a link, a pipe or a big file is never read as the outside address", () => {
  const t0 = 1_700_000_000_000;
  const now = () => t0;
  const dir = mkdtempSync(join(tmpdir(), "runvo-outside-untrusted-"));
  dirs.push(dir);

  const real = join(dir, "real.json");
  writeFileSync(real, JSON.stringify({ addresses: ["1.2.3.4"], readAt: t0 }));
  expect(readOutsideFile(real, now)).toEqual(["1.2.3.4"]);

  const link = join(dir, "link.json");
  symlinkSync(real, link);
  expect(readOutsideFile(link, now)).toBeUndefined();

  const pipe = join(dir, "pipe.json");
  expect(Bun.spawnSync(["mkfifo", pipe]).success).toBe(true);
  expect(readOutsideFile(pipe, now)).toBeUndefined();

  const huge = join(dir, "huge.json");
  writeFileSync(
    huge,
    `${JSON.stringify({ addresses: ["1.2.3.4"], readAt: t0 })}${" ".repeat(5000)}`,
  );
  expect(readOutsideFile(huge, now)).toBeUndefined();
});
