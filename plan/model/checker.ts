// Tries EVERY order of events of a model and checks its rules in each situation. No dependencies.
export type Move<S> = { name: string; to: S };
export type Model<S> = { start: S; moves: (s: S) => Move<S>[]; never: Record<string, (s: S) => boolean>; reach?: Record<string, (s: S) => boolean> };
export type Result<S> = { states: number; broken: { rule: string; path: { name: string; state: S }[] } | null; notReached: string[]; all: Map<string, S> };
export function check<S>(m: Model<S>, limit = 5_000_000): Result<S> {
  const all = new Map<string, S>(), from = new Map<string, { key: string; name: string } | null>(), k0 = JSON.stringify(m.start), queue = [k0], open = new Set(Object.keys(m.reach ?? {}));
  all.set(k0, m.start); from.set(k0, null);
  for (let i = 0; i < queue.length; i++) { const key = queue[i]!, s = all.get(key)!;
    for (const r of open) if (m.reach![r]!(s)) open.delete(r);
    for (const [rule, bad] of Object.entries(m.never)) if (bad(s)) { const path: { name: string; state: S }[] = []; for (let k: string | undefined = key; k; ) { const f = from.get(k); path.unshift({ name: f?.name ?? "start", state: all.get(k)! }); k = f?.key; } return { states: all.size, broken: { rule, path }, notReached: [...open], all }; }
    for (const { name, to } of m.moves(s)) { const k = JSON.stringify(to); if (!all.has(k)) { all.set(k, to); from.set(k, { key, name }); queue.push(k); } }
    if (all.size > limit) throw new Error(`more than ${limit} situations`); }
  return { states: all.size, broken: null, notReached: [...open], all };
}
// Each setup, and each rule that is left out, is a process of its own, a few at a time. `order`: small setups first.
export type Job = { rule: string; setup: number; states: number; broken: string | null; path: string[]; notReached: string[] };
export async function checkAll(file: string, rules: object, order: number[], atOnce = 8): Promise<Job[]> { const out: Job[] = [];
  const run = async (rule: string, i: number) => { const p = Bun.spawn(["bun", file, rule, String(i)], { stdout: "pipe", stderr: "inherit" }), j: Job = JSON.parse(await new Response(p.stdout).text()); out.push(j); return j; };
  const work = [...[...order].reverse().map(i => () => run("", i)), ...Object.keys(rules).map(r => async () => { for (const i of order) if ((await run(r, i)).broken) return; })];
  await Promise.all(Array.from({ length: atOnce }, async () => { for (let w; (w = work.shift()); ) await w(); })); return out; }
/** Throws if a promise is broken, something can't be reached, or a left-out rule isn't noticed. Returns the number of situations. */
export function proven(name: string, all: Job[], rules: object) { const real = all.filter(a => !a.rule); for (const a of real) if (a.broken || a.notReached.length) throw new Error(`${name}: ${a.broken ?? a.notReached}`);
  for (const k of Object.keys(rules)) if (!all.some(a => a.rule === k && a.broken)) throw new Error(`${name}: missing ${k} isn't noticed`); return real.reduce((n, a) => n + a.states, 0); }
export async function main(file: string, rules: object, setups: number, make: (i: number, rule: string) => Model<any>, order = Array.from({ length: setups }, (_, i) => i)) { const [rule = "", i] = process.argv.slice(2);
  if (i) { const r = check(make(+i, rule)); console.log(JSON.stringify({ rule, setup: +i, states: r.states, broken: r.broken?.rule ?? null, path: r.broken?.path.map(p => p.name) ?? [], notReached: r.notReached })); return; }
  const all = await checkAll(file, rules, order), real = all.filter(a => !a.rule); for (const a of real) console.log(`setup ${a.setup}: ${a.states}${a.broken ? " BROKEN: " + a.broken + "\n   " + a.path.join("\n   ") : ""}${a.notReached.length ? " not reached: " + a.notReached : ""}`); console.log(real.reduce((n, a) => n + a.states, 0), "situations");
  for (const k of Object.keys(rules)) { const b = all.find(a => a.rule === k && a.broken); console.log(`without ${k}: ${b ? `noticed in ${b.path.length - 1} moves: ${b.broken}` : "NOT noticed"}`); } }
