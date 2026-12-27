// M0 spike of the shim: root process, agent as uid 1000 without capabilities, control socket the agent can't open.
import { mkdirSync, chmodSync, writeFileSync, appendFileSync } from "fs";
const cmd = process.argv.slice(2), dir = "/run/hn";
process.umask(0o117);
writeFileSync(`${dir}/spool.ndjson`, "");
let seq = 0; chmodSync(`${dir}/spool.ndjson`, 0o640);
const rec = (o: object) => appendFileSync(`${dir}/spool.ndjson`, JSON.stringify({ seq: ++seq, t: Date.now(), ...o }) + "\n");
Bun.listen({ unix: `${dir}/control.sock`, socket: { data(s, d) { rec({ type: "control", d: d.toString().trim() }); s.write("ok\n"); }, open() {} } });
process.umask(0o022); // the agent must not inherit the strict mask, or it creates folders it can't open
const env: Record<string, string> = { HOME: "/home/agent", PATH: process.env.PATH!, TERM: "dumb" };
for (const k of Object.keys(process.env)) if (/^(CLAUDE_|DISABLE_|HTTPS?_PROXY|NO_PROXY)/.test(k)) env[k] = process.env[k]!;
const p = Bun.spawn(["setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "--inh-caps=-all", ...cmd], { env, cwd: "/work", stdin: "pipe", stdout: "pipe", stderr: "pipe" });
rec({ type: "start", pid: p.pid });
for (const [n, st] of [["out", p.stdout], ["err", p.stderr]] as const) (async () => { for await (const c of st) { const t = new TextDecoder().decode(c); rec({ type: n, t2: t }); process.stdout.write(t); } })();
const code = await p.exited; await Bun.sleep(100); rec({ type: "exit", code }); process.exit(code);
