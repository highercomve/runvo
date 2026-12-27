// M0: two tiny pages. 3000 = the private app, 3001 = the public listener with only /hooks/* and /answer/*.
const log = (w: string, q: Request) => console.log(new Date().toISOString(), w, q.method, new URL(q.url).pathname);
Bun.serve({ port: 3000, hostname: "0.0.0.0", fetch(q) { log("private", q); return new Response(`<!doctype html><meta name=viewport content="width=device-width"><title>Harnessnitor test</title><body style="font:20px system-ui;padding:2em"><h1>It works</h1><p>This is the private address of Harnessnitor. Only your own devices can open it.</p>`, { headers: { "content-type": "text/html" } }); } });
Bun.serve({ port: 3001, hostname: "0.0.0.0", fetch(q) { log("public", q); const p = new URL(q.url).pathname; return /^\/(hooks|answer)\//.test(p) ? new Response("public ok\n") : new Response("not found\n", { status: 404 }); } });
console.log("up");
