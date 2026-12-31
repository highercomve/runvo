// How M1a is split between agents: the one list.   bun tasks.ts          checks the split and builds ../build.html
//                                                  bun tasks.ts brief R4  prints the brief for that
// agent
import { readFileSync, writeFileSync } from "node:fs";
import { PACKAGES } from "../interfaces/layers";
type Who = "lead" | "sol" | "opus" | "sonnet" | "gemini";

export const MODELS: Record<Who, { label: string; target?: object }> = {
  lead: { label: "Lead (this chat)" },
  sol: {
    label: "Codex Sol",
    target: {
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
      options: { reasoningEffort: "medium" },
    },
  },
  opus: {
    label: "Claude Opus",
    target: {
      providerInstanceId: "claudeAgent",
      model: "claude-opus-5-6",
      options: { effort: "medium" },
    },
  },
  sonnet: {
    label: "Claude Sonnet",
    target: {
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-5-6",
      options: { effort: "medium" },
    },
  },
  gemini: {
    label: "Gemini Helium",
    target: {
      providerInstanceId: "antigravity",
      model: "gemini-helium",
      options: { thought_level: "medium" },
    },
  },
};

type Task = {
  title: string;
  part: 1 | 2;
  who: Who;
  review?: Who;
  needs: string[];
  owns: string[];
  modules?: string[];
  rows?: number[];
  docker?: true;
  read: string[];
  build: string[];
  done: string[];
};

export const TASKS: Record<string, Task> = {
  B0: {
    title: "Foundation",
    part: 1,
    who: "lead",
    needs: [],
    owns: [
      "package.json",
      "tsconfig.json",
      "biome.json",
      "AGENTS.md",
      "packages/core/src/types/base.ts",
      "packages/api",
      "packages/protocol",
      "packages/ports",
      "tests/fakes",
      "tests/layers",
    ],
    modules: ["Operations", "LiveEvent", "RunnerRequests", "Clock", "Tables"],
    read: ["plan/LAYERS.md", "plan/interfaces"],
    build: [
      "The repository, all packages as empty shells, all dependencies, `bun run check` (types, lint, layers)",
      "The interfaces moved into the packages, data types as Zod schemas",
      "Interfaces that are still missing: the row type of every table, the proxy's rules, installation id and markers, the log store with its position, the disk guard",
      "A fake for every port and for the client, so that each task can be tested alone",
      "AGENTS.md with the rules every agent follows",
    ],
    done: [
      "`bun run check` passes on the empty shells",
      "A test fails when a package imports something it may not",
    ],
  },
  R1: {
    title: "Pipeline text",
    part: 1,
    who: "gemini",
    review: "sonnet",
    needs: ["B0"],
    owns: ["packages/core/src/pipeline"],
    modules: ["PipelineText", "PolicyRules"],
    read: ["plan/PLAN.md sections 4.1 and 4.5"],
    build: [
      "Read, write and compile the YAML, with groups and conditions already in it",
      "Looking up `${{ }}` values and `when`",
      "Error messages with step, field and line",
    ],
    done: [
      "Every rule of 4.1 and 4.5 has a test that accepts and one that refuses",
      "Writing and reading again gives the same pipeline (random pipelines)",
    ],
  },
  R2: {
    title: "Run rules, one step after the other",
    part: 1,
    who: "sol",
    review: "opus",
    needs: ["B0"],
    owns: ["packages/core/src/runs", "packages/core/src/types/runs.ts", "tests/models"],
    modules: ["RunRules"],
    read: [
      "packages/core/src/types/runs.ts (you may extend the events, facts and jobs here, and report how)",
      "plan/model/run.model.ts",
      "plan/model/files.model.ts",
      "plan/CONTRACTS.md sections 0, 1, 3 (script steps, tries) and 4",
      "plan/PLAN.md section 4.2",
    ],
    build: [
      "`begin`, `next` and `buttons` for script steps in a line",
      "A replay: every move of both models is done with the real functions and must give the same situation",
    ],
    done: [
      "All situations of both models are replayed without a difference",
      "Leaving out one rule on purpose makes the replay fail",
    ],
  },
  R3: {
    title: "Sign-in and access",
    part: 1,
    who: "sonnet",
    review: "sol",
    needs: ["B0"],
    owns: [
      "packages/core/src/access",
      "packages/services/src/door",
      "packages/services/src/people",
    ],
    modules: ["AccessRules", "Door", "People"],
    read: [
      "plan/PLAN.md sections 6 (the table), 9, 11.2 point 1 and 15.1",
      "packages/services/src/interfaces.ts",
    ],
    build: [
      "The access table for every action and entry",
      "The Door: sign-in, input, access, call, audit row",
      "Owner login with setup code, sessions, CSRF and Origin checks",
    ],
    done: [
      "Every action is refused for a made-up second user",
      "Setup code: expires, limited attempts, only from a local or private listener",
    ],
  },
  R4: {
    title: "Database and logs",
    part: 1,
    who: "sol",
    review: "opus",
    needs: ["B0"],
    owns: ["packages/db"],
    modules: ["Store", "Files", "LogStore"],
    read: [
      "packages/ports/src/store.ts",
      "packages/ports/src/rows.ts",
      "tests/fakes/src/store.contract.ts (your database must pass it)",
      "plan/PLAN.md sections 4.3 and 8",
      "plan/CONTRACTS.md sections 0, 6 (The databases own their space), 8 and 11.2",
    ],
    build: [
      "Tables, migrations, transactions, jobs with leases, start keys",
      "The log store: checksums, position, the number beside the log",
      "Files by id, synced to disk",
    ],
    done: [
      "Killed at random 200 times while writing: no half record, no lost job",
      "A log cut in the middle of a record is repaired",
      "Two processes can't open the same database",
    ],
  },
  R5: {
    title: "Runner: start and stop",
    part: 1,
    who: "opus",
    review: "sol",
    needs: ["B0"],
    docker: true,
    owns: ["packages/runner/src/start", "apps/runner"],
    modules: ["Journal", "Gate", "Containers", "Images"],
    rows: [4, 5, 9, 31],
    read: [
      "packages/runner/src/interfaces.ts",
      "packages/protocol/src/runner.ts (also how requests travel)",
      "plan/CONTRACTS.md sections 1 and 6",
      "m0/runner.ts",
      "m0/kill.ts",
      "m0/RESULTS.md",
    ],
    build: [
      "The journal and the one queue for starts and stops",
      "Docker's API, the fixed container template, approved images",
      "The runner's socket, with the caller check",
      "Reading a script's log from Docker",
    ],
    done: [
      "200 random kills of runner and lost replies: never two starts, nothing left behind",
      "Each line of the journal table in section 1 has a test",
    ],
  },
  R6: {
    title: "Files of the steps",
    part: 1,
    who: "sol",
    review: "opus",
    needs: ["B0"],
    docker: true,
    owns: ["packages/runner/src/files", "packages/runner/src/disk"],
    modules: ["StepFiles", "Disk"],
    rows: [22, 45, 80],
    read: [
      "packages/runner/src/interfaces.ts",
      "plan/CONTRACTS.md sections 1 (Steps are hostile writers) and 4",
      "plan/model/files.model.ts",
    ],
    build: [
      "A private copy for each attempt, collector and copier",
      "Publishing: sync, rename, sync, and taking back",
    ],
    done: [
      "Links, pipes, devices and endless files are refused",
      "Killed between any two calls of publishing: the files are in exactly one place",
    ],
  },
  R7: {
    title: "Networks and proxy",
    part: 1,
    who: "sol",
    review: "opus",
    needs: ["B0"],
    docker: true,
    owns: ["packages/runner/src/networks", "apps/proxy"],
    modules: ["Networks", "ProxyRules"],
    rows: [20, 25],
    read: [
      "packages/runner/src/interfaces.ts",
      "packages/protocol/src/proxy.ts",
      "plan/CONTRACTS.md sections 1 (Networks) and 7",
      "m0/proxy.ts",
      "m0/networks.sh",
      "m0/tlscheck.ts",
      "m0/RESULTS.md",
    ],
    build: [
      "One closed network per step, journaled first",
      "The proxy: host lists, checked addresses, the name in the TLS greeting",
    ],
    done: [
      "From inside a step: host, neighbours, private addresses and a false TLS name are refused",
      "50 networks made and removed, none left",
    ],
  },
  R8: {
    title: "Client library",
    part: 1,
    who: "sonnet",
    review: "gemini",
    needs: ["B0"],
    owns: ["packages/client"],
    modules: ["Platform", "Calls", "Views", "LiveLine", "Transfers", "Session"],
    read: [
      "plan/LAYERS.md",
      "packages/client/src/interfaces.ts",
      "packages/api/src/web.ts (how requests travel)",
      "packages/api/src/inputs.ts",
      "packages/api/src/views.ts",
    ],
    build: ["All six modules, and `Platform` for the browser and for Bun"],
    done: [
      "A lost reply and a repeated tap count once",
      "After a break the live line gets exactly what it missed",
      "The same tests pass in a browser and in Bun",
    ],
  },
  R9: {
    title: "Screens and web pages",
    part: 1,
    who: "gemini",
    review: "sonnet",
    needs: ["B0"],
    owns: ["packages/screens", "apps/web"],
    modules: ["Device", "HomeScreen", "RunScreen", "LogScreen", "Words"],
    read: [
      "plan/LAYERS.md",
      "packages/screens/src/interfaces.ts",
      "plan/PLAN.md section 11",
      "plan/howitworks.html",
      "plan/plan.css",
    ],
    build: [
      "Sign-in, projects, a pipeline as YAML with its errors, start with inputs, the run page with log and buttons",
      "Phone first, light and dark",
    ],
    done: [
      "Works against the fake client, with keyboard and at 390 px",
      "A button that runs later steps again names them before it is pressed",
    ],
  },
  R10: {
    title: "Engine",
    part: 1,
    who: "opus",
    review: "sol",
    needs: ["R2", "R4"],
    owns: ["packages/services/src/runs", "packages/services/src/starts", "packages/backend"],
    modules: ["Runs", "Starts", "Backend"],
    rows: [3, 6, 7, 8, 13, 14, 17, 18, 21, 34, 38, 40, 42, 43, 52, 81, 86, 89],
    read: [
      "plan/CONTRACTS.md sections 0, 1, 3 (script steps, tries, time limits), 4 and 8",
      "plan/PLAN.md sections 4.2 and 4.3",
      "packages/services/src/interfaces.ts",
    ],
    build: [
      "Starts from a page, jobs, reconciling after a crash, collecting, publishing, the next step",
      "The connection to the runner",
    ],
    done: [
      "Killed after every single transaction with a fake runner: the run ends as the model says",
      "No Docker word in the engine or the database",
    ],
  },
  R11: {
    title: "Server",
    part: 1,
    who: "sonnet",
    review: "sol",
    needs: ["R1", "R3", "R4"],
    owns: [
      "packages/services/src/projects",
      "packages/services/src/pipelines",
      "packages/services/src/system",
      "packages/services/src/live",
      "apps/server",
    ],
    modules: ["Projects", "Pipelines", "System", "Live"],
    read: [
      "plan/PLAN.md sections 3, 8 and 9",
      "packages/services/src/interfaces.ts",
      "packages/api/src/web.ts (how requests travel)",
      "packages/api/src/views.ts",
    ],
    build: [
      "Projects, pipelines with versions, status, settings",
      "The web layer: `POST /api/<action>`, the live line, downloads, separate listeners",
    ],
    done: [
      "Every M1a action answers over HTTP; the others say that they aren't there yet",
      "A client that was away gets what it missed",
    ],
  },
  R12: {
    title: "Setup and Docker images",
    part: 1,
    who: "gemini",
    review: "opus",
    needs: ["B0"],
    docker: true,
    owns: ["docker", "setup", "start", "apps/setup", "packages/installation", "README.md"],
    modules: ["Installation"],
    rows: [36, 39, 84, 85],
    read: [
      "packages/protocol/src/installation.ts",
      "plan/PLAN.md section 10",
      "plan/CONTRACTS.md section 1 (Installation id)",
      "plan/README-NOTES.md",
      "m0/tailscale.sh",
    ],
    build: [
      "Images for development and production, the compose files",
      "`./setup` with installation id and markers, `./start`",
      "The private Tailscale address",
    ],
    done: [
      "Setup can be killed at any point and goes on",
      "A second installation on the same Docker changes nothing of the first",
      "README steps followed once from an empty folder",
    ],
  },
  C1: {
    title: "Crash tests, part 1",
    part: 1,
    who: "sol",
    review: "opus",
    needs: ["R2", "R4", "R5"],
    docker: true,
    owns: ["tests/crash"],
    read: ["plan/TESTS.md section 1", "plan/CONTRACTS.md sections 1, 3, 4 and 8"],
    build: [
      "A harness that kills server, runner or proxy at a named point and starts them again",
      "One test for each row of part 1, written from the plan and not from the code",
    ],
    done: ["Each test is seen failing once, with its rule switched off"],
  },
  J1: {
    title: "Join part 1",
    part: 1,
    who: "lead",
    needs: ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10", "R11", "R12", "C1"],
    owns: ["*"],
    read: [],
    build: [
      "Everything together with real Docker, faults fixed, one review of the whole by two other models",
    ],
    done: [
      "A pipeline of script steps is written, started, stopped, resumed and restarted in the browser, also from the phone",
      "All rows of part 1 pass",
    ],
  },
  P1: {
    title: "Parallel steps and conditions, rules",
    part: 2,
    who: "gemini",
    review: "sol",
    needs: ["J1"],
    owns: [
      "packages/core/src/runs",
      "packages/core/src/queue",
      "packages/core/src/types/runs.ts",
      "tests/models",
    ],
    modules: ["QueueRules"],
    rows: [51, 65, 71, 88],
    read: [
      "plan/model/group.model.ts",
      "plan/model/queue.model.ts",
      "plan/PLAN.md sections 4.2 and 4.5",
      "plan/CONTRACTS.md section 4",
    ],
    build: [
      'Groups, `fail_fast`, `retry`, `continue_on_error`, `when`, "Continue anyway"',
      "The waiting line of a concurrency key",
    ],
    done: ["Both models are replayed without a difference"],
  },
  P2: {
    title: "Parallel steps and waiting line, engine",
    part: 2,
    who: "gemini",
    review: "opus",
    needs: ["P1"],
    owns: ["packages/services/src/runs", "packages/services/src/queue"],
    rows: [44, 66],
    read: ["plan/CONTRACTS.md section 4", "plan/PLAN.md sections 4.1 and 4.4"],
    build: [
      "Several steps at once with limits, files of siblings, `publish`",
      "`concurrency`: replace, queue, skip",
    ],
    done: ["Killed after every transaction, with groups: ends as the model says"],
  },
  P3: {
    title: "Checkout and trust",
    part: 2,
    who: "gemini",
    review: "sol",
    needs: ["J1"],
    docker: true,
    owns: [
      "packages/core/src/trust",
      "packages/services/src/starts",
      "packages/runner/src/checkout",
    ],
    modules: ["TrustRules"],
    read: ["plan/PLAN.md section 7 (Trust)", "plan/CONTRACTS.md section 4 (Checkout)"],
    build: [
      "Public repositories at an exact commit, in their own container",
      "The trust rules; what can't be proven is refused",
    ],
    done: [
      "A commit of a fork is refused",
      "No redirect to another host, no credentials left behind",
    ],
  },
  P4: {
    title: "Clean-up, full disk and the lock",
    part: 2,
    who: "gemini",
    review: "opus",
    needs: ["J1"],
    docker: true,
    owns: [
      "packages/services/src/system",
      "packages/services/src/retention",
      "packages/runner/src/files",
      "packages/runner/src/disk",
    ],
    rows: [16, 19, 26, 33, 56, 61, 62],
    read: [
      "plan/CONTRACTS.md sections 1 (Clean-up), 4 (Pins, Retention), 6 (Disk) and 11.2",
      "m0/diskfull.ts",
      "m0/volfull.sh",
    ],
    build: ["Pins, retention, the disk guard with its ballast", "The lock"],
    done: ["Tested on a small disk image, never on the computer's own disk"],
  },
  P5: {
    title: "Run page with everything",
    part: 2,
    who: "gemini",
    review: "sonnet",
    needs: ["J1"],
    owns: ["packages/screens", "apps/web"],
    read: ["plan/PLAN.md sections 4.5, 4.6 and 11", "packages/screens/src/interfaces.ts"],
    build: ['Steps side by side, conditions, waiting runs, "Continue anyway", artifacts, disk use'],
    done: ["Works against the fake client and at 390 px"],
  },
  C2: {
    title: "Crash tests, part 2",
    part: 2,
    who: "gemini",
    review: "sol",
    needs: ["P1"],
    docker: true,
    owns: ["tests/crash"],
    read: ["plan/TESTS.md section 1", "plan/CONTRACTS.md sections 4, 6 and 11.2"],
    build: ["One test for each row of part 2"],
    done: ["Each test is seen failing once, with its rule switched off"],
  },
  J2: {
    title: "Join part 2",
    part: 2,
    who: "lead",
    needs: ["P1", "P2", "P3", "P4", "P5", "C2"],
    owns: ["*"],
    read: [],
    build: ["Everything together, council of three on the code"],
    done: ["The sketch 1 → [2, 3, 4] → 5 runs with scripts", "All rows of M1a pass"],
  },
};

const AT_ONCE = 6,
  DOCKER_AT_ONCE = 3;

// ---------------------------------------------------------------- checks
const wrong: string[] = [],
  ids = Object.keys(TASKS);

const before = (id: string, seen: string[] = []): string[] => {
  if (seen.includes(id)) {
    wrong.push(`loop at ${id}`);
    return [];
  }
  return [
    ...new Set(
      TASKS[id]!.needs.flatMap((n) =>
        TASKS[n]
          ? [n, ...before(n, [...seen, id])]
          : (wrong.push(`${id} needs ${n}, which doesn't exist`), []),
      ),
    ),
  ];
};

const order = Object.fromEntries(ids.map((id) => [id, before(id)]));

const overlap = (a: string, b: string) =>
  a === "*" || b === "*" || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");

for (const a of ids)
  for (const b of ids)
    if (a < b && !order[a]!.includes(b) && !order[b]!.includes(a))
      for (const x of TASKS[a]!.owns)
        for (const y of TASKS[b]!.owns)
          if (overlap(x, y)) wrong.push(`${a} and ${b} could write ${x} and ${y} at the same time`);

const once = (what: string, wanted: (string | number)[], got: (string | number)[]) => {
  for (const w of new Set([...wanted, ...got])) {
    const n = got.filter((g) => g === w).length;
    if (!wanted.includes(w)) wrong.push(`${what} ${w} isn't part of M1a`);
    else if (n !== 1) wrong.push(`${what} ${w} belongs to ${n} tasks`);
  }
};
once(
  "module",
  Object.values(PACKAGES).flatMap((p) => p.modules.filter((m) => m[1] === "M1a").map((m) => m[0])),
  ids.flatMap((i) => TASKS[i]!.modules ?? []),
);

const line = readFileSync(`${import.meta.dir}/../PLAN.md`, "utf8")
    .split("\n")
    .find((l) => l.startsWith("| M1a |"))!,
  list = line.slice(line.indexOf("rows ") + 5, line.indexOf("of the crash table"));
once(
  "crash row",
  [...list.replace(/\([^)]*\)/g, "").matchAll(/(\d+)(?: to (\d+))?/g)].flatMap(([, a, b]) =>
    Array.from({ length: +(b ?? a!) - +a! + 1 }, (_, i) => +a! + i),
  ),
  ids.flatMap((i) => TASKS[i]!.rows ?? []),
);

for (const id of ids) {
  const t = TASKS[id]!;
  if (t.who !== "lead" && (!t.review || t.review === t.who))
    wrong.push(`${id}: needs a reviewer of another model`);
}

if (wrong.length) {
  console.log(wrong.join("\n"));
  process.exit(1);
}

// ---------------------------------------------------------------- brief
const dash = (l: string[]) => l.map((x) => `- ${x}`).join("\n");

if (process.argv[2] === "brief") {
  const id = process.argv[3]!,
    t = TASKS[id];
  if (!t || t.who === "lead") throw new Error("no such agent task");
  console.log(`Before anything else, read and follow \`/home/sergiom/.claude/skills/goal-focus/SKILL.md\`.

# ${id}: ${t.title}

You build one part of Runvo, a self-hosted app that runs pipelines of scripts and AI agents in Docker. Other agents build the other parts at the same time. You are in your own worktree. Run \`bun install\` once and read \`AGENTS.md\` first, then:
${dash(t.read)}

Where a file in \`plan/model/\` covers a behaviour, the model is the rule and the text only adds to it.

## Build
${dash(t.build)}
${t.modules ? `\nModules: ${t.modules.map((m) => `\`${m}\``).join(", ")}. Shells with the exported names are already there: fill them in and keep the names.\n` : ""}${
  id.startsWith("C")
    ? `\nRows to test: ${ids
        .filter((i) => TASKS[i]!.part === t.part)
        .flatMap((i) => TASKS[i]!.rows ?? [])
        .sort((a, b) => a - b)
        .join(
          ", ",
        )}. Some parts they need are being built right now: write those tests against the interfaces, run what can run, and list the ones you couldn't run.\n`
    : t.rows
      ? `\nYour code must make these rows of the crash table in \`plan/TESTS.md\` possible (another agent writes their tests): ${t.rows.join(", ")}.\n`
      : ""
}
## Limits
- Write ONLY in: ${t.owns.map((o) => `\`${o}\``).join(", ")}, tests beside the code. Everything else is read only.
- The interfaces are fixed. If one is wrong or something is missing, don't change it or work around it: finish the rest and say it in your report.
- Several agents work on this computer: no command that uses all processors for more than a minute.
- No new dependency. If you believe one is needed, say so in the report.
- Test against the fakes in \`tests/fakes\` for parts that other agents build.
- As little code as the task needs. No options, layers or features that nobody asked for.${
    t.docker
      ? `
- Docker: this computer also runs other people's containers. Label everything you create \`runvo-test=${id}\`, touch only what has that label, and remove it at the end. Never prune. No privileged containers and nothing on the host's network.`
      : ""
  }
- Never read or print a login, token or key of this computer. Nothing is sent to an outside service.
- Do not commit or push. Never add AI attribution anywhere.
- Do the work yourself, no subagents.

## Done when
${dash([...t.done, "`bun run check` and `bun test` for your folders pass"])}

## Report (short)
Worktree path; files changed; each command with pass or fail; each "done when" line with yes or no; what is missing or was decided differently, and problems with an interface. If something fails, say so with the output.`);
  process.exit(0);
}

// ---------------------------------------------------------------- page
const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
const kind = { lead: "core", sol: "store", opus: "run", sonnet: "in", gemini: "out" } as const;
const card = (id: string) => {
  const t = TASKS[id]!;
  return `<details id="${id}"><summary>${id}. ${esc(t.title)} <span>${MODELS[t.who].label}</span></summary><p><b>Builds</b></p><ul>${t.build.map((b) => `<li>${esc(b)}</li>`).join("")}</ul><p><b>Done when</b></p><ul>${t.done.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>
<p class="meta">${t.needs.length ? `<b>After:</b> ${id.startsWith("J") ? "all of the part" : t.needs.join(", ")}. ` : ""}<b>Writes only in:</b> ${t.owns[0] === "*" ? "everything" : t.owns.map((o) => `<code>${o}</code>`).join(" ")}.${t.rows ? ` <b>Crash rows:</b> ${t.rows.join(", ")}.` : ""}${t.review ? ` <b>Checked by:</b> ${MODELS[t.review].label}.` : ""}</p></details>`;
};

const part = (p: 1 | 2) =>
  ids
    .filter((i) => TASKS[i]!.part === p)
    .map(card)
    .join("\n");

const node = (id: string) =>
  `["${id}","${kind[TASKS[id]!.who]}","${id}","${TASKS[id]!.title.replace(
    "Parallel steps and conditions, rules",
    "Groups, rules",
  )
    .replace("Parallel steps and waiting line, engine", "Groups, engine")
    .replace("Run rules, one step after the other", "Run rules")
    .replace(/, part \d/, "")}"]`;
const rows = (l: string[][]) => l.map((r) => `{nodes:[${r.map(node).join(",")}]}`).join(",");
const edges = (l: string[][]) => {
  const shown = l.flat();
  return JSON.stringify(
    shown
      .flatMap((i) => TASKS[i]!.needs.filter((n) => shown.includes(n)).map((n) => [n, i]))
      .filter(
        ([n, i]) => !shown.some((m) => TASKS[i!]!.needs.includes(m) && order[m]!.includes(n!)),
      ),
  );
};
const one = [["B0"], ["R1", "R3", "R4", "R2", "R5"], ["R11", "R10", "C1"], ["J1"]],
  side = [["R6", "R7", "R8", "R9", "R12"]],
  two = [["J1"], ["P3", "P4", "P5", "P1"], ["P2", "C2"], ["J2"]];
for (const i of ids)
  if (![...one, ...side, ...two].flat().includes(i))
    throw new Error(`${i} is missing in the drawing`);
writeFileSync(
  `${import.meta.dir}/../build.html`,
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Who builds what · Runvo plan</title><link rel="stylesheet" href="plan.css"><style>.meta{font-size:14.5px;color:var(--mute)}details ul{margin-top:0}</style></head>
<body><nav aria-label="Plan pages"></nav><main>
<!-- Made by build/tasks.ts. Don't edit. -->
<h1>Who builds what</h1>
<p class="lead">The first milestone, split so that up to ${AT_ONCE} agents can work at the same time without touching each other's files.</p>
<p class="status" data-status></p>
<!--part-->
<h2>Part 1: script steps one after the other</h2>
<div class="key">${(Object.keys(kind) as Who[]).map((w) => `<span class="${kind[w]}">${MODELS[w].label}</span>`).join("")}</div>
<div id="one"></div>
<p>An arrow means “must be finished first”. These five need only B0 as well, and are started as soon as a place is free:</p>
<div id="side"></div>
<h2>Part 2: parallel steps, conditions, waiting runs, clean-up</h2>
<div id="two"></div>
<!--/part-->
<h2>How a task goes</h2>
<ol class="seq"><li>The lead checks how much of each subscription is left and sends the brief. Each agent works in its own copy of the repository.</li>
<li>The agent builds and tests its part against stand-ins for the others, and doesn't commit.</li>
<li>The lead reads the change and runs the tests again.</li>
<li>A model from another maker reviews it. The author fixes what is confirmed.</li>
<li>The lead adds it to the repository. Only then do tasks start that need it.</li></ol>
<p>At most ${AT_ONCE} agents at once, and ${DOCKER_AT_ONCE} of those that use Docker, so the computer stays usable.</p>
<h2>Tasks of part 1</h2>
${part(1)}
<h2>Tasks of part 2</h2>
${part(2)}
</main><script src="plan.js"></script><script>
diagram("#one",{rows:[${rows(one)}],edges:${edges(one)}});diagram("#side",{rows:[${rows(side)}],edges:[]});diagram("#two",{rows:[${rows(two)}],edges:${edges(two)}});
</script></body></html>
`,
);
console.log(
  `${ids.length} tasks: no shared folders at the same time, every M1a module and crash row has exactly one owner`,
);
