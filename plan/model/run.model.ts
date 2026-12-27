// Two script steps, one after the other. The owner taps buttons, messages arrive late or twice, the runner and Docker crash at any moment.
// Every move is a small function from one situation to the next. bun run.model.ts
import { check, type Model, type Move } from "./checker";
export type Phase = "waiting" | "due" | "launched" | "restarting" | "succeeded" | "failed" | "lost" | "stopped" | "continued";
type Docker = "none" | "starting" | "running" | "exitOk" | "exitBad" | "killed" | "vanished";
type Journal = "unknown" | "created" | "startSent" | "fencedNever" | "fencedStarted";
type Msg = `launch ${number}` | `stop ${number}` | `raise ${number} ${number}`;
type Step = { phase: Phase; epoch: number; launch: number; held: boolean; minEpoch: number; ran: number; allowed: number };
type Launch = { step: number; epoch: number; journal: Journal; docker: Docker; old: boolean }; // old: prepared before a crash of the runner
export type S = { steps: [Step, Step]; launches: Launch[]; wantStop: boolean; net: Msg[]; taps: number };
/** Rules that can be left out, to prove that the check notices it. */
export const RULES = { fenceAtBoot: true, waitForEpoch: true, epochCheck: true, stopHoldsNext: true, continueChecksStop: true };

const good = (p: Phase) => p === "succeeded" || p === "continued", live = (l: Launch) => l.docker === "starting" || l.docker === "running";
const quiet = (l: Launch) => l.journal === "fencedNever" || ["exitOk", "exitBad", "killed", "vanished"].includes(l.docker);
const quietStep = (s: S, i: number) => s.launches.every(l => l.step !== i || quiet(l));
const send = (s: S, m: Msg) => { if (!s.net.includes(m)) s.net = [...s.net, m].sort(); };
const finished = (s: S) => s.steps.every(p => good(p.phase) && !p.held) && !s.wantStop;

export const BUTTONS = {
  "Stop run": { can: (s: S) => !s.wantStop && s.steps.some(p => ["due", "launched", "restarting"].includes(p.phase)), tap: (s: S) => { s.wantStop = true; for (const p of s.steps) if (p.phase === "due") p.phase = "stopped"; else if (p.phase === "launched") send(s, `stop ${p.launch}`); } },
  "Stop step": { can: (s: S, i: number) => !s.steps[i]!.held && ["due", "launched", "restarting"].includes(s.steps[i]!.phase), tap: (s: S, i: number) => { const p = s.steps[i]!; p.held = true; if (p.phase === "due") p.phase = "stopped"; else if (p.phase === "launched") send(s, `stop ${p.launch}`); } },
  "Continue anyway": { can: (s: S, i: number, R = RULES) => ["failed", "lost"].includes(s.steps[i]!.phase) && (!R.continueChecksStop || (!s.steps[i]!.held && !s.wantStop)), tap: (s: S, i: number) => { s.steps[i]!.phase = "continued"; if (i === 0 && s.steps[1].phase === "waiting") s.steps[1].phase = "due"; } },
  "Restart step": { can: (s: S, i: number) => ["launched", "succeeded", "failed", "lost", "stopped", "continued"].includes(s.steps[i]!.phase) && (i === 0 || good(s.steps[0].phase)), tap: (s: S, i: number) => restartFrom(s, i) },
  "Resume run": { can: (s: S) => (s.wantStop || s.steps.some(p => p.held || ["failed", "lost", "stopped"].includes(p.phase))) && !s.steps.some(p => p.phase === "launched" || p.phase === "restarting"),
    tap: (s: S) => { const i = s.steps.findIndex(p => !good(p.phase) && p.phase !== "waiting"); if (i >= 0) return restartFrom(s, i); // only a Stop was in the way:
      if (s.steps[1].phase === "waiting" && good(s.steps[0].phase)) s.steps[1].phase = "due"; for (const p of s.steps) p.held = false; s.wantStop = false; } },
} as const;
function restartFrom(s: S, i: number) { s.wantStop = false; s.steps.forEach((p, t) => { if (t < i) return; // the button names every step that has started or may have; the tap allows exactly those once more
  if (s.launches.some(l => l.step === t && l.epoch === p.epoch)) p.allowed++; p.epoch++; p.held = false; p.phase = t === i ? "restarting" : "waiting"; send(s, `raise ${t} ${p.epoch}`); }); }

export function model(maxLaunches: number, maxTaps: number, R = RULES): Model<S> {
  const step = (): Step => ({ phase: "waiting", epoch: 1, launch: -1, held: false, minEpoch: 1, ran: 0, allowed: 1 });
  const start: S = { steps: [{ ...step(), phase: "due" }, step()], launches: [], wantStop: false, net: [], taps: 0 };
  const moves = (s0: S): Move<S>[] => { const out: Move<S>[] = []; const move = (name: string, f: (s: S) => void) => { const s = structuredClone(s0); f(s); out.push({ name, to: s }); };
    s0.steps.forEach((p, i) => { const n = `step ${i + 1}`;
      if (p.phase === "due" && !s0.wantStop && !p.held && s0.launches.length < maxLaunches) move(`app: launch ${n}`, s => { const x = s.launches.push({ step: i, epoch: p.epoch, journal: "unknown", docker: "none", old: false }) - 1; Object.assign(s.steps[i]!, { phase: "launched", launch: x }); send(s, `launch ${x}`); });
      if (p.phase === "launched" && quiet(s0.launches[p.launch]!)) move(`app: result of ${n}`, s => { const l = s.launches[p.launch]!, stop = s.wantStop || p.held;
        const r: Phase = l.journal === "fencedNever" ? (stop ? "stopped" : "due") : l.docker === "exitOk" ? "succeeded" : l.docker === "exitBad" ? "failed" : l.docker === "killed" ? "stopped" : stop ? "stopped" : "lost";
        s.steps[i]!.phase = r; if (r === "succeeded" && i === 0 && (!stop || !R.stopHoldsNext) && s.steps[1].phase === "waiting") s.steps[1].phase = "due"; });
      const ready = (t: number) => s0.steps[t]!.minEpoch >= s0.steps[t]!.epoch && quietStep(s0, t);
      if (p.phase === "restarting" && (!R.waitForEpoch || (ready(i) && (i === 1 || s0.steps[1].phase !== "waiting" || ready(1))))) move(`app: ${n} may start again`, s => { s.steps[i]!.phase = s.wantStop || p.held ? "stopped" : "due"; }); });
    for (const m of s0.net) { const [kind, a, b] = m.split(" ") as [string, string, string?], x = +a, l = s0.launches[x];
      if (kind === "launch" && l!.journal === "unknown") move(`runner: gets "${m}"`, s => { s.launches[x]!.journal = R.epochCheck && l!.epoch < s.steps[l!.step]!.minEpoch ? "fencedNever" : "created"; });
      if (kind === "stop" && ["unknown", "created", "startSent"].includes(l!.journal)) move(`runner: gets "${m}"`, s => { s.launches[x]!.journal = l!.journal === "startSent" ? "fencedStarted" : "fencedNever"; });
      if (kind === "raise" && +b! > s0.steps[x]!.minEpoch) move(`runner: gets "${m}"`, s => { s.steps[x]!.minEpoch = +b!; if (R.epochCheck) for (const o of s.launches) if (o.step === x && o.epoch < +b!) o.journal = o.journal === "startSent" || o.journal === "fencedStarted" ? "fencedStarted" : "fencedNever"; }); }
    s0.launches.forEach((l, x) => {
      if (l.journal === "created") move(`runner: sends start ${x}`, s => { Object.assign(s.launches[x]!, { journal: "startSent", docker: "starting" }); });
      if (l.journal === "fencedStarted" && live(l)) move(`runner: kills ${x}`, s => { s.launches[x]!.docker = "killed"; });
      if (l.docker === "starting") move(`docker: ${x} begins`, s => { s.launches[x]!.docker = "running"; s.steps[l.step]!.ran++; });
      if (l.docker === "running") for (const d of ["exitOk", "exitBad"] as const) move(`docker: ${x} ends, ${d}`, s => { s.launches[x]!.docker = d; }); });
    if (s0.launches.some(l => l.journal === "created")) move("CRASH of the runner", s => { for (const l of s.launches) if (l.journal === "created") l.old = true, l.journal = R.fenceAtBoot ? "fencedNever" : "unknown"; });
    if (s0.launches.some(live)) move("CRASH of Docker", s => { for (const l of s.launches) if (live(l)) l.docker = "vanished"; });
    if (s0.taps < maxTaps) for (const [name, b] of Object.entries(BUTTONS)) for (const i of b.can.length > 1 || name.includes("step") || name === "Continue anyway" ? [0, 1] : [0]) if ((b.can as any)(s0, i, R)) move(`OWNER: ${name}${/run/.test(name) ? "" : " " + (i + 1)}`, s => { s.taps++; (b.tap as any)(s, i); });
    return out; };
  const now = (s: S, i: number) => s.launches.filter(l => l.step === i);
  return { start, moves, never: {
    "two containers of the same step at once": s => [0, 1].some(i => now(s, i).filter(live).length > 1),
    "a script begins more often than somebody allowed": s => s.steps.some(p => p.ran > p.allowed),
    "the page says stopped, but something runs or can still begin": s => s.wantStop && !s.steps.some(p => ["launched", "restarting", "due"].includes(p.phase)) && s.launches.some(l => live(l) || l.journal === "created"),
    "step 2 runs although step 1 isn't done": s => now(s, 1).some(l => l.epoch === s.steps[1].epoch && live(l)) && !good(s.steps[0].phase),
    "stuck: nothing under way, not finished, and no button helps": s => !finished(s) && !s.steps.some(p => ["launched", "restarting"].includes(p.phase) || (p.phase === "due" && !s.wantStop && !p.held)) && !BUTTONS["Resume run"].can(s) && ![0, 1].some(i => BUTTONS["Continue anyway"].can(s, i, R) || BUTTONS["Restart step"].can(s, i)),
    "step 2 is forgotten": s => good(s.steps[0].phase) && !s.steps[0].held && !s.wantStop && s.steps[1].phase === "waiting",
    "a step after a stopped one goes on": s => s.steps[0].held && ["due", "launched"].includes(s.steps[1].phase),
    "something of an old epoch can still begin": s => s.launches.some(l => l.epoch < s.steps[l.step]!.minEpoch && l.journal === "created"),
    "something prepared before a crash of the runner begins after it": s => s.launches.some(l => l.old && l.docker !== "none"),
  }, reach: { "finishes": finished, "finishes after a Stop": s => finished(s) && s.taps >= 2, "runs again after a Restart": s => s.steps[0].ran >= 2, "a crash loses a step": s => s.steps.some(p => p.phase === "lost") } };
}
if (import.meta.main) {
  const [x = 3, t = 2] = process.argv.slice(2).map(Number), t0 = performance.now(), r = check(model(x, t));
  console.log(`${r.states} situations, ${r.broken ? "BROKEN: " + r.broken.rule : "no rule broken"}, not reached: ${r.notReached.join(", ") || "none"} (${Math.round(performance.now() - t0)} ms)`);
  for (const p of r.broken?.path ?? []) console.log("   ", p.name);
  for (const k of Object.keys(RULES) as (keyof typeof RULES)[]) { const b = check(model(x, t, { ...RULES, [k]: false })).broken; console.log(`without ${k}: ${b ? `noticed in ${b.path.length - 1} moves: ${b.rule}` : "NOT noticed"}`); }
}
