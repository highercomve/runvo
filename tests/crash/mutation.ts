// Optional C1 negative controls. Load before point.ts, in the disposable child only.
import { readFileSync } from "node:fs";
import { plugin } from "bun";

const mutations: Record<string, [file: RegExp, before: string, after: string]> = {
  "launch-id": [
    /services\/src\/runs\/work\.ts$/,
    "await backend.launch(spec.value)",
    "await backend.launch({ ...spec.value, execution: crypto.randomUUID() })",
  ],
  "boot-fence": [
    /runner\/src\/start\/journal\.ts$/,
    "export function fenced(row: Entry, reason: string): Entry {",
    'export function fenced(row: Entry, reason: string): Entry { if (reason === "The runner was restarted before it could start." || reason === "The runner gave up on it before it could start.") return row;',
  ],
  "start-once": [
    /runner\/src\/start\/runner\.ts$/,
    'reached("runner.started");',
    'await Bun.sleep(300); await containers.start(id); reached("runner.started");',
  ],
  "restart-witness": [
    /runner\/src\/start\/follow\.ts$/,
    "const proven = sameWitness(row.witness, witness);",
    "const proven = true;",
  ],
  "network-cleanup": [
    /runner\/src\/networks\/index\.ts$/,
    "async function removeNetwork(network: DockerNetwork, orphan = false): Promise<boolean> {",
    "async function removeNetwork(network: DockerNetwork, orphan = false): Promise<boolean> { return true;",
  ],
  "drop-output": [/services\/src\/runs\/work\.ts$/, "output: result.value.output", 'output: ""'],
  "script-timeout": [
    /runner\/src\/start\/follow\.ts$/,
    'else if (row.seconds !== undefined && Date.now() - (row.sentAt ?? 0) > row.seconds * 1000) journal.write(fenced({ ...row, ran: true }, "timeout"));',
    "",
  ],
  "cleanup-execution": [
    /runner\/src\/start\/runner\.ts$/,
    "async cleanup(execution, _disposition, keep) {",
    "async cleanup(execution, _disposition, keep) { return null;",
  ],
  "collector-checks": [
    /runner\/src\/start\/runner\.ts$/,
    'isOver(execution) ? files.collect(execution) : refuse("unavailable", "It is still running.")',
    '({ ok: true, value: { output: "", artifacts: [] } })',
  ],
  "journal-lock": [
    /apps\/runner\/src\/index\.ts$/,
    "if (wrong) return locked(wrong);",
    "if (wrong) throw new Error(wrong);",
  ],
  "collecting-before-log": [
    /services\/src\/runs\/follow\.ts$/,
    'if (ending?.known && ending.success && !powerCut) tell({ is: "ended", attempt, ending });',
    "",
  ],
  "setup-ready-last": [
    /apps\/setup\/src\/index\.ts$/,
    'reached("setup.first_database");',
    'writeSetupState(stateDir, { id, ready: true }); reached("setup.first_database");',
  ],
  "foreign-marker": [
    /installation\/src\/index\.ts$/,
    'if (marker.id !== id) return refuse("locked", "This volume belongs to a different installation.");',
    "",
  ],
  "stderr-marker": [/runner\/src\/start\/containers\.ts$/, `; \${marker} >&2`, ""],
  "c2-siblings": [
    /core\/src\/runs\/index\.ts$/,
    "return steps.filter((entry) => set.has(entry.step));",
    "return steps;",
  ],
  "c2-retry": [/core\/src\/runs\/index\.ts$/, "attempt.tries < limit", "attempt.tries < 0"],
  "c2-condition": [
    /core\/src\/pipeline\/expr\.ts$/,
    '// Skipped, lost, or failed steps never match output field conditions (not even with `not`).\n    if (st.status !== "succeeded") {',
    "// Broken condition guard.\n    if (false) {",
  ],
  "c2-fail-fast": [/core\/src\/runs\/index\.ts$/, "if (!group?.fail_fast) return;", "return;"],
  "c2-log-lock": [
    /services\/src\/runs\/work\.ts$/,
    'if (!numbers.ok || older) await all().system.lock(numbers.ok ? "The database is older than the log." : (numbers.problems[0]?.text ?? "A log is damaged."));',
    "",
  ],
  "c2-log-gap": [
    /services\/src\/runs\/follow\.ts$/,
    "const missing = facts.logGap ?? (whole ? undefined : GAP);",
    "const missing = undefined;",
  ],
  "c2-when": [
    /core\/src\/runs\/index\.ts$/,
    "run: match.ok && match.value, saw:",
    "run: false, saw:",
  ],
  "c2-basis": [
    /core\/src\/runs\/index\.ts$/,
    'if (!stop && event.basis !== facts.basis) return refuse("changed_meanwhile", "The run changed. Check it again before choosing an action.");',
    "",
  ],
  "c2-continue": [
    /core\/src\/runs\/index\.ts$/,
    'if (event.button === "continue_anyway" && target) target.toleratedBy = event.by;',
    "",
  ],
};

const name = process.env.RUNVO_C1_MUTATION;
const mutation = name && mutations[name];

if (name === "c2-log-lock-all") {
  plugin({
    name: "c2-log-lock-all",
    setup(build) {
      for (const [filter, before] of [
        [
          /services\/src\/runs\/work\.ts$/,
          'if (!numbers.ok || older) await all().system.lock(numbers.ok ? "The database is older than the log." : (numbers.problems[0]?.text ?? "A log is damaged."));',
        ],
        [
          /services\/src\/runs\/follow\.ts$/,
          'if (!same.ok) await system().lock(same.problems[0]?.text ?? "The database and a log don\'t belong together.");',
        ],
      ] as const) {
        build.onLoad({ filter }, ({ path }) => {
          const contents = readFileSync(path, "utf8");
          if (contents.split(before).length !== 2)
            throw new Error(`C2 log mutation does not match exactly once: ${path}`);
          return { loader: "ts", contents: contents.replace(before, "") };
        });
      }
    },
  });
}

if (mutation) {
  const [filter, before, after] = mutation;
  plugin({
    name: "c1-mutation",
    setup(build) {
      build.onLoad({ filter }, ({ path }) => {
        const contents = readFileSync(path, "utf8");
        if (contents.split(before).length !== 2)
          throw new Error(`C1 mutation ${name} does not match exactly once.`);
        return { loader: "ts", contents: contents.replace(before, () => after) };
      });
    },
  });
}
