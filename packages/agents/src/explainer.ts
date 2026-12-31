import {
  closeSync,
  constants,
  fstatSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export function checkoutPath(
  workspace: string | undefined,
  requested: unknown,
): string | undefined {
  if (!workspace || typeof requested !== "string") return undefined;
  try {
    const root = realpathSync(workspace);
    const path = realpathSync(resolve(root, requested));
    const local = relative(root, path);
    if (
      local === ".." ||
      local.startsWith("../") ||
      isAbsolute(local) ||
      local.split("/").includes(".git")
    )
      return undefined;
    return path;
  } catch {
    return undefined;
  }
}

const input = (properties: Record<string, object>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const path = { type: "string", description: "A path in the read-only checkout" };

export const checkoutTools = [
  {
    name: "list_checkout",
    description: "List files in one checkout directory. Use . for the root.",
    inputSchema: input({ path }),
  },
  {
    name: "read_checkout",
    description: "Read the first 64 KiB of a checkout file.",
    inputSchema: input({ path }),
  },
  {
    name: "search_checkout_file",
    description: "Find literal text in the first 64 KiB of one checkout file.",
    inputSchema: input({ path, query: { type: "string" } }),
  },
];

export function readCheckout(
  workspace: string | undefined,
  tool: unknown,
  args: Record<string, unknown>,
): string | undefined {
  const path = checkoutPath(workspace, args.path);
  if (!path) return undefined;
  try {
    if (tool === "list_checkout") {
      const dir = opendirSync(path);
      try {
        const names: string[] = [];
        for (let entry = dir.readSync(); entry && names.length < 200; entry = dir.readSync()) {
          if (entry.name !== ".git" && (entry.isFile() || entry.isDirectory()))
            names.push(entry.name);
        }
        return JSON.stringify(names);
      } finally {
        dir.closeSync();
      }
    }
    const query = args.query;
    if (
      tool !== "read_checkout" &&
      !(tool === "search_checkout_file" && typeof query === "string" && query.length)
    )
      return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      const buffer = Buffer.alloc(65_536);
      const value = buffer.toString("utf8", 0, readSync(fd, buffer));
      if (value.includes("\0")) return undefined;
      return tool === "search_checkout_file" && typeof query === "string"
        ? value
            .split("\n")
            .filter((line) => line.includes(query))
            .join("\n")
        : value;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
