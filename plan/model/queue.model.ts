// Several runs of one pipeline with the same key (say, one pull request): only one may run at a time. bun queue.model.ts
import { check, type Model, type Move } from "./checker";
export type Q = "waiting" | "running" | "stopping" | "over" | "replaced" | "skipped";
type Run = { q: Q; since: number; byOwner: boolean; ok: boolean; heldBack: boolean };
export type S = { runs: Run[]; clock: number; taps: number; bad: string };
export type Mode = "wait in line" | "replace the old one" | "skip the new one";
export const MODES: Mode[] = ["wait in line", "replace the old one", "skip the new one"];
export const RULES = { oneTransaction: true, keyOnlyWhenQuiet: true, replaceWaitingToo: true, resumeNeverReplaces: true };
const holds = (r: Run) => r.q === "running" || r.q === "stopping";
export function model(mode: Mode, arrivals: number, maxTaps: number, R = RULES): Model<S> {
  const start: S = { runs: [], clock: 0, taps: 0, bad: "" };
  const free = (s: S) => R.keyOnlyWhenQuiet ? !s.runs.some(holds) : !s.runs.some(r => r.q === "running");
  const line = (s: S) => s.runs.filter(r => r.q === "waiting").sort((a, b) => a.since - b.since);
  // One transaction: whoever changes something also decides who is next.
  const next = (s: S) => { const n = line(s)[0]; if (n && free(s)) n.q = "running"; };
  const makeRoom = (s: S, me: number) => s.runs.forEach((r, i) => { if (i === me) return; if (r.q === "running") r.q = "stopping"; if (r.q === "waiting" && R.replaceWaitingToo) r.q = "replaced"; });
  const moves = (s0: S): Move<S>[] => { const out: Move<S>[] = [], move = (name: string, f: (s: S) => void) => { const s = structuredClone(s0); f(s); out.push({ name, to: s }); };
    if (s0.runs.length < arrivals) move(`run ${s0.runs.length + 1} arrives`, s => { const busy = s.runs.some(r => holds(r) || r.q === "waiting"), me = s.runs.push({ q: "waiting", since: ++s.clock, byOwner: false, ok: false, heldBack: false }) - 1;
      if (mode === "skip the new one" && busy) s.runs[me]!.q = "skipped"; else if (mode === "replace the old one") makeRoom(s, me); if (R.oneTransaction) next(s); });
    s0.runs.forEach((r, i) => { const n = i + 1;
      if (r.q === "running") for (const ok of [true, false]) move(`run ${n} ends ${ok ? "well" : "with an error"}`, s => { s.runs[i]!.q = "over"; s.runs[i]!.ok = ok; if (R.oneTransaction) next(s); });
      if (r.q === "stopping") move(`run ${n} has really stopped`, s => { s.runs[i]!.q = "over"; if (R.oneTransaction) next(s); });
      if (s0.taps < maxTaps) { const tap = (name: string, f: (s: S) => void) => move(`OWNER: ${name} ${n}`, s => { s.taps++; f(s); if (R.oneTransaction) next(s); });
        if (r.q === "running") tap("Stop", s => { s.runs[i]!.q = "stopping"; });
        if (r.q === "waiting") tap("Stop", s => { s.runs[i]!.q = "over"; });
        if ((r.q === "over" && !r.ok) || r.q === "replaced" || r.q === "skipped") tap("Resume or start", s => { const m = s.runs[i]!; m.q = "waiting"; m.since = ++s.clock; m.byOwner = true; if (!R.resumeNeverReplaces) { if (s.runs.some((o, j) => j > i && o.q === "running")) s.bad = "x"; makeRoom(s, i); } }); } });
    if (!R.oneTransaction && line(s0)[0]) move("the app looks who is next", s => { const n = line(s)[0]!; if (free(s0)) n.q = "running"; });
    return out; };
  return { start, moves, never: {
    "two runs with the same key at the same time": s => s.runs.filter(holds).length > 1,
    "a run waits although nothing is in its way": s => s.runs.some(r => r.q === "waiting") && !s.runs.some(holds),
    "an older run starts by itself after a newer one has replaced it": s => mode === "replace the old one" && s.runs.some((r, i) => ["waiting", "running"].includes(r.q) && !r.byOwner && s.runs.some((o, j) => j > i && !o.byOwner && o.q !== "skipped")),
    "a run in line is overtaken by a later one": s => s.runs.some(r => r.q === "waiting" && s.runs.some(o => o.q === "running" && o.since > r.since)),
    "your Resume of an old run stops a newer one": s => s.bad !== "",
    "a new run is dropped although nothing else was there": s => s.runs[0]?.q === "skipped",
    "every run was replaced and the newest never gets its turn": s => mode === "replace the old one" && s.runs.length > 0 && s.runs.at(-1)!.q === "replaced" && s.taps === 0,
  }, reach: { "all three have had their turn or their answer": s => s.runs.length === arrivals && s.runs.every(r => ["over", "replaced", "skipped"].includes(r.q)) } };
}
if (import.meta.main) { let n = 0; for (const m of MODES) { const r = check(model(m, 3, 3)); n += r.states; console.log(`${m}: ${r.states}${r.broken ? " BROKEN: " + r.broken.rule + "\n   " + r.broken.path.map(p => p.name).join("\n   ") : ""}${r.notReached.length ? " not reached: " + r.notReached : ""}`); } console.log(n, "situations");
  for (const k of Object.keys(RULES) as (keyof typeof RULES)[]) { const b = MODES.map(m => check(model(m, 3, 3, { ...RULES, [k]: false })).broken).find(Boolean); console.log(`without ${k}: ${b ? `noticed in ${b.path.length - 1} moves: ${b.rule}` : "NOT noticed"}`); } }
