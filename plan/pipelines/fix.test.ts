import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipelineText } from "@runvo/core";

const parsed = pipelineText.read(await Bun.file(join(import.meta.dir, "fix.yml")).text());
if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems));
const compiled = pipelineText.compile(parsed.value);
if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
const steps = compiled.value.steps;
const validate = pipelineText.read(await Bun.file(join(import.meta.dir, "validate.yml")).text());
if (!validate.ok) throw new Error(JSON.stringify(validate.problems));

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const github = `
  const fs = require("node:fs");
  globalThis.fetch = async (url, { method = "GET", body } = {}) => {
    const path = new URL(url);
    const state = JSON.parse(fs.readFileSync(process.env.GITHUB_FAKE_STATE, "utf8"));
    if (path.pathname.endsWith("/pulls/42")) {
      if (method === "PATCH") state.pr.body = JSON.parse(body).body;
      else if (method === "GET") return Response.json(state.pr);
      else throw Error(method);
    } else if (path.pathname.endsWith("/issues/42/comments")) {
      if (method === "GET") {
        const offset = (Number(path.searchParams.get("page")) - 1) * 100;
        return Response.json(state.comments.slice(offset, offset + 100));
      }
      if (method !== "POST") throw Error(method);
      state.comments.push({ body: JSON.parse(body).body, author_association: "OWNER" });
    } else throw Error(url);
    fs.writeFileSync(process.env.GITHUB_FAKE_STATE, JSON.stringify(state));
    return Response.json({});
  };
`;

type Comment = { body: string; author_association: string };
const comment = (body: string, author_association = "OWNER"): Comment => ({ body, author_association });
const report = (head: string, findings = "### Not met\n**R1** Repair the bug.", checks = "types succeeded, tests succeeded, laws untouched succeeded") =>
  comment(`## Validation: Does not do what was asked\n\n<!-- validated ${head} -->\n\n0 of 1 requirements met, 1 not met, 0 unclear. Checks: ${checks}. Docker tests: passed.\n\n${findings}`);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runvo-fix-"));
  folders.push(root);
  const origin = join(root, "origin");
  const workspace = join(root, "workspace");
  const checkout = join(root, "checkout");
  const scratch = join(root, "tmp");
  const output = join(root, "output");
  const stateFile = join(root, "github.json");
  const fake = join(root, "github.cjs");
  for (const dir of [origin, workspace, scratch]) mkdirSync(dir);
  writeFileSync(fake, github);
  writeFileSync(join(root, "node"), '#!/bin/sh\nexec "$RUNVO_TEST_BUN" --preload "$GITHUB_FAKE" "$@"\n', { mode: 0o700 });
  const env = {
    PATH: `${root}:${process.env.PATH}`,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/highercomve/runvo",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    RUNVO_TEST_BUN: process.execPath,
    GITHUB_FAKE: fake,
    GITHUB_FAKE_STATE: stateFile,
    RUNVO_OUTPUT: output,
  };
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git(origin, "init", "-b", "main");
  writeFileSync(join(origin, "bug.txt"), "before\n");
  git(origin, "add", ".");
  git(origin, "commit", "-m", "Base");
  const base = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-b", "topic");
  git(origin, "commit", "--allow-empty", "-m", "Pull request");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "update-ref", "refs/pull/42/head", head);
  git(origin, "checkout", "main");
  git(root, "clone", origin, checkout);
  const state = {
    pr: { state: "open", body: "Definition\n\n## Report\n\nBuilder report.", base: { sha: base, ref: "main" }, head: { sha: head, ref: "topic", repo: { full_name: "highercomve/runvo" } } },
    comments: [] as Comment[],
  };
  const save = (next = state) => writeFileSync(stateFile, JSON.stringify(next));
  const read = (): typeof state => JSON.parse(readFileSync(stateFile, "utf8"));
  const run = (id: string, vars: Record<string, string> = {}, cwd = workspace, from = steps.map(({ step }) => step)) => {
    const step = from.find((step) => step.id === id);
    if (step?.type !== "script") throw new Error(`Expected script ${id}`);
    rmSync(output, { force: true });
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch);
    const result = Bun.spawnSync(["sh", "-e", "-c", step.run.replaceAll("/tmp/", `${scratch}/`)], { cwd, env: { ...env, PR: "42", ...vars } });
    return { code: result.exitCode, log: result.stdout.toString() + result.stderr.toString() };
  };
  const fetchReport = (vars: Record<string, string> = {}) => {
    git(checkout, "checkout", "main");
    return run("fetch", vars, checkout);
  };
  /** The first steps of the validation. `onSleep` is what happens at GitHub while it waits. */
  const beginValidation = (commit: string, onSleep = "") => {
    writeFileSync(join(root, "sleep"), `#!/bin/sh\n${onSleep}\n`, { mode: 0o700 });
    git(checkout, "checkout", "main");
    const scripts = validate.value.steps.flatMap((item) => ("type" in item ? [item] : []));
    return run("fetch", { COMMIT: commit, GIVEN: "" }, checkout, scripts);
  };
  const fetched = () => JSON.parse(readFileSync(output, "utf8"));
  const patch = () => {
    git(workspace, "init");
    git(workspace, "fetch", origin, "main");
    git(workspace, "checkout", "--detach", "FETCH_HEAD");
    writeFileSync(join(workspace, "bug.txt"), "repaired\n");
    writeFileSync(join(workspace, "check.txt"), "repaired check\n");
    git(workspace, "add", ".");
    writeFileSync(join(workspace, "change.patch"), `${git(workspace, "diff", "--cached", "--binary")}\n`);
  };
  const update = (given: {
    main?: string;
    head?: string;
    round?: string;
    fixed?: string;
    open?: string;
    unresolved?: string;
    checks?: "succeeded" | "failed";
    findings?: [string, string][];
    repairs?: string[];
    agreed?: boolean;
  } = {}) => {
    const step = steps.find(({ step }) => step.id === "update")?.step;
    if (step?.type !== "script") throw new Error("Expected update script");
    const done = (value: unknown) => ({ status: "succeeded" as const, output: JSON.stringify(value), tolerated: false });
    const repair = (summary?: string) => summary ? done({ fixed: true, why: summary }) : { status: "skipped" as const, output: "", tolerated: false };
    const known = {
      inputs: { pull_request: 42 },
      steps: {
        fetch: done({ branch: "topic", head: given.head ?? head, main: given.main ?? base, round: given.round ?? "1", findings: given.findings ?? [] }),
        checkout: { status: "succeeded" as const, output: given.main ?? base, tolerated: false },
        repair: done({ fixed: given.fixed ?? "R1: Repaired the bug.", open: given.open ?? "", unresolved: given.unresolved ?? "" }),
        agree: done({ answer: given.agreed ? "approved" : "rejected" }),
        "checks-fix-1": repair(given.repairs?.[0]),
        "checks-fix-2": repair(given.repairs?.[1]),
        ...Object.fromEntries(["types", "rules", "services", "programs"].map((name) => [name, { status: given.checks ?? "succeeded", output: "", tolerated: given.checks === "failed" }])),
      },
    };
    const vars = Object.fromEntries(Object.entries(step.env ?? {}).map(([name, expr]) => {
      const filled = pipelineText.fill(expr, known);
      if (!filled.ok) throw new Error(JSON.stringify(filled.problems));
      return [name, filled.value];
    }));
    return run("update", vars);
  };
  return { root, origin, base, head, beginValidation, git, state, save, read, fetchReport, fetched, patch, update };
}

test("a validation waits until GitHub shows the commit that started it", () => {
  const f = fixture();
  f.git(f.origin, "checkout", "topic");
  f.git(f.origin, "commit", "--allow-empty", "-m", "Newer");
  const newer = f.git(f.origin, "rev-parse", "HEAD");
  f.git(f.origin, "checkout", "main");
  f.save();
  const later = join(f.root, "later.json");
  writeFileSync(later, JSON.stringify({ ...f.state, pr: { ...f.state.pr, head: { ...f.state.pr.head, sha: newer } } }));
  const arrives = `cp ${later} "$GITHUB_FAKE_STATE"; git -C ${f.origin} update-ref refs/pull/42/head ${newer}`;
  expect(f.beginValidation(newer, arrives)).toMatchObject({ code: 0 });
  expect(f.fetched().head).toBe(newer);
});

test("a validation checks the newest commit when the message was about an older one, and gives up if GitHub never agrees", () => {
  const f = fixture();
  f.save();
  expect(f.beginValidation(f.base)).toMatchObject({ code: 0 });
  expect(f.fetched().head).toBe(f.head);
  f.git(f.origin, "update-ref", "refs/pull/42/head", f.base);
  expect(f.beginValidation(f.head)).toMatchObject({ code: 1, log: expect.stringContaining("keeps changing") });
});

test("a fix for an older commit reserves no round", () => {
  const f = fixture();
  f.state.comments = [report(f.head)];
  f.save();
  expect(f.fetchReport({ COMMIT: f.base })).toMatchObject({ code: 1, log: expect.stringContaining("newer commit") });
  expect(f.read().comments).toHaveLength(1);
  expect(f.fetchReport({ COMMIT: f.head })).toMatchObject({ code: 0 });
});

test("R7 selects the newest owner validation even after page 19", () => {
  const f = fixture();
  f.state.comments = [
    report(f.head, "OLD"),
    ...Array.from({ length: 1899 }, () => comment("Discussion", "MEMBER")),
    report(f.head, "NEWEST"),
    comment(report(f.head, "STRANGER").body, "MEMBER"),
  ];
  f.save();
  expect(f.fetchReport()).toMatchObject({ code: 0 });
  expect(f.fetched().report).toContain("NEWEST");
  expect(f.fetched().report).not.toContain("STRANGER");
});

test("R15 preserves both approvals in a round when the first push is rejected", () => {
  const f = fixture();
  f.save();
  f.patch();
  f.git(f.origin, "checkout", "topic");
  f.git(f.origin, "commit", "--allow-empty", "-m", "Advance the branch");
  f.git(f.origin, "checkout", "main");
  const first = { open: "R2: First decision.", agreed: true };
  expect(f.update(first)).toMatchObject({ code: 1, log: expect.stringContaining("branch changed meanwhile") });
  expect(f.read().pr.body).toContain(first.open);
  expect(f.update(first).code).toBe(1);
  expect(f.read().pr.body.split(first.open)).toHaveLength(2);
  f.git(f.origin, "update-ref", "refs/heads/topic", f.head);
  const second = { open: "R5: Second decision.", agreed: true };
  expect(f.update(second).code).toBe(0);
  const [definition, builder] = f.read().pr.body.split("## Report");
  expect(definition).toContain(first.open);
  expect(definition).toContain(second.open);
  expect(builder?.trim()).toBe("Builder report.");
});

test("R23 publishes one first-parent commit with the repair and divergent main", () => {
  const f = fixture();
  f.save();
  writeFileSync(join(f.origin, "main.txt"), "new on main\n");
  f.git(f.origin, "add", ".");
  f.git(f.origin, "commit", "-m", "Advance main");
  const main = f.git(f.origin, "rev-parse", "HEAD");
  f.patch();
  const outcome = f.update({ main });
  expect(outcome.code).toBe(0);
  expect(f.git(f.origin, "rev-list", "--first-parent", "--count", `${f.head}..topic`)).toBe("1");
  expect(f.git(f.origin, "show", "-s", "--format=%P", "topic")).toBe(`${f.head} ${main}`);
  expect(f.git(f.origin, "show", "topic:main.txt")).toBe("new on main");
  expect(f.git(f.origin, "show", "topic:bug.txt")).toBe("repaired");
});

test("R25 lists repairs from both check rounds in the pushed PR comment", () => {
  const f = fixture();
  f.save();
  f.patch();
  const outcome = f.update({ repairs: ["Rules: corrected the fixture.", "Services: corrected the setup."] });
  expect(outcome.code).toBe(0);
  const posted = f.read().comments.at(-1)?.body;
  expect(posted).toContain("R1: Repaired the bug.");
  expect(posted).toContain("Rules: corrected the fixture.");
  expect(posted).toContain("Services: corrected the setup.");
  expect(f.git(f.origin, "show", "topic:check.txt")).toBe("repaired check");
});

test("R26 includes unresolved and omitted findings without treating them as owner decisions", () => {
  const f = fixture();
  f.state.comments = [report(f.head, "### Not met\n**R1** Repair the bug.\n\n**R2** Change the law.\n\n### Unclear\n**R3** Check the backup.", "types succeeded, tests failed, laws untouched succeeded")];
  f.save();
  expect(f.fetchReport().code).toBe(0);
  const { findings } = f.fetched();
  f.patch();
  expect(f.update({ findings, unresolved: "R2: Only the owner may change the law." }).code).toBe(0);
  const post = f.read().comments.at(-1)?.body;
  expect(post).toContain("Unresolved:\nR2: Only the owner may change the law.");
  expect(post).toContain("R3: Check the backup. (no resolution reported)");
  expect(post).toContain("tests: tests failed (no resolution reported)");
  expect(post).not.toContain("R1: Repair the bug. (no resolution reported)");
  expect(f.read().pr.body).toBe(f.state.pr.body);
});

test("R27 counts two rounds even when neither can push", () => {
  const f = fixture();
  f.state.comments = [report(f.head)];
  f.save();
  f.patch();
  for (const round of [1, 2]) {
    const start = f.fetchReport();
    expect(start.code).toBe(0);
    const facts = f.fetched();
    expect(f.update({ round: String(facts.round), checks: "failed" })).toMatchObject({ code: 1, log: expect.stringContaining("checks still fail") });
    expect(f.git(f.origin, "rev-parse", "topic")).toBe(f.head);
    const next = f.read();
    next.comments.push(report(f.head, `Fresh validation after attempt ${round}.`));
    f.save(next);
  }
  expect(f.fetchReport()).toMatchObject({ code: 1, log: expect.stringContaining("A person should look") });
  expect(f.read().comments.filter(({ body }) => body.startsWith("## Started a fix"))).toHaveLength(2);
  expect(f.read().comments.some(({ body }) => body.startsWith("## Fixed after a validation"))).toBe(false);
});
