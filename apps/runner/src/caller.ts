import { dlopen, ptr } from "bun:ffi";

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;

function openLibc() {
  const wanted = {
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
  } as const;
  try {
    return dlopen("libc.so.6", wanted);
  } catch {
    // Alpine
    return dlopen(`libc.musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`, wanted);
  }
}

const libc = openLibc();

/** Who is at the other end of a unix socket, as the kernel says. */
export function callerOf(fd: number): number | undefined {
  const pidUserGroup = new Uint32Array(3);
  const size = new Uint32Array([pidUserGroup.byteLength]);
  return libc.symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(pidUserGroup), ptr(size)) === 0
    ? pidUserGroup[1]
    : undefined;
}
