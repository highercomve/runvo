import { expect, test } from "bun:test";
import { gitlabCodeHost } from ".";

test("GitLab requests stay on the connection host and preserve API failure status", async () => {
  let redirected = false;
  let unavailable = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      redirected = true;
      return Response.json({});
    },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/moved":
          return Response.redirect(other.url, 307);
        case "/busy":
          return new Response(null, { status: 429 });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const api = gitlabCodeHost.connect(server.url.origin, undefined, () => unavailable++);
    expect(await api.get("/missing")).toEqual({ status: 404, data: {} });
    expect(unavailable).toBe(0);
    expect(await api.get("/busy")).toEqual({ status: 429, data: {} });
    expect(unavailable).toBe(1);
    expect(await api.get("/moved")).toEqual({ status: 0, data: {} });
    expect(redirected).toBe(false);
  } finally {
    server.stop(true);
    other.stop(true);
  }
});
