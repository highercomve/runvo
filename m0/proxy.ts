// M0: egress proxy sketch. CONNECT only. The network a request came in on (the proxy's own address there) picks the rules.
import http from "node:http"; import net from "node:net"; import dns from "node:dns/promises"; import { readFileSync } from "node:fs";
const priv = new net.BlockList();
for (const [a, n] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],["192.168.0.0",16],["224.0.0.0",3]] as const) priv.addSubnet(a, n);
for (const a of (process.env.HOST_PUBLIC ?? "").split(",").filter(Boolean)) priv.addAddress(a);
// Name in the TLS greeting. null = need more bytes, "" = none, encrypted or not TLS.
function sni(b: Buffer): string | null { if (b.length < 5) return null; if (b[0] !== 22) return ""; const n = b.readUInt16BE(3); if (n > 16384) return ""; if (b.length < 5 + n) return null; try { let p = 5; if (b[p] !== 1 || b.readUIntBE(p + 1, 3) + 4 > n) return ""; p += 4 + 2 + 32; p += 1 + b[p]; p += 2 + b.readUInt16BE(p); p += 1 + b[p]; const end = p + 2 + b.readUInt16BE(p); p += 2; let name = "";
  while (p + 4 <= end) { const t = b.readUInt16BE(p), l = b.readUInt16BE(p + 2); if (t === 0) name = b.toString("latin1", p + 9, p + 9 + b.readUInt16BE(p + 7)); if (t === 0xfe0d && process.env.NO_ECH) return ""; p += 4 + l; } return name.toLowerCase(); } catch { return ""; } }
const v4 = (s = "") => s.replace("::ffff:", "");
const s = http.createServer((_q, r) => { r.writeHead(405).end(); });
s.on("connect", async (q, c: net.Socket) => {
  c.on("error", () => {});
  const no = (w: string) => { console.log(w, q.url); return c.end(`HTTP/1.1 403 ${w}\r\n\r\n`); };
  if (process.env.RECORD) console.log(q.url); // record mode: any public host, to list what a provider needs
  try {
    const rules = process.env.RECORD ? {} : JSON.parse(readFileSync("/rules/rules.json", "utf8")); // address of the proxy in that network -> hosts
    const [host, port] = q.url!.split(":");
    if (port !== "443" || !process.env.RECORD && !(rules[v4(c.localAddress)] ?? []).includes(host)) return no("not-listed");
    const ip = (await dns.lookup(host, { family: 4 })).address;
    if (priv.check(ip)) return no("private-address");
    c.write("HTTP/1.1 200 OK\r\n\r\n"); let b = Buffer.alloc(0); const t = setTimeout(() => c.destroy(), 10000);
    c.on("data", function first(d: Buffer) { b = Buffer.concat([b, d]); const n = sni(b); if (n === null) { if (b.length > 20000) c.destroy(); return; } clearTimeout(t); c.off("data", first); if (n !== host.toLowerCase()) { console.log("refused greeting:", n || "none", "for", host); return c.destroy(); }
      c.pause(); const u = net.connect(443, ip, () => { u.write(b); u.pipe(c); c.pipe(u); }); u.on("error", () => c.destroy()); c.on("close", () => u.destroy()); });
  } catch { no("error"); }
});
s.listen(3128, "0.0.0.0", () => console.log("proxy up"));
