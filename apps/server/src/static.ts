import { extname, resolve, sep } from "node:path";

/** A file of the built web pages. A path without an extension is a page of the app. */
export async function page(folder: string, pathname: string): Promise<Response> {
  const root = resolve(folder);
  let path: string;
  try {
    path = resolve(root, `.${decodeURIComponent(pathname)}`);
  } catch {
    return new Response("Not found", { status: 404 });
  }
  const inside = path === root || path.startsWith(root + sep);
  if (inside && (await Bun.file(path).exists())) return new Response(Bun.file(path));
  const index = Bun.file(resolve(root, "index.html"));
  return inside && !extname(path) && (await index.exists())
    ? new Response(index)
    : new Response("Not found", { status: 404 });
}
