// Two steps at the same time (1 and 2), then a third that waits for both. How a launch reaches Docker is in run.model.ts; here a step just runs and ends. bun group.model.ts
import { check, type Model, type Move } from "./checker";
export type P = "ready" | "running" | "stopping" | "done" | "failed" | "unclear" | "stopped" | "continued" | "waiting";
type Step = { p: P; tries: number; held: boolean; ran: number; allowed: number; again: boolean };
export type S = { s: [Step, Step, Step]; wantStop: boolean; run: "going" | "succeeded" | "failed" | "stopped"; taps: number; wronglyStopped: boolean };
/** How the owner set up the group. mayFail: step 1 may fail; retry: how often step 1 is tried again. */
export type Setup = { failFast: boolean; mayFail: boolean; retry: number };
export const SETUPS: Setup[] = [false, true].flatMap(failFast => [false, true].flatMap(mayFail => [0, 1].map(retry => ({ failFast, mayFail, retry }))));
export const RULES = { failFastOnce: true, stopBlocksNext: true, retryNotAfterStop: true, endsOnlyWhenQuiet: true };
const busy = (p: P) => p === "running" || p === "stopping", under = (p: P) => busy(p) || p === "ready";
export function model(c: Setup, maxTaps: number, R = RULES): Model<S> {
  const passed = (x: Step, i: number) => x.p === "done" || x.p === "continued" || (x.p === "failed" && i === 0 && c.mayFail), blocks = (x: Step, i: number) => ["failed", "unclear", "stopped"].includes(x.p) && !passed(x, i);
  const step = (p: P): Step => ({ p, tries: 0, held: false, ran: 0, allowed: 1, again: false }); const start: S = { s: [{ ...step("ready"), tries: c.retry, allowed: 1 + c.retry }, step("ready"), step("waiting")], wantStop: false, run: "going", taps: 0, wronglyStopped: false };
  // Every one of these runs inside the transaction that saves a result or a tap.
  const barrier = (s: S) => { if (s.s[2].p === "waiting" && passed(s.s[0], 0) && passed(s.s[1], 1) && !s.wantStop && (!R.stopBlocksNext || (!s.s[0].held && !s.s[1].held))) s.s[2].p = "ready"; };
  const stopOne = (x: Step) => { if (x.p === "running") { x.p = "stopping"; x.allowed = x.ran; } else if (x.p === "ready") x.p = "stopped"; };
  const fastStop = (s: S, i: number) => { const o = s.s[1 - i]!; if (under(o.p) && o.p !== "stopping") { if (o.again) s.wronglyStopped = true; stopOne(o); } };
  const failed = (s: S, i: number, unclear: boolean) => { const x = s.s[i]!; if (!unclear && x.tries > 0 && !(R.retryNotAfterStop && (x.held || s.wantStop || x.p === "stopping"))) { x.tries--; x.p = "ready"; return; }
    x.p = unclear ? "unclear" : "failed"; if (i < 2) { s.s[1 - i]!.again = false; if (c.failFast && !passed(x, i)) fastStop(s, i); } };
  const again = (s: S, i: number) => { const x = s.s[i]!; Object.assign(x, { p: "ready", held: false, again: true, allowed: x.allowed + 1, tries: 0 }); s.run = "going"; };
  const buttons: [string, (s: S, i: number) => boolean, (s: S, i: number) => void, boolean][] = [
    ["Stop run", s => !s.wantStop && s.s.some(x => under(x.p)), s => { s.wantStop = true; s.s.forEach(stopOne); }, false],
    ["Stop step", (s, i) => !s.s[i]!.held && under(s.s[i]!.p) && s.s[i]!.p !== "stopping", (s, i) => { s.s[i]!.held = true; stopOne(s.s[i]!); }, true],
    ["Continue anyway", (s, i) => blocks(s.s[i]!, i) && s.s[i]!.p !== "stopped" && !s.s[i]!.held && !s.wantStop, (s, i) => { s.s[i]!.p = "continued"; s.run = "going"; if (i < 2) barrier(s); }, true],
    ["Resume run", s => s.run !== "succeeded" && !s.s.some(x => under(x.p)) && (s.wantStop || s.s.some((x, i) => blocks(x, i) || x.held)), s => { s.wantStop = false; const f = s.s.map((x, i) => blocks(x, i)); s.s.forEach((x, i) => { if (f[i]) again(s, i); x.held = false; }); s.run = "going"; barrier(s); }, false],
    ["Restart step", (s, i) => !under(s.s[i]!.p) && s.s[i]!.p !== "waiting" && !busy(s.s[2].p) && !s.wantStop, (s, i) => { again(s, i); if (i < 2 && s.s[2].p !== "waiting") { s.s[2].allowed++; s.s[2].p = "waiting"; s.s[2].held = false; } }, true]];
  const moves = (s0: S): Move<S>[] => { const out: Move<S>[] = [], move = (name: string, f: (s: S) => void) => { const s = structuredClone(s0); f(s); out.push({ name, to: s }); };
    s0.s.forEach((x, i) => { const n = i + 1;
      if (x.p === "ready" && !s0.wantStop && !x.held) move(`step ${n} starts`, s => { s.s[i]!.p = "running"; s.s[i]!.ran++; });
      if (busy(x.p)) { move(`step ${n} ends well`, s => { s.s[i]!.p = "done"; if (i < 2) barrier(s); }); move(`step ${n} fails`, s => { failed(s, i, false); if (i < 2) barrier(s); }); move(`step ${n}: the computer crashes`, s => failed(s, i, true)); }
      if (x.p === "stopping") move(`step ${n} is stopped`, s => { s.s[i]!.p = "stopped"; }); });
    if (s0.run === "going" && (R.endsOnlyWhenQuiet ? !s0.s.some(x => under(x.p)) : !s0.s.some(x => x.p === "running" || x.p === "ready"))) move("the run ends", s => { s.run = passed(s.s[2], 2) && !s.wantStop ? "succeeded" : s.s.some((x, i) => blocks(x, i) && x.p !== "stopped") ? "failed" : "stopped"; });
    if (!R.failFastOnce && c.failFast) s0.s.slice(0, 2).forEach((x, i) => { if (blocks(x, i) && x.p !== "stopped" && under(s0.s[1 - i]!.p) && s0.s[1 - i]!.p !== "stopping") move(`the app looks again: step ${i + 1} had failed`, s => fastStop(s, i)); });
    if (s0.taps < maxTaps) for (const [name, can, tap, each] of buttons) for (const i of each ? [0, 1, 2] : [0]) if (can(s0, i)) move(`OWNER: ${name}${each ? " " + (i + 1) : ""}`, s => { s.taps++; tap(s, i); });
    return out; };
  return { start, moves, never: {
    "the next step starts although one of the parallel steps hasn't passed": s => under(s.s[2].p) && s.s[2].p !== "stopping" && !(passed(s.s[0], 0) && passed(s.s[1], 1)),
    "the next step starts after a Stop on one of the parallel steps": s => ["ready", "running"].includes(s.s[2].p) && (s.s[0].held || s.s[1].held),
    "a step runs more often than the setup and your taps allow, or once more after it was told to stop": s => s.s.some(x => x.ran > x.allowed),
    "a step that you resumed is stopped again because of the old failure": s => s.wronglyStopped,
    "the run is shown as over while something still runs": s => s.run !== "going" && s.s.some(x => busy(x.p)),
    "both parallel steps have passed, but the next one is forgotten": s => s.run !== "going" && s.s[2].p === "waiting" && passed(s.s[0], 0) && passed(s.s[1], 1) && !s.wantStop && !s.s[0].held && !s.s[1].held,
    "the run is over, not successful, and no button helps": s => s.run !== "going" && s.run !== "succeeded" && s.taps < maxTaps && !buttons.some(([n, can, , each]) => n !== "Stop run" && (each ? [0, 1, 2] : [0]).some(i => can(s, i))),
    "the run hangs: it isn't over, but nothing will happen any more": s => s.run === "going" && !moves(s).some(m => !m.name.startsWith("OWNER")),
    "the run counts as successful although a step was stopped": s => s.run === "succeeded" && s.s.some(x => x.p === "stopped"),
  }, reach: { "all goes well": s => s.run === "succeeded" && s.taps === 0, "saved after a failure": s => s.run === "succeeded" && s.taps > 0 } };
}
if (import.meta.main) { let n = 0; for (const c of SETUPS) { const r = check(model(c, 3)); n += r.states; console.log(`${JSON.stringify(c)}: ${r.states}${r.broken ? " BROKEN: " + r.broken.rule + "\n   " + r.broken.path.map(p => p.name).join("\n   ") : ""}${r.notReached.length ? " not reached: " + r.notReached : ""}`); } console.log(n, "situations");
  for (const k of Object.keys(RULES) as (keyof typeof RULES)[]) { const b = SETUPS.map(c => check(model(c, 3, { ...RULES, [k]: false })).broken).find(Boolean); console.log(`without ${k}: ${b ? `noticed in ${b.path.length - 1} moves: ${b.rule}` : "NOT noticed"}`); } }
