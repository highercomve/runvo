// One agent step: questions, permissions, work limit, waiting without a container, Stop, crashes, repeated messages. bun agent.model.ts
import { main, type Model, type Move } from "./checker";
type Cmd = { id: number; kind: "message" | "checkpoint" | "finish"; items: string[]; old: boolean };
type Wire = Cmd | { id: number; kind: "decision"; yes: boolean };
export type St = "live" | "done" | "stopped" | "failed" | "lost";
export type S = {
  // What the app has in its database. Items: P = first prompt, 1 and 2 = your answers, C = "Continue.", W = "Continue. What you allowed may have run: check first.", Q = "What you had asked was closed without an answer. Ask again if you still need it."
  v: { st: St; box: boolean; turn: boolean; open: string[]; due: string[]; given: string[]; doubt: string[]; cmd: Cmd | null; perm: { id: number; dec: "" | "yes" | "no" } | null; limit: boolean; end: "" | "stopped" | "failed"; finished: boolean; warn: boolean; closed: boolean };
  // What is true in the container. The shim writes `news` to disk; the app reads it in order.
  box: { up: boolean; turn: boolean; hand: string[] | null; perm: { id: number; at: "open" | "yes" | "ran" } | null; calls: number; made: number; seen: number[] };
  news: string[]; wire: Wire[];
  // What nobody in the app can see; only the rules look at it.
  g: { got: Record<string, number>; again: string[]; without: string[]; yes: number[]; answered: string[]; closed: boolean; cut: boolean; unsaid: boolean; bad: string };
  n: { cmd: number; q: number; perm: number; crash: number; taps: number; self: number; copy: number; };
};
export type Setup = { questions: number; perms: number; limit: boolean; crashes: number; taps: number; self: number; copies: number; expire: boolean };
export const SETUPS: Setup[] = [
  { questions: 2, perms: 0, limit: false, crashes: 2, taps: 2, self: 1, copies: 1, expire: true },
  { questions: 0, perms: 2, limit: false, crashes: 2, taps: 2, self: 0, copies: 1, expire: true },
  { questions: 1, perms: 0, limit: true, crashes: 1, taps: 2, self: 1, copies: 1, expire: false },
  { questions: 1, perms: 1, limit: true, crashes: 1, taps: 2, self: 0, copies: 1, expire: false },
];
export const RULES = { noteBeforeGiving: true, sameIdOnlyOnce: true, neverCloseDuringTurn: true, openQuestionBlocksEnd: true, askYouAfterACut: true, yesHasItsId: true, pauseOnlyAfterResults: true, warnAboutYourYes: true, noOldFinish: true, keepWarningUntilHeard: true, sayWhatWasClosed: true };
const isAnswer = (x: string) => x === "1" || x === "2";
export function model(c: Setup, R = RULES): Model<S> {
  const box0 = (): S["box"] => ({ up: false, turn: false, hand: null, perm: null, calls: 0, made: 0, seen: [] });
  const start: S = { v: { st: "live", box: false, turn: false, open: [], due: ["P"], given: [], doubt: [], cmd: null, perm: null, limit: false, end: "", finished: false, warn: false, closed: false }, box: box0(), news: [], wire: [], g: { got: {}, again: [], without: [], yes: [], answered: [], closed: false, cut: false, unsaid: false, bad: "" }, n: { cmd: 0, q: 0, perm: 0, crash: 0, taps: 0, self: 0, copy: 0 } };
  const send = (s: S, kind: Cmd["kind"], items: string[] = []) => { const cmd = { id: ++s.n.cmd, kind, items, old: s.news.includes("self") }; s.v.cmd = cmd; if (s.box.up) s.wire.push(cmd); }; // it is addressed to one container; if that is gone, it reaches nobody
  // The state table: after every event, in the same transaction, the app works out what comes next.
  const calc = (s: S) => { const v = s.v; if (v.st !== "live") return;
    if (v.end) { if (v.box) return; v.st = v.end; if (v.open.length) v.closed = s.g.closed = true; v.open = []; v.limit = false; return; }
    if (!v.box || v.turn || v.cmd || v.limit) return;
    if (v.open.length && R.openQuestionBlocksEnd) return;
    if (v.due.length) send(s, "message", [...v.due]); else send(s, "finish"); };
  const give = (s: S, items: string[]) => { for (const i of items) { s.g.got[i] = (s.g.got[i] ?? 0) + 1; if (isAnswer(i) && s.g.got[i]! > 1 + s.g.again.filter(x => x === i).length) s.g.bad ||= "twice"; }
    if (s.g.cut) s.g.bad ||= "cut"; if (s.g.unsaid && !items.includes("W")) s.g.bad ||= "unsaid"; if (items.includes("W")) s.g.unsaid = false; if (items.includes("Q")) s.g.closed = false; };
  const read = (s: S) => { const v = s.v, [what, arg] = s.news.shift()!.split(" ") as [string, string];
    if (what === "handed") { v.turn = true; v.given = v.cmd?.items ?? []; v.due = v.due.filter(x => !v.given.includes(x)); v.cmd = null; }
    if (what === "self") v.turn = true;
    if (what === "refused") v.cmd = null;
    if (what === "asked") v.open.push(arg);
    if (what === "end") { v.turn = false; v.given = []; }
    if (what === "paused") { v.turn = false; v.given = []; v.limit = true; }
    if (what === "wants") v.perm = { id: +arg, dec: "" };
    if (what === "settled") v.perm = null;
    if (what === "finished") v.finished = true;
    if (what === "gone") { v.box = false; v.cmd = null; const allowed = v.perm?.dec === "yes"; if (v.perm && !allowed) v.closed = s.g.closed = true; if (R.yesHasItsId || !allowed) v.perm = null; if (allowed) v.warn = true;
      const complete = !v.turn && !v.open.length && !v.due.length && !v.limit;
      if (v.finished || (v.end && complete)) { v.st = "done"; v.end = ""; }
      else if (v.turn) { if (v.given.includes("Q")) v.closed = true; if (v.given.includes("W") && R.keepWarningUntilHeard) v.warn = true; if (R.askYouAfterACut || v.end) { v.doubt = v.given.filter(isAnswer); if (!v.end) v.st = "lost"; } else v.due = [...v.given, ...v.due]; v.given = []; v.turn = false; } }
    calc(s); };
  const die = (s: S) => { if (s.box.turn) s.g.cut = true; s.box = box0(); s.wire = []; s.news.push("gone"); };
  const arrive = (s: S, w: Wire) => { const b = s.box;
    if (w.kind === "decision") { if (!b.perm || b.perm.at !== "open" || (R.yesHasItsId && b.perm.id !== w.id)) return;
      if (w.yes) { if (!s.g.yes.includes(b.perm.id)) s.g.bad ||= "oldyes"; b.perm.at = "yes"; } else { b.perm = null; s.news.push("settled"); } return; }
    if (R.sameIdOnlyOnce && b.seen.includes(w.id)) return; b.seen.push(w.id);
    // a finish or checkpoint also names the last turn the app knew of; if there was another one since, it is refused
    if ((b.turn && (R.neverCloseDuringTurn || w.kind === "message")) || (w.old && w.kind !== "message" && !b.turn && R.noOldFinish)) { s.news.push("refused"); return; }
    if (w.kind === "message") { b.turn = true; b.hand = w.items; if (R.noteBeforeGiving) s.news.push("handed"); else give(s, w.items); return; }
    if (b.turn) s.g.bad ||= "closed"; if (w.kind === "finish") s.news.push("finished"); s.box = box0(); s.wire = []; s.news.push("gone"); };
  const moves = (s0: S): Move<S>[] => { const out: Move<S>[] = [], move = (name: string, f: (s: S) => void) => { const s = structuredClone(s0); f(s); out.push({ name, to: s }); };
    const { v, box: b, n } = s0;
    // the app
    if (s0.news.length) move(`app: reads "${s0.news[0]}"`, read);
    else if (v.st === "live" && !v.end && !v.box && !(v.open.length && R.openQuestionBlocksEnd) && !v.limit) move("app: starts a container", s => { s.v.box = true; s.box.up = true; calc(s); });
    if (v.st === "live" && !v.end && v.box && !v.turn && !v.cmd && (v.open.length || v.limit)) move("time: the container waited long enough", s => send(s, "checkpoint"));
    if (c.expire && v.st === "live" && !v.end && v.open[0]) move(`time: nobody answered ${v.open[0]}`, s => { s.v.end = "failed"; calc(s); });
    if (v.end && b.up) move("runner: ends the container", die);
    // messages on their way to the shim
    s0.wire.forEach((w, i) => { const what = `${w.kind}${"items" in w && w.items.length ? " " + w.items.join("+") : ""}`;
      move(`shim: gets ${what}`, s => { s.wire.splice(i, 1); arrive(s, w); });
      if (n.copy < c.copies) move(`shim: gets ${what}, a copy is still on its way`, s => { s.n.copy++; arrive(s, w); if (s.box.up && !s.wire.some(x => x.id === w.id && x.kind === w.kind)) s.wire.push(w); }); });
    // the agent
    if (b.up && b.hand) move(R.noteBeforeGiving ? "shim: gives it to the agent" : "shim: notes that it gave it", s => { if (R.noteBeforeGiving) give(s, s.box.hand!); else s.news.push("handed"); s.box.hand = null; });
    if (b.up && !b.turn && n.self < c.self && b.seen.length) move("agent: starts to work by itself", s => { s.n.self++; s.box.turn = true; for (const w of s.wire) if ("old" in w) w.old = true; if (s.v.cmd) s.v.cmd.old = true; s.news.push("self"); });
    if (b.up && b.turn && !b.hand) { const over = c.limit && b.made >= 1;
      if (!b.perm) { if (n.q < c.questions) move(`agent: asks question ${n.q + 1}`, s => { s.news.push(`asked ${++s.n.q}`); });
        if (n.perm < c.perms) move("agent: asks for permission", s => { s.box.perm = { id: ++s.n.perm, at: "open" }; s.news.push(`wants ${s.n.perm}`); });
        if (c.limit && b.made < 2) move("agent: starts a command", s => { s.box.calls++; s.box.made++; });
        if (!b.calls) move("agent: ends its turn", s => { s.box.turn = false; s.news.push("end"); });
        if (over && (!b.calls || !R.pauseOnlyAfterResults)) move("shim: work limit, pauses the agent", s => { if (s.box.calls) s.g.cut = true; s.box.turn = false; s.box.calls = s.box.made = 0; s.news.push("paused"); });
        if (over && b.calls && b.made > 1) move("shim: work limit, but the agent never pauses", die); }
      if (b.calls) move("agent: a command ends", s => { s.box.calls--; });
      if (b.perm?.at === "yes") move("agent: does what you allowed", s => { s.box.perm!.at = "ran"; s.g.unsaid = true; });
      if (b.perm?.at === "ran") move("agent: that is done", s => { s.box.perm = null; s.g.unsaid = false; s.news.push("settled"); }); }
    // you. Answers aren't counted as taps: their number is limited by the questions
    if (["live", "lost"].includes(v.st) && !v.end) for (const q of v.open) move(`OWNER: answers ${q}`, s => { s.v.open = s.v.open.filter(x => x !== q); s.v.due.push(q); s.g.answered.push(q); calc(s); });
    if (v.st === "live" && !v.end && v.perm && !v.perm.dec) for (const yes of [true, false]) move(`OWNER: ${yes ? "allows" : "refuses"} it`, s => { s.v.perm!.dec = yes ? "yes" : "no"; if (yes) s.g.yes.push(s.v.perm!.id); if (b.up) s.wire.push({ id: s.v.perm!.id, kind: "decision", yes }); });
    if (!R.yesHasItsId && v.perm?.dec && b.up && b.perm?.at === "open" && !s0.wire.some(w => w.kind === "decision")) move("app: sends the decision again", s => { s.wire.push({ id: 0, kind: "decision", yes: s.v.perm!.dec === "yes" }); });
    if (n.taps < c.taps) { const tap = (name: string, f: (s: S) => void) => move(`OWNER: ${name}`, s => { s.n.taps++; f(s); calc(s); });
      if (v.st === "live" && !v.end) tap("Stop", s => { s.v.end = "stopped"; });
      if (v.st === "live" && !v.end && v.limit) tap("Go on", s => { s.v.limit = false; s.v.due.push("C"); });
      const resume = (s: S, again: boolean) => { const w = s.v; if (w.due.includes("W")) w.warn = true; if (w.due.includes("Q")) w.closed = true; if (again) { s.g.again.push(...w.doubt); w.due = [...w.doubt, ...w.due]; } else s.g.without.push(...w.doubt); w.due = [...w.due.filter(x => isAnswer(x) || x === "P"), w.warn && R.warnAboutYourYes ? "W" : "C", ...(w.closed && R.sayWhatWasClosed ? ["Q"] : [])]; w.doubt = []; w.warn = w.closed = false; w.st = "live"; w.end = ""; w.limit = false; s.g.cut = false; };
      if (["lost", "stopped", "failed"].includes(v.st)) { if (v.doubt.length) { tap("Resume, send the answer again", s => resume(s, true)); tap("Resume without it", s => resume(s, false)); } else tap("Resume", s => resume(s, false)); } }
    if (b.up && n.crash < c.crashes) move("CRASH of the container", s => { s.n.crash++; die(s); });
    return out; };
  const stuck = (s: S) => s.v.st === "live" && !s.v.open.length && !(s.v.perm && !s.v.perm.dec) && !s.v.limit && !moves(s).some(m => !/^(OWNER|CRASH)/.test(m.name));
  const bad = (k: string) => (s: S) => s.g.bad === k;
  return { start, moves, never: {
    "the agent gets the same answer twice, unless you chose “send again”": bad("twice"),
    "a step ends well while one of its questions is still open": s => s.v.st === "done" && s.v.open.length > 0,
    "a step ends well although the agent never got an answer you gave": s => s.v.st === "done" && s.g.answered.some(q => !s.g.got[q] && !s.g.without.includes(q)),
    "a step ends well after its question was closed, and the agent was never told": s => s.v.st === "done" && s.g.closed,
    "the container is closed while the agent works, without a Stop": bad("closed"),
    "the agent goes on by itself after it was cut off in the middle of something": bad("cut"),
    "an old “Allow” is used for a new request": bad("oldyes"),
    "the agent goes on without being told that something you allowed may already have run": bad("unsaid"),
    "the page says that the step is over while its agent still runs": s => s.v.st !== "live" && s.box.up,
    "the step hangs, and nothing on the page tells you what it waits for": stuck,
  }, reach: { "it ends well": s => s.v.st === "done", "it waits without a container": s => s.v.st === "live" && !s.v.box && s.v.open.length + +s.v.limit > 0 || (c.perms > 0 && !c.limit), "it is unclear": s => s.v.st === "lost" } };
}
if (import.meta.main) await main(import.meta.path, RULES, SETUPS.length, (i, rule) => model(SETUPS[i]!, rule ? { ...RULES, [rule]: false } : RULES), [1, 3, 0, 2]);
