import { dlopen, ptr } from "bun:ffi";
import type { Socket } from "node:net";

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;

/** Which user is at the other end of a unix socket, as the kernel says. */
export function callerOf(socket: Socket): number | undefined {
  const handle: unknown = Reflect.get(socket, "_handle");
  const fd: unknown =
    typeof handle === "object" && handle !== null ? Reflect.get(handle, "fd") : undefined;
  if (typeof fd !== "number") return undefined;
  const libc = dlopen("libc.so.6", {
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
  });
  const pidUserGroup = new Uint32Array(3);
  const size = new Uint32Array([pidUserGroup.byteLength]);
  return libc.symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(pidUserGroup), ptr(size)) === 0
    ? pidUserGroup[1]
    : undefined;
}
