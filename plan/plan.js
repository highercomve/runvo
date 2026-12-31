// Shared by every page: navigation and diagrams. No build step and no dependencies.
const PAGES = [
  ["index.html", "Product map"],
  ["howitworks.html", "How it works together"],
  ["onboarding.html", "First start"],
  ["pipelines.html", "Pipelines"],
  ["agents.html", "Agents & questions"],
  ["knowledge.html", "Knowledge"],
  ["chat.html", "Chat"],
  ["connections.html", "Triggers & bots"],
  ["platform.html", "Data, security, Docker"],
  ["decisions.html", "Decisions"],
  ["layers.html", "Layers & modules"],
  ["roadmap.html", "Roadmap"],
  ["build.html", "Who builds what"],
  ["cloud.html", "Computer or cloud"],
  ["company.html", "Company (later)"],
];

const DRAFT = 67;
const here = location.pathname.split("/").pop() || "index.html";
document.querySelector("nav").innerHTML = PAGES.map(
  ([h, t]) => `<a href="${h}"${h === here ? ' aria-current="page"' : ""}>${t}</a>`,
).join("");

for (const e of document.querySelectorAll("[data-status]"))
  e.innerHTML = `<b>Draft ${DRAFT}, nothing built yet.</b> Reviewed by <a href="decisions.html#council">the architect council</a>. The first milestone tests the assumptions.`;
document
  .querySelector("nav [aria-current]")
  ?.scrollIntoView({ inline: "center", block: "nearest" });

// rows: [{label, nodes:[[id, kind, title, subtitle]]}]   edges: [[from, to, label?, "both"?]]
function diagram(sel, { rows, edges, onPick }) {
  const el = document.querySelector(sel),
    tag = onPick ? "button" : "div";
  el.classList.add("dg");
  el.innerHTML =
    rows
      .map(
        (r) =>
          `<div class="row">${r.label ? `<span class="rl">${r.label}</span>` : ""}${r.nodes
            .map(
              ([id, k, t, s]) =>
                `<${tag} class="n ${k}" data-id="${id}"><strong>${t}</strong>${s ? `<small>${s}</small>` : ""}</${tag}>`,
            )
            .join("")}</div>`,
      )
      .join("") + "<svg></svg>";
  const svg = el.querySelector("svg"),
    node = (id) => el.querySelector(`[data-id="${id}"]`);
  const mk = "a" + sel.replace(/\W/g, "");
  let picked = null;
  function draw() {
    const o = el.getBoundingClientRect(),
      box = (id) => {
        const r = node(id).getBoundingClientRect();
        return {
          l: r.left - o.left,
          r: r.right - o.left,
          t: r.top - o.top,
          b: r.bottom - o.top,
          x: (r.left + r.right) / 2 - o.left,
          y: (r.top + r.bottom) / 2 - o.top,
        };
      };
    // Spread the ends of edges along a side so they don't pile up on one point.
    const ends = {};
    const list = edges.map(([a, b, label, both]) => {
      const A = box(a),
        B = box(b),
        side = Math.abs(A.y - B.y) < A.b - A.t ? "h" : A.y < B.y ? "d" : "u";
      return { a, b, label, both, A, B, side };
    });
    for (const e of list) {
      if (e.side === "h") continue;
      (ends[e.a + (e.side === "d" ? "b" : "t")] ??= []).push({ e, k: "p", x: e.B.x });
      (ends[e.b + (e.side === "d" ? "t" : "b")] ??= []).push({ e, k: "q", x: e.A.x });
    }
    for (const g of Object.values(ends)) {
      g.sort((m, n) => m.x - n.x);
      g.forEach((m, i) => {
        const N = m.k === "p" ? m.e.A : m.e.B;
        m.e[m.k] = N.l + ((N.r - N.l) * (i + 1)) / (g.length + 1);
      });
    }
    let out = `<defs><marker id="${mk}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 8 4 0 8z" fill="var(--edge)"/></marker></defs>`,
      labels = "";
    for (const e of list) {
      let d, mx, my;
      if (e.side === "h") {
        const R = e.B.x > e.A.x,
          x1 = R ? e.A.r : e.A.l,
          x2 = R ? e.B.l : e.B.r;
        d = `M${x1} ${e.A.y}L${x2} ${e.B.y}`;
        mx = (x1 + x2) / 2;
        my = e.A.y - 7;
      } else {
        const D = e.side === "d",
          y1 = D ? e.A.b : e.A.t,
          y2 = D ? e.B.t : e.B.b,
          m = (y1 + y2) / 2;
        d = `M${e.p} ${y1}C${e.p} ${m} ${e.q} ${m} ${e.q} ${y2}`;
        mx = (e.p + e.q) / 2;
        my = m + 4;
      }
      const on = picked && (e.a === picked || e.b === picked) ? " on" : "";
      out += `<path class="e${on}" d="${d}" marker-end="url(#${mk})"${e.both ? ` marker-start="url(#${mk})"` : ""}/>`;
      if (e.label) labels += `<text x="${mx}" y="${my}">${e.label}</text>`;
    }
    svg.innerHTML = out + labels;
  }
  function pick(id) {
    picked = id;
    el.classList.toggle("pick", !!id);
    const near = new Set([id]);
    for (const [a, b] of edges) {
      if (a === id) near.add(b);
      if (b === id) near.add(a);
    }
    el.querySelectorAll(".n").forEach((n) => {
      n.classList.toggle("on", near.has(n.dataset.id));
      n.classList.toggle("sel", n.dataset.id === id);
      if (onPick) n.setAttribute("aria-pressed", n.dataset.id === id);
    });
    draw();
    onPick(id);
  }
  if (onPick)
    el.addEventListener("click", (ev) => {
      const n = ev.target.closest(".n");
      pick(n && n.dataset.id !== picked ? n.dataset.id : null);
    });
  new ResizeObserver(draw).observe(el);
  draw();
}
