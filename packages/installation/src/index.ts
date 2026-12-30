// Installation id and volume markers (CONTRACTS 1).
import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { ok, type Result, refuse } from "@runvo/core";
import type { Installation, OpenInstallation, VolumeName } from "@runvo/protocol";

export const MARKER_FILE = ".runvo-installation";
export const LOCK_FILE = ".runvo.lock";

const LOCK_EX = 2;
const LOCK_NB = 4;

type Marker = { id: string; volume: VolumeName };

let flockFn: ((fd: number, op: number) => number) | undefined;

function flock(fd: number, op: number): number {
  if (!flockFn) {
    const libc = dlopen("libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    flockFn = (descriptor, operation) => libc.symbols.flock(descriptor, operation);
  }
  return flockFn(fd, op);
}

function syncDir(folder: string): void {
  const dir = openSync(folder, "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

function readMarker(folder: string): Result<Marker> {
  const path = join(folder, MARKER_FILE);
  if (!existsSync(path)) return refuse("locked", "Installation marker is missing in this volume.");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return refuse("locked", "Could not read installation marker in this volume.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refuse("locked", "Installation marker is corrupted in this volume.");
  }
  if (typeof parsed !== "object" || parsed === null || !("id" in parsed) || !("volume" in parsed)) {
    return refuse("locked", "Installation marker is invalid in this volume.");
  }
  const { id, volume } = parsed as { id: unknown; volume: unknown };
  if (typeof id !== "string" || typeof volume !== "string") {
    return refuse("locked", "Installation marker is invalid in this volume.");
  }
  return ok({ id, volume: volume as VolumeName });
}

function matchesMarker(marker: Marker, id: string, volume: VolumeName): Result<null> {
  if (marker.id !== id) return refuse("locked", "This volume belongs to a different installation.");
  if (marker.volume !== volume)
    return refuse("locked", `This volume is marked as "${marker.volume}", not "${volume}".`);
  return ok(null);
}

function writeMarker(folder: string, id: string, volume: VolumeName): void {
  const target = join(folder, MARKER_FILE);
  const temp = join(folder, `${MARKER_FILE}.tmp.${process.pid}`);
  const data = `${JSON.stringify({ id, volume })}\n`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o644);
    writeSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
    syncDir(folder);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // ignore missing temp file
    }
    throw error;
  }
}

function isTempMarker(name: string): boolean {
  return name.startsWith(`${MARKER_FILE}.tmp.`);
}

function removeTempMarkers(folder: string): void {
  for (const name of readdirSync(folder)) {
    if (!isTempMarker(name)) continue;
    try {
      unlinkSync(join(folder, name));
    } catch {
      // ignore already removed temp file
    }
  }
}

function isVolumeEmpty(folder: string): boolean {
  const entries = readdirSync(folder).filter(
    (name) => name !== "lost+found" && !isTempMarker(name),
  );
  return entries.length === 0;
}

export const openInstallation: OpenInstallation = (id: string): Installation => {
  const held = new Map<string, number>();

  const check: Installation["check"] = async (volume, folder) => {
    if (!existsSync(folder))
      return refuse("locked", `Volume folder for "${volume}" does not exist.`);
    const marker = readMarker(folder);
    if (!marker.ok) return marker;
    return matchesMarker(marker.value, id, volume);
  };

  const hold: Installation["hold"] = async (volume, folder) => {
    // Never write anything (not even a lock file) into a volume whose marker doesn't fit.
    const checked = await check(volume, folder);
    if (!checked.ok) return checked;
    const lockPath = join(folder, LOCK_FILE);
    const fd = openSync(lockPath, "a+", 0o644);
    if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      closeSync(fd);
      return refuse("locked", `Volume "${volume}" is already held by another process.`);
    }
    held.set(lockPath, fd);
    return ok(null);
  };

  const mark: Installation["mark"] = async (volume, folder) => {
    if (!existsSync(folder))
      return refuse("locked", `Volume folder for "${volume}" does not exist.`);
    const markerPath = join(folder, MARKER_FILE);
    if (existsSync(markerPath)) {
      const existing = readMarker(folder);
      if (!existing.ok) return existing;
      return matchesMarker(existing.value, id, volume);
    }
    if (!isVolumeEmpty(folder)) {
      return refuse("locked", `Volume "${volume}" is not empty; refusing to write marker.`);
    }
    removeTempMarkers(folder);
    writeMarker(folder, id, volume);
    return ok(null);
  };

  return { id, check, hold, mark };
};
