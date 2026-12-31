// A small server that behaves as packages/api/src/web.ts says, for the tests of the client.
// `/test/*` steers it.
import { API, CSRF_HEADER, type ProjectView } from "@runvo/api";
import { ok, refuse } from "@runvo/core";
import { sampleId } from "@runvo/fakes";

export function testServer(pages: Record<string, Blob> = {}) {
  const fresh = () => ({
    api: API as number,
    signedIn: true,
    slow: false,
    down: false,
    slowStatus: false,
    csrf: "c1",
    projects: [] as ProjectView[],
    events: [] as string[],
    answers: new Map<string, unknown>(),
    seen: {
      writes: [] as object[],
      done: 0,
      reads: [] as string[],
      uploads: [] as string[],
      streams: [] as object[],
      keys: [] as [string, string | null][],
    },
    lines: new Set<ReadableStreamDefaultController<string>>(),
  });
  let now = fresh();
  const cut = () => {
    for (const line of now.lines) line.close();
    now.lines.clear();
  };
  const block = (data: string, n: number) => `id: ${n}\ndata: ${data}\n\n`;
  const add = () => {
    const project = {
      id: sampleId<"project">(now.projects.length),
      name: "Site",
      paused: false,
      running: 0,
      asks: 0,
    };
    now.projects.push(project);
    return project;
  };

  const steer = async (what: string, request: Request) => {
    const body = await request.json();
    if (what === "reset") {
      cut();
      now = fresh();
    }
    if (what === "cut") cut();
    if (what === "add") add();
    if (what === "slow") now.slow = true;
    if (what === "api") now.api = body.api;
    if (what === "slow_status") now.slowStatus = true;
    if (what === "sign_out") now.signedIn = false;
    if (what === "csrf") now.csrf = "c2";
    if (what === "junk") for (const line of now.lines) line.enqueue("data: {\n\n");
    if (what === "down") {
      now.down = body.down;
      cut();
    }
    if (what === "tell") {
      const data = JSON.stringify({ ...body, number: now.events.length + 1 });
      now.events.push(data);
      for (const line of now.lines) line.enqueue(block(data, now.events.length));
    }
    return Response.json(now.seen);
  };

  const live = (url: URL) => {
    if (now.down) return new Response("", { status: 502 });
    const after = url.searchParams.get("after");
    now.seen.streams.push({ after, topics: url.searchParams.get("topics") });
    let mine: ReadableStreamDefaultController<string>;
    const stream = new ReadableStream<string>({
      start(line) {
        mine = line;
        line.enqueue(": alive\n\n");
        now.events.forEach((data, i) => {
          if (after !== null && i >= Number(after)) line.enqueue(block(data, i + 1));
        });
        now.lines.add(line);
      },
      cancel: () => void now.lines.delete(mine),
    });
    return new Response(stream.pipeThrough(new TextEncoderStream()), {
      headers: { "content-type": "text/event-stream" },
    });
  };

  const answer = async (action: string, request: Request) => {
    const key = request.headers.get("authorization");
    const signedIn = key ? key === "Bearer good" : now.signedIn;
    now.seen.keys.push([action, key]);
    if (action === "system.status") {
      // What was true when it was asked, also if the answer takes a while.
      const answer = ok({ api: now.api, signedIn });
      if (now.slowStatus) await Bun.sleep(300);
      return answer;
    }
    const write = request.method === "POST" ? await request.json() : undefined;
    if (write) {
      now.seen.writes.push({
        action,
        request: write.request,
        csrf: request.headers.get(CSRF_HEADER) === now.csrf,
        key: key !== null,
      });
      if (!key && action !== "person.sign_in" && request.headers.get(CSRF_HEADER) !== now.csrf)
        return refuse("not_allowed", "No CSRF value.");
      const before = now.answers.get(write.request);
      if (before) return before;
    } else now.seen.reads.push(action);
    if (action === "person.sign_in") now.signedIn = write.input.password === "right";
    else if (!signedIn) return refuse("signed_out", "Sign in first.");
    if (action === "person.me") return ok({ csrf: now.csrf });
    if (action === "person.sign_out") now.signedIn = false;
    let value: unknown = null;
    if (action === "project.save") value = add();
    if (action === "project.list") {
      value = [...now.projects];
      if (now.slow) await Bun.sleep(300);
    }
    const result = ok(value);
    if (write) {
      now.seen.done++;
      now.answers.set(write.request, result);
    }
    return result;
  };

  const server = Bun.serve<{ id: string }>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      const url = new URL(request.url);
      const [, first = "", second = "", third = ""] = url.pathname.split("/");
      if (first === "test") return steer(second, request);
      if (first !== "api")
        return new Response(pages[url.pathname] ?? "<title>test</title>", {
          headers: { "content-type": pages[url.pathname] ? "text/javascript" : "text/html" },
        });
      if (second === "chat" && request.method === "PUT") {
        now.seen.uploads.push(url.pathname);
        const bytes = await request.text();
        if (request.headers.get(CSRF_HEADER) !== now.csrf)
          return Response.json(refuse("not_allowed", "No CSRF value."), { status: 403 });
        return url.pathname.endsWith("junk")
          ? new Response("<h1>Bad gateway</h1>", { status: 502 })
          : Response.json(ok({ id: "1", name: bytes, size: bytes.length }));
      }
      if (second === "files")
        return third.endsWith("404")
          ? Response.json(refuse("not_found", "No such file."), { status: 404 })
          : new Response(new Uint8Array([0, 255, 10, 128]));
      if (second === "moved") return Response.redirect("/api/system.status", 302);
      if (second === "live") return live(url);
      if (second === "terminals")
        return server.upgrade(request, { data: { id: third } })
          ? undefined
          : new Response("", { status: 400 });
      return Response.json(await answer(second, request));
    },
    websocket: {
      message(socket, keys) {
        socket.send(new TextEncoder().encode(`${socket.data.id}: ${keys.toString()}`));
      },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop() {
      cut();
      server.stop(true);
    },
  };
}
