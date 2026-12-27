// M0: the start/stop rules of CONTRACTS 1 in small. bun runner.ts <dir> <label>   BROKEN=1: treats a start without a reply as "not started".
import { Database } from "bun:sqlite"; import { randomUUID } from "crypto";
const [dir, label] = process.argv.slice(2) as [string, string], T = 700, CREATED_WAIT = 2000, BROKEN = process.env.BROKEN === "1";
const db = new Database(dir + "/runner.db"); db.exec("pragma journal_mode=WAL; pragma synchronous=FULL; create table if not exists e(id text primary key,key text,gen int,cid text,start_sent int default 0,fence int default 0,outcome text,unique(key,gen)); create table if not exists f(key text primary key)");
type Row = { id: string; key: string; gen: number; cid: string | null; start_sent: number; fence: number; outcome: string | null };
const row = (id: string) => db.query("select * from e where id=?").get(id) as Row, stopped = (k: string) => !!db.query("select 1 from f where key=?").get(k);
const D = async (m: string, p: string, body?: any): Promise<{ s: number; b: any }> => { try { const r = await fetch("http://d/v1.44" + p, { unix: dir + "/docker.sock", method: m, body: body && JSON.stringify(body), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(T) } as any); const t = await r.text(); return { s: r.status, b: t && t[0] !== "<" ? (() => { try { return JSON.parse(t); } catch { return t; } })() : null }; } catch { return { s: 0, b: null }; } };
const end = (id: string, o: string) => { db.query("update e set outcome=?, fence=1 where id=? and outcome is null").run(o, id); };
let q: Promise<any> = Promise.resolve(); const gate = <A>(f: () => Promise<A>) => { const r = q.then(f); q = r.catch(() => {}); return r; }; // rule 1
const gone = async (cid: string) => { for (;;) { await D("DELETE", `/containers/${cid}?force=1&v=1`); const i = await D("GET", `/containers/${cid}/json`); if (i.s === 404) return; await Bun.sleep(100); } };
const following = new Set<string>();
async function follow(id: string) { if (following.has(id)) return; following.add(id); let since = Date.now(); // the table "Journal says / Docker shows"
  for (;;) { const r = row(id); if (r.outcome) break; const i = await D("GET", `/containers/${r.cid}/json`); const stop = stopped(r.key);
    if (i.s === 404) { end(id, stop ? "stopped" : "lost"); break; } if (i.s !== 200) { await Bun.sleep(100); continue; }
    const S = i.b.State, ran = !S.StartedAt.startsWith("0001");
    if (S.Running) { if (stop) await D("POST", `/containers/${r.cid}/kill`); since = Date.now(); }
    else if (ran) { end(id, stop ? "stopped" : "exited:" + S.ExitCode); break; }
    else if (stop || Date.now() - since > CREATED_WAIT) { db.query("update e set fence=1 where id=?").run(id); await gone(r.cid!); end(id, stop ? "stopped" : "lost"); break; }
    await Bun.sleep(80); } following.delete(id); }
async function launch(key: string, gen: number) { const old = db.query("select id from e where key=? and gen=?").get(key, gen) as any; if (old) return; if (stopped(key)) return;
  const id = randomUUID(); db.query("insert into e(id,key,gen) values(?,?,?)").run(id, key, gen);
  const c = await D("POST", "/containers/create", { Image: "debian:stable-slim", User: "1000:1000", Cmd: ["sh", "-c", `date +%s%N >> /out/${key}; sleep ${(Math.random() * 1.2).toFixed(2)}`], Labels: { "hn-m0kill": label, exec: id }, HostConfig: { NetworkMode: "none", CapDrop: ["ALL"], Binds: [`${dir}/out:/out`], RestartPolicy: { Name: "no" } } });
  if (c.s !== 201) { end(id, stopped(key) ? "stopped" : "never_started"); return; } db.query("update e set cid=? where id=?").run(c.b.Id, id);
  const s = await gate(async () => { if (row(id).fence || stopped(key)) { end(id, "stopped"); return null; } db.query("update e set start_sent=1 where id=?").run(id); return D("POST", `/containers/${c.b.Id}/start`); });
  if (!s) return; if (BROKEN && s.s === 0) { end(id, "never_started"); return; } follow(id); }
async function sweep() { const l = await D("GET", `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: ["hn-m0kill=" + label] }))}`); if (l.s !== 200) return; const old = l.b.filter((c: any) => { const r = row(c.Labels.exec); return !r || r.outcome; }); for (let i = 0; i < old.length; i += 6) await Promise.all(old.slice(i, i + 6).map((c: any) => D("DELETE", `/containers/${c.Id}?force=1&v=1`))); }
// rule 6: before any request, fence everything whose start was never sent; follow the rest
for (const r of db.query("select * from e where outcome is null").all() as Row[]) if (!r.start_sent) end(r.id, stopped(r.key) ? "stopped" : BROKEN ? "never_started" : "never_started"); else follow(r.id);
Bun.serve({ unix: dir + "/runner.sock", async fetch(rq) { const { op, key, gen } = await rq.json() as any;
  if (op === "launch") launch(key, gen); if (op === "stop") await gate(async () => { db.query("insert or ignore into f values(?)").run(key); for (const r of db.query("select * from e where key=? and outcome is null and start_sent=0").all(key) as Row[]) end(r.id, "stopped"); });
  const rs = db.query("select gen,outcome,start_sent from e where key=? order by gen").all(key) as any[]; return Response.json({ rows: rs, stopped: stopped(key), quiet: rs.every(r => r.outcome) }); } });
(async () => { for (;;) { await sweep(); await Bun.sleep(400); } })();
