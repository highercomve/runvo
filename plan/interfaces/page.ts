// Builds ../layers.html from layers.ts and the interface files: bun page.ts
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { PACKAGES } from "./layers";
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The file of a package that declares a name. Packages that aren't built yet have a draft beside
 * this file.
 */
function fileOf(pkg: string, name: string) {
  const root = `${import.meta.dir}/../../packages/${pkg}/src`,
    files = existsSync(root)
      ? readdirSync(root, { recursive: true })
          .map((f) => `${root}/${f}`)
          .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      : [`${import.meta.dir}/${pkg}.ts`];
  const text = files
    .map((f) => readFileSync(f, "utf8"))
    .find((t) => new RegExp(`export (interface|type) ${name}\\b`).test(t));
  if (!text) throw new Error(`${pkg} has no interface ${name}`);
  return text;
}

/** The declaration of one name, with the comment above it. */
function source(pkg: string, name: string) {
  const text = fileOf(pkg, name),
    at = text.search(new RegExp(`export (interface|type) ${name}\\b`));
  const length = text.slice(at).search(/\n(?=export |type |const |\/\*\*|\/\/|\n)/),
    end = length < 0 ? text.length : at + length;
  const above = text.lastIndexOf("/**", at),
    note =
      above >= 0 && /^\/\*\*(?:(?!\*\/)[^])*\*\/\n$/.test(text.slice(above, at))
        ? text.slice(above, at)
        : "";
  return esc(note + text.slice(at, end).trimEnd());
}

const module =
  (pkg: string) =>
  ([m, when, does]: [string, string, string]) =>
    `<details><summary>${m} <span>${when}</span><small>${does}</small></summary><pre>${source(pkg, m)}</pre></details>`;

const card = (n: string) => {
  const p = PACKAGES[n]!;
  return `<section id="${n.replace("/", "-")}"><h3><code>${n}</code> ${p.layer}</h3><p>${p.about}</p>
<p class="meta"><b>Runs in:</b> ${p.runs}. <b>May use:</b> ${p.may.map((m) => `<code>${m}</code>`).join(" ") || "nothing"}.${p.implements ? ` <b>Provides:</b> ${p.implements}.` : ""}</p>${p.modules.map(module(n)).join("")}</section>`;
};

const group = (title: string, about: string, names: string[]) =>
  `<h2>${title}</h2><p>${about}</p>${names.map(card).join("")}`;

const shown = [
  "core",
  "api",
  "client",
  "screens",
  "apps/web",
  "apps/cli",
  "apps/desktop",
  "apps/mobile",
  "ports",
  "services",
  "db",
  "backend",
  "connectors",
  "agents",
  "apps/server",
  "protocol",
  "runner",
  "installation",
  "apps/runner",
  "apps/setup",
  "apps/shim",
  "apps/proxy",
];

for (const n of Object.keys(PACKAGES))
  if (!shown.includes(n)) throw new Error(`${n} is missing on the page`);
writeFileSync(
  `${import.meta.dir}/../layers.html`,
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Layers and modules · Runvo plan</title><link rel="stylesheet" href="plan.css">
<style>section{margin:22px 0 30px}section h3{font-size:17px}.meta{font-size:14.5px;color:var(--mute)}details{margin-bottom:6px}summary small{display:block;font-weight:400;color:var(--mute);font-size:14px}details pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;border:0;padding:0 0 12px;margin:0}</style></head>
<body><nav aria-label="Plan pages"></nav><main>
<!-- Made by interfaces/page.ts. Don't edit. -->
<h1>Layers and modules</h1>
<p class="lead">Rules and logic are written once. The web page, the CLI and later apps for phone and desktop only add how things look.</p>
<p class="status" data-status></p>
<h2>The apps share everything except the drawing</h2>
<div id="share"></div>
<p>An arrow means “uses”. Here nothing uses something above it. Tap a box to see its neighbours.</p>
<div class="panel" id="info">Tap a box.</div>
<h2>The server side</h2>
<div id="srv"></div>
<p>The services never talk to SQLite, Docker, GitHub or a CLI themselves. They ask through <code>ports</code>, and the parts at the bottom fill these interfaces in, which is why their arrows point up. So Docker can later be replaced by Kubernetes without touching the engine.</p>
<h2>Example: you tap “Stop”</h2>
<ol class="seq"><li><b>web</b> draws the button because <code>RunRules</code> in <b>core</b> says it is possible now.</li>
<li><b>screens</b> takes the tap, and <b>client</b> sends <code>run.press</code> with an id, so sending it twice counts once.</li>
<li>On the server, <code>Door</code> checks who you are and whether you may.</li>
<li><code>Runs</code> asks the same <code>RunRules</code> what follows, and saves the change and the next job together.</li>
<li><b>backend</b> tells the <b>runner</b>, which stops the container.</li>
<li>The news comes back through <code>LiveLine</code>, and every open app shows “stopped”.</li></ol>
<p>From the CLI, only step 1 and the screen in step 2 are different. The rest is the same code.</p>
${group("Shared by all apps", "Tap a module to see its interface.", ["core", "api", "client", "screens"])}
${group("The apps", "Each is small: it starts the client library and draws.", ["apps/web", "apps/cli", "apps/desktop", "apps/mobile"])}
${group("Server", "", ["services", "ports", "db", "backend", "connectors", "agents", "apps/server"]).replace("<p></p>", "")}
${group("Running the steps", "Separate programs, because only the runner may use Docker.", ["protocol", "runner", "installation", "apps/runner", "apps/setup", "apps/shim", "apps/proxy"])}
</main><script src="plan.js"></script><script>
const P=${JSON.stringify(Object.fromEntries(Object.entries(PACKAGES).map(([n, p]) => [n, [p.about, p.runs, p.may]])))};
const n=(id,k,t,s)=>[id,k,t,s], uses=list=>list.flatMap(id=>P[id][2].map(to=>[id,to]));
diagram("#share",{rows:[{label:"Apps",nodes:[n("apps/web","in","Web","React"),n("apps/desktop","out","Desktop","later"),n("apps/mobile","out","Phone app","later"),n("apps/cli","in","CLI","commands")]},
 {label:"Screens without drawing",nodes:[n("screens","core","screens","state and actions")]},{label:"Client library",nodes:[n("client","core","client","talks to the server")]},
 {label:"Contract",nodes:[n("api","store","api","every operation")]},{label:"Shared library",nodes:[n("core","store","core","words and rules")]}],
 edges:[["apps/web","screens"],["apps/desktop","screens"],["apps/mobile","screens"],["apps/cli","client"],["screens","client"],["client","api"],["api","core"]],
 onPick:id=>{document.querySelector("#info").innerHTML=id?"<b>"+id+"</b><p>"+P[id][0]+"</p><p>Runs in: "+P[id][1]+"</p>":"Tap a box."}});
diagram("#srv",{rows:[{label:"What it does",nodes:[n("services","core","services","engine, inbox, chat …")]},{label:"What it needs",nodes:[n("ports","store","ports","interfaces only")]},
 {label:"Connections to the outside",nodes:[n("db","run","db","SQLite"),n("backend","run","backend","runner"),n("connectors","run","connec&shy;tors","GitHub, chat"),n("agents","run","agents","each CLI")]}],
 edges:[["services","ports"],["db","ports"],["backend","ports"],["connectors","ports"],["agents","ports"]]});
</script></body></html>
`,
);
