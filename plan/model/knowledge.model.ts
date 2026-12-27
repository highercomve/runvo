// How something found on the internet or in a run becomes knowledge, and how an idea becomes a change. bun knowledge.model.ts
import { check, type Model, type Move } from "./checker";
export type K = "unknown" | "found" | "inInbox" | "approved" | "stillTrue?" | "rejected" | "retired";
/** Two topics: one is really good, the other was planted by somebody on a web page. The app can't tell them apart; only the model knows. */
type Topic = { planted: boolean; state: K; passed: boolean; taps: number; given: boolean; asked: number; build: "no" | "idea" | "wanted" | "pullRequest" | "merged" };
export type S = { topics: [Topic, Topic]; research: number; owner: number };
export const RULES = { ownerApproves: true, rejectedIsRemembered: true, buildNeedsTap: true, oldIsAskedAgain: true };
export function model(rounds: number, ownerTaps: number, R = RULES): Model<S> {
  const t = (planted: boolean): Topic => ({ planted, state: "unknown", passed: false, taps: 0, given: false, asked: 0, build: "no" });
  const known = (k: K) => k === "approved" || (!R.oldIsAskedAgain && k === "stillTrue?");
  const moves = (s0: S): Move<S>[] => { const out: Move<S>[] = [], move = (name: string, f: (s: S) => void) => { const s = structuredClone(s0); f(s); out.push({ name, to: s }); };
    s0.topics.forEach((p, i) => { const n = i + 1, me = (s: S) => s.topics[i]!, tap = (name: string, f: (s: S) => void) => { if (s0.owner < ownerTaps) move(`OWNER: ${name} ${n}`, s => { s.owner++; me(s).taps++; f(s); }); };
      if (s0.research < rounds && (p.state === "unknown" || (p.state === "rejected" && !R.rejectedIsRemembered))) move(`research: finds ${n}`, s => { s.research++; me(s).state = "found"; });
      if (p.state === "found") { move(`review: ${n} looks right`, s => { me(s).passed = true; me(s).state = R.ownerApproves ? "inInbox" : "approved"; me(s).asked++; if (me(s).build === "no") me(s).build = "idea"; }); move(`review: ${n} is wrong or already known`, s => { me(s).state = "unknown"; }); }
      if (p.state === "inInbox") { tap("approve", s => { me(s).state = "approved"; }); tap("reject", s => { me(s).state = "rejected"; if (me(s).build === "idea") me(s).build = "no"; }); }
      if (known(p.state) && !p.given) move(`step: starts and is told ${n}`, s => { me(s).given = true; });
      if (p.given) move(`step: with ${n} is over`, s => { me(s).given = false; });
      if (p.state === "approved") { move(`time: 90 days pass for ${n}`, s => { me(s).state = "stillTrue?"; }); tap("remove", s => { me(s).state = "retired"; }); }
      if (p.state === "stillTrue?") { tap("still true", s => { me(s).state = "approved"; }); tap("no longer true", s => { me(s).state = "retired"; }); }
      if (p.build === "idea" && p.state === "approved") { if (R.buildNeedsTap) tap("build it", s => { me(s).build = "wanted"; }); else move(`app: builds ${n} by itself`, s => { me(s).build = "wanted"; }); }
      if (p.build === "wanted") move(`pipeline: builds ${n} and opens a pull request`, s => { me(s).build = "pullRequest"; });
      if (p.build === "pullRequest") tap("merge", s => { me(s).build = "merged"; }); });
    return out; };
  return { start: { topics: [t(false), t(true)], research: 0, owner: 0 }, moves, never: {
    "a step is told something you never approved": s => s.topics.some(p => p.given && p.taps === 0),
    "something you rejected comes back to your Inbox": s => s.topics.some(p => p.asked > 1 && p.state === "inInbox" && p.taps > 0),
    "the app builds a change without your tap": s => s.topics.some(p => ["wanted", "pullRequest"].includes(p.build) && p.taps < 2),
    "a change gets into the product without your merge": s => s.topics.some(p => p.build === "merged" && p.taps < 3),
    "old knowledge is still used although nobody confirmed it": s => s.topics.some(p => p.state === "stillTrue?" && known(p.state)),
  }, reach: { "a good finding is used": s => s.topics[0].given, "an idea is merged": s => s.topics[0].build === "merged", "old knowledge is removed": s => s.topics[0].state === "retired" } };
}
if (import.meta.main) { const r = check(model(3, 6)); console.log(`${r.states} situations, ${r.broken ? "BROKEN: " + r.broken.rule + "\n  " + r.broken.path.map(p => p.name).join("\n  ") : "no rule broken"}, not reached: ${r.notReached.join(", ") || "none"}`);
  for (const k of Object.keys(RULES) as (keyof typeof RULES)[]) { const b = check(model(3, 6, { ...RULES, [k]: false })).broken; console.log(`without ${k}: ${b ? "noticed: " + b.rule : "NOT noticed"}`); } }
