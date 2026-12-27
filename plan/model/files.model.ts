// The end of a script step: its log, its files, its result, and the step after it. With Stop, Restart, Resume, a full disk, crashes of the app and power cuts at every moment. bun files.model.ts
import { main, type Model, type Move } from "./checker";
export type P = "preparing" | "running" | "publishing" | "takingBack" | "restarting" | "ok" | "failed" | "stopped" | "lost";
// A folder. `at`: where it is now; `safe`: where it would be after a power cut. `whole`: "mem" = complete, but not surely on disk yet.
type Dir = { at: "copy" | "gen" | "gone"; safe: "copy" | "gen"; whole: "no" | "mem" | "disk"; pin: boolean };
type C = "none" | "runs" | "ok" | "bad" | "killed" | "vanished";
export type S = {
  p: P; dir: number; canResume: boolean; held: boolean; stop: boolean; want: boolean; tries: number; next: "none" | "due" | "runs" | "ending" | "done" | "lost"; ran: number; allowed: number; // the next step: how often it began, and how often it may
  c: C; exit: "" | "ok" | "bad" | "killed"; exitSafe: boolean; signal: boolean; // container; what the runner wrote into its journal
  log: { docker: number; file: number; safe: number; pos: number; note: boolean }; mem: { wrote: boolean; folders: boolean }; // docker: lines Docker has; file: lines in ours; safe: of those, surely on disk; pos: the position in the database
  d: Dir[]; n: { taps: number; power: number; crash: number; full: number; bad: number }; g: { why: string; torn: boolean; before: boolean };
};
export type Setup = { retry: number; taps: number; power: number; crash: number };
export const SETUPS: Setup[] = [{ retry: 0, taps: 2, power: 1, crash: 1 }, { retry: 1, taps: 1, power: 1, crash: 1 }, { retry: 0, taps: 1, power: 2, crash: 1 }, { retry: 0, taps: 3, power: 0, crash: 1 }];
export const RULES = { filesSafeBeforeResult: true, resultNeedsSafeFiles: true, repeatSyncAfterCrash: true, cutLogAfterCrash: true, logSafeBeforePosition: true, restartWaitsForPublish: true, keepWhileRead: true, retryDecidedAtOnce: true, looksBeforeStopping: true, syncBeforeResume: true, cancelHoldsNext: true, nextIsUnclear: true };
const LINES = 2, quiet = (c: C) => c !== "runs";
export function model(cfg: Setup, R = RULES): Model<S> {
  const fresh = (s: S) => { s.d.push({ at: "copy", safe: "copy", whole: "no", pin: true }); s.dir = s.d.length - 1; begin(s); };
  const begin = (s: S) => { s.p = "preparing"; s.canResume = false; s.c = "none"; s.exit = ""; s.exitSafe = s.signal = s.stop = false; s.log = { docker: 0, file: 0, safe: 0, pos: 0, note: false }; s.mem = { wrote: false, folders: false }; s.g = { why: "", torn: false, before: false }; };
  const start = { p: "preparing", dir: -1, canResume: false, held: false, stop: false, want: false, tries: cfg.retry, next: "none", ran: 0, allowed: 1, c: "none", exit: "", exitSafe: false, signal: false, log: {}, mem: {}, d: [], n: { taps: 0, power: 0, crash: 0, full: 0, bad: 0 }, g: { why: "", torn: false, before: false } } as unknown as S; fresh(start);
  const D = (s: S) => s.d[s.dir]!;
  // The transaction that ends an attempt badly also decides about the next try.
  const fail = (s: S, p: "failed" | "lost" | "stopped", why: string) => { s.g.why = why; if (p === "failed" && s.tries > 0 && !s.held && !s.want && R.retryDecidedAtOnce) { s.tries--; D(s).pin = false; fresh(s); return; } s.p = p; s.canResume = true; s.stop = false; };
  const moves = (s0: S): Move<S>[] => { const out: Move<S>[] = [], move = (name: string, f: (s: S) => void) => { const s = structuredClone(s0); f(s); out.push({ name, to: s }); }, { p, c, log, n } = s0, d = D(s0);
    // before it runs
    if (p === "preparing") { if (s0.held) move("app: it never started, so it is stopped", s => { s.p = "stopped"; s.canResume = true; if (D(s).whole !== "disk") { D(s).pin = false; s.dir = -1; } });
      else if (d.whole === "no") move("runner: copies the files of the step before", s => { D(s).whole = "mem"; }); else move("runner: starts the script", s => { s.p = "running"; s.c = "runs"; D(s).whole = "mem"; }); }
    if (c === "runs") for (const e of ["ok", "bad"] as const) move(`script: ends ${e === "ok" ? "well" : "with an error"}`, s => { s.c = e; });
    if (["runs", "ok", "bad", "killed"].includes(c) && log.docker < LINES && p !== "restarting") { move("docker: stores a line of the log", s => { s.log.docker++; }); if (n.full < 1) move("disk full: Docker loses a line", s => { s.n.full++; s.log.docker++; s.log.note = true; }); }
    // Stop, and which came first
    if (s0.stop && p === "running" && !s0.signal && !s0.exit) { if (c !== "runs" && R.looksBeforeStopping) move("runner: looks, and it had already ended", s => { s.exit = c as any; }); else move("runner: notes that it will stop it", s => { s.signal = true; s.g.before = c !== "runs"; }); }
    if (s0.signal && c === "runs") move("runner: kills it", s => { s.c = "killed"; });
    if (!s0.stop && p === "running" && c !== "runs" && !s0.exit && c !== "vanished") move("runner: notes how it ended", s => { s.exit = c as any; });
    // log: into the file, then the position
    if (p === "running" && !s0.mem.wrote && log.pos < log.docker) move("app: writes a line of the log", s => { s.log.file++; s.mem.wrote = true; });
    if (p === "running" && s0.mem.wrote) move("app: saves how far it has read", s => { s.log.pos++; s.mem.wrote = false; if (R.logSafeBeforePosition) s.log.safe = s.log.file; });
    const over = p === "running" && (s0.exit !== "" || (s0.signal && quiet(c)) || c === "vanished"), read = log.pos === log.docker && (log.docker === LINES || c === "vanished");
    // files, then result
    if (over && c !== "vanished" && d.whole === "mem") move("runner: brings the files safely to disk", s => { D(s).whole = "disk"; if (s.exit) s.exitSafe = true; });
    const safe = d?.whole === "disk" || !R.filesSafeBeforeResult, forResume = d?.whole === "disk" || !R.syncBeforeResume;
    if (over && read) { if (c === "vanished") move("app: nobody knows how it ended", s => fail(s, "lost", "vanished"));
      else if (s0.signal || s0.exit === "killed") { if (forResume) move("app: saves “stopped”", s => { fail(s, "stopped", s.signal ? "signal" : "none"); }); }
      else if (s0.exit === "bad") { if (forResume) move("app: saves “failed”", s => fail(s, "failed", "exit")); }
      else if (safe) move("app: notes where the files will go", s => { s.p = "publishing"; s.stop = false; }); }
    if (p === "failed" && !R.retryDecidedAtOnce && s0.tries > 0 && !s0.held) move("app: looks for steps to try again", s => { s.tries--; D(s).pin = false; fresh(s); });
    const to = p === "publishing" ? "gen" : "copy";
    if (p === "publishing" || p === "takingBack") { if (d.at !== to) move(`app: moves the files ${to === "gen" ? "to their place" : "back"}`, s => { D(s).at = to; });
      else if (!s0.mem.folders) move("app: makes the move safe", s => { D(s).safe = to; s.mem.folders = true; });
      else if (p === "publishing") move("app: saves the result, and the next step is ready", s => { s.p = "ok"; if (!s.held && !s.want) s.next = "due"; }); else move("app: saves “failed”, the files are back", s => fail(s, "failed", "artifact"));
      if (p === "publishing" && n.bad < 1) move("disk: a result file can't be written for good", s => { s.n.bad++; s.p = "takingBack"; s.mem.folders = false; }); }
    // the step after it
    if (s0.next === "due" && !s0.held && !s0.want) move("next step: starts, and reads the files", s => { s.next = "runs"; s.ran++; }); if (s0.next === "runs") move("next step: ends", s => { s.next = "done"; }); if (s0.next === "ending") move("next step: has really ended", s => { s.next = "none"; for (const [i, x] of s.d.entries()) if (i !== s.dir || s.p === "restarting") x.pin = i === s.dir && s.p === "restarting" && !quiet(s.c); });
    // Restart: first a request, then the new round, then everything old must be over
    if (s0.want && ((p !== "publishing" && p !== "takingBack") || !R.restartWaitsForPublish)) move("app: begins the new round", s => { s.want = false; if (s.ran >= s.allowed) s.allowed++; s.p = "restarting"; s.canResume = s.stop = false; if (s.next === "runs") s.next = "ending"; else if (s.next !== "ending") s.next = "none"; if (s.dir >= 0 && (s.next !== "ending" || !R.keepWhileRead)) D(s).pin = false; });
    if (p === "restarting") { if (c === "runs") move("runner: kills the old one", s => { s.c = "killed"; }); else if (s0.next !== "ending" || !R.keepWhileRead) move("app: the old round is over", s => { if (s.dir >= 0) D(s).pin = false; fresh(s); }); }
    // cleaning up
    s0.d.forEach((x, i) => { if (!x.pin && x.at !== "gone" && !(i === s0.dir && c === "runs")) move(`clean-up: deletes folder ${i + 1}`, s => { s.d[i]!.at = "gone"; }); });
    if (["failed", "stopped", "lost"].includes(p) && s0.canResume && s0.dir >= 0 && n.taps >= cfg.taps) move("time: 14 days pass", s => { s.canResume = false; D(s).pin = false; });
    // you
    if (n.taps < cfg.taps) { const tap = (name: string, f: (s: S) => void) => move(`OWNER: ${name}`, s => { s.n.taps++; f(s); });
      if (s0.want) tap("Stop", s => { s.want = false; if (["preparing", "running", "publishing", "takingBack"].includes(s.p)) { s.held = true; if (s.p === "running" && !s.exit) s.stop = true; } else if (s.p === "ok" && (s.next === "none" || s.next === "due") && R.cancelHoldsNext) s.held = true; });
      else if (!s0.held && ["preparing", "running", "publishing", "takingBack", "restarting"].includes(p)) tap("Stop", s => { s.held = true; if (s.p === "running" && !s.exit) s.stop = true; });
      if (!s0.want && p !== "restarting" && p !== "preparing") tap("Restart", s => { s.want = true; s.held = false; });
      if (["failed", "stopped", "lost"].includes(p) && s0.canResume && !s0.want) tap("Resume", s => { s.held = false; if (s.dir < 0) fresh(s); else { begin(s); if (D(s).whole === "no") D(s).whole = "disk"; /* after a power cut: as good as it is, and the owner was told */ } });
      if (p === "ok" && s0.held) tap("Resume", s => { s.held = false; if (s.next === "none") s.next = "due"; });
      if (s0.next === "lost" && !s0.want && p === "ok") tap("Restart the next step", s => { s.next = "due"; s.allowed++; }); }
    // crashes
    if (n.crash < cfg.crash) move("CRASH of the app", s => { s.n.crash++; s.mem = { wrote: false, folders: !R.repeatSyncAfterCrash && ["publishing", "takingBack"].includes(s.p) && D(s).at === (s.p === "publishing" ? "gen" : "copy") }; if (R.cutLogAfterCrash) s.log.file = Math.min(s.log.file, s.log.pos); });
    if (n.power < cfg.power) for (const kept of [true, false]) if (kept || s0.d.some(x => x.at !== "gone" && x.at !== x.safe)) move(`POWER CUT${kept ? "" : ", the last move is undone"}`, s => { s.n.power++; s.mem = { wrote: false, folders: false }; s.log.file = s.log.safe;
      const o = D(s); if (s.p === "preparing" && o.whole === "mem") o.whole = "no"; // it never started: copied again
      for (const x of s.d) { if (x.at !== "gone") { if (kept) x.safe = x.at as any; else x.at = x.safe; } if (x.whole === "mem") x.whole = "no"; }
      if (s.p === "running") { if (s.log.pos < LINES) { s.log.note = true; if (R.logSafeBeforePosition) s.log = { docker: LINES, file: LINES, safe: LINES, pos: LINES, note: true }; else s.log.docker = s.log.pos = LINES; } // what Docker held may be gone: noted, and nothing more is read
        // What the runner had noted counts only if the files were safe as well.
        if (!(s.exit && (s.exitSafe || !R.resultNeedsSafeFiles))) { s.c = "vanished"; s.exit = ""; s.signal = false; } else if (o.whole === "no") { o.whole = "mem"; s.g.torn = true; } }
      else if (s.c === "runs") s.c = "vanished"; if (s.next === "runs") s.next = R.nextIsUnclear ? "lost" : "due"; });
    return out; };
  const end = (s: S) => ["ok", "failed", "stopped", "lost"].includes(s.p), D0 = (s: S) => s.d[s.dir];
  return { start, moves, never: {
    "the next step gets files that are missing or incomplete": s => (s.next === "runs" || s.next === "ending") && !s.d.some(x => x.at === "gen" && x.whole === "disk"),
    "a step counts as done, but its files are missing or incomplete": s => s.p === "ok" && (D0(s)!.at !== "gen" || D0(s)!.whole !== "disk" || s.g.torn),
    "Resume is offered, but the files to go on with are missing or incomplete": s => ["failed", "stopped"].includes(s.p) && s.canResume && s.dir >= 0 && (D0(s)!.at !== "copy" || D0(s)!.whole === "no"),
    "a line of the log is there twice": s => s.log.file > s.log.pos + +s.mem.wrote,
    "a line of the log is missing without a note": s => s.log.file < s.log.pos && !s.log.note,
    "a finished script counts as failed only because its log has a gap": s => s.p === "failed" && s.c === "ok" && s.g.why !== "artifact",
    "a script that had ended before your Stop arrived counts as stopped": s => s.p === "stopped" && s.g.before,
    "the next step starts after your Stop": s => s.held && s.next === "runs",
    "the next step begins more often than you allowed": s => s.ran > s.allowed,
    "a try that you allowed is forgotten": s => s.p === "failed" && s.tries > 0 && !s.held && !s.want && s.n.taps === 0,
    "a new round begins while files are being moved": s => s.p === "restarting" && s.dir >= 0 && D0(s)!.at !== "gone" && D0(s)!.at !== D0(s)!.safe,
    "the step after it is forgotten": s => s.p === "ok" && s.next === "none" && !s.held && !s.want,
    "it hangs: nothing will happen any more, and it isn't over": s => !end(s) && !moves(s).some(m => !/^(OWNER|CRASH|POWER|clean|time|disk)/.test(m.name)),
  }, reach: { "it ends well, and the next step too": s => s.p === "ok" && s.next === "done", ...(cfg.power ? { "nobody knows how it ended": (s: S) => s.p === "lost" } : {}), ...(cfg.taps ? { "stopped before it had files": (s: S) => s.p === "stopped" && s.dir < 0 } : {}) } };
}
if (import.meta.main) await main(import.meta.path, RULES, SETUPS.length, (i, rule) => model(SETUPS[i]!, rule ? { ...RULES, [rule]: false } : RULES), [2, 1, 0, 3]);
