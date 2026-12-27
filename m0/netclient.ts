// M0: runs inside one step network. args: proxyIp allowedHost otherHost neighbourIp neighbourProxyIp hostLanIp ownGateway
import net from "node:net"; import dns from "node:dns/promises";
const [px, ok, other, nb, nbpx, lan, gw] = process.argv.slice(2);
const tcp = (h: string, p: number) => new Promise<boolean>(r => { const s = net.connect(p, h); const e = (v: boolean) => { s.destroy(); r(v); }; s.setTimeout(1500, () => e(false)); s.on("connect", () => e(true)); s.on("error", () => e(false)); });
const via = (h: string, p = 443) => new Promise<string>(r => { const s = net.connect(3128, px); let b = ""; s.setTimeout(10000, () => { s.destroy(); r("timeout"); }); s.on("connect", () => s.write(`CONNECT ${h}:${p} HTTP/1.1\r\nHost: ${h}\r\n\r\n`)); s.on("data", d => { b += d; r(b.split("\r\n")[0].slice(9)); s.destroy(); }); s.on("error", e => r("err " + e.message)); });
const bad: string[] = []; const want = (n: string, got: unknown, exp: unknown) => { if (got !== exp) bad.push(`${n}: ${got}, wanted ${exp}`); };
await Promise.all([
  via(ok).then(v => want("allowed host", v, "200 OK")),
  fetch(`https://${ok}/`, { proxy: `http://${px}:3128`, method: "HEAD" }).then(r => want("https through proxy", r.status < 500, true), e => bad.push("https " + e.message)),
  via(other).then(v => want("sibling's host", v, "403 not-listed")),
  via(ok, 22).then(v => want("other port", v, "403 not-listed")),
  via("lan.test").then(v => want("name of LAN address", v, "403 private-address")),
  via("localhost").then(v => want("localhost name", v, "403 private-address")),
  via("self.test").then(v => want("name of host public address", v, "403 private-address")),
  via(lan).then(v => want("LAN address", v, "403 not-listed")),
  tcp(nb, 8099).then(v => want("neighbour", v, false)),
  tcp(nbpx, 3128).then(v => want("proxy's address in neighbour net", v, false)),
  tcp(lan, 8099).then(v => want("host by LAN address", v, false)),
  tcp(gw, 8099).then(v => want("host by gateway", v, false)),
  tcp("172.17.0.1", 8099).then(v => want("host by docker0", v, false)),
  tcp("1.1.1.1", 443).then(v => want("internet directly", v, false)),
  dns.lookup("example.com").then(() => bad.push("outside DNS answered"), () => {}),
]);
console.log(bad.length ? "FAIL " + bad.join("; ") : "pass"); process.exit(bad.length ? 1 : 0);
