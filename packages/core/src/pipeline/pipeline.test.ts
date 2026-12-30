// biome-ignore-all lint/suspicious/noTemplateCurlyInString: pipeline YAML uses ${{ }} expressions
import { describe, expect, test } from "bun:test";
import type { Group, Known, Pipeline, ProjectId, Step, Value } from "../types";
import { utf8Length } from "./duration";
import { envFits, parseDuration, pipelineText, policyRules } from "./index";

const basePipeline = (overrides: Partial<Pipeline> = {}): Pipeline => ({
  version: 1,
  name: "Test pipeline",
  steps: [{ id: "build", type: "script", image: "oven/bun:1", run: "bun test" }],
  ...overrides,
});

const emptyKnown: Known = { inputs: {}, steps: {} };

describe("4.1 YAML read, write and compile", () => {
  test("reads and compiles the example pipeline with parallel groups and conditions", () => {
    const yaml = `
version: 1
name: Review pull request
inputs:
  pr_url: { type: string, required: true }
  repo: { type: string, required: true }
  commit: { type: string, default: main }
workspace: { connection: github-main, repo: "\${{ inputs.repo }}", ref: "\${{ inputs.commit }}" }
concurrency: { key: "\${{ inputs.pr_url }}", on_conflict: cancel_previous }
steps:
  - id: prepare
    type: script
    image: oven/bun:1
    run: bun install && bun test
  - id: checks
    parallel:
      - id: security
        type: agent
        agent: claude
        prompt: "Review the security of \${{ inputs.pr_url }}"
      - { id: quality, type: agent, agent: codex, prompt: Review code quality }
      - id: lint
        type: script
        image: oven/bun:1
        env: { PR_URL: "\${{ inputs.pr_url }}" }
        run: bun run lint && echo "$PR_URL"
  - id: summary
    type: agent
    agent: opencode
    prompt: "Combine: \${{ steps.security.output }} \${{ steps.quality.output }}"
    interaction: { permissions: ask, timeout: 24h, on_timeout: fail, notify: [telegram, browser] }
`;
    const read = pipelineText.read(yaml);
    expect(read.ok).toBe(true);
    if (!read.ok) return;

    const compiled = pipelineText.compile(read.value);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const byId = new Map(compiled.value.steps.map((s) => [s.step.id, s]));
    expect(byId.get("prepare")?.after).toEqual([]);
    expect(byId.get("prepare")?.group).toBeUndefined();
    expect(byId.get("security")?.after).toEqual(["prepare"]);
    expect(byId.get("security")?.group).toBe("checks");
    expect(byId.get("quality")?.after).toEqual(["prepare"]);
    expect(byId.get("lint")?.after).toEqual(["prepare"]);
    expect(byId.get("summary")?.after).toEqual(["security", "quality", "lint"]);
  });

  test("refuses invalid YAML syntax with line number", () => {
    const res = pipelineText.read("version: 1\nname: [\nbad");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.problems[0]?.at?.line).toBeGreaterThanOrEqual(1);
  });

  test("refuses non-mapping root YAML", () => {
    const res = pipelineText.read("- a\n- b\n");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.problems[0]?.code).toBe("invalid");
  });

  test("refuses wrong version and unknown fields with line numbers", () => {
    const yaml = `
version: 2
name: Bad
extra: true
steps:
  - id: s1
    type: script
    image: oven/bun:1
    run: echo hi
`;
    const res = pipelineText.read(yaml);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.problems.some((p) => p.at?.field === "version" && p.at.line === 2)).toBe(true);
    expect(res.problems.some((p) => p.text.includes("extra"))).toBe(true);
  });

  test("refuses empty parallel group", () => {
    const res = pipelineText.read(
      "version: 1\nname: Empty group\nsteps:\n  - id: g\n    parallel: []\n",
    );
    expect(res.ok).toBe(false);
  });

  test("refuses duplicate step or group ids", () => {
    const p = basePipeline({
      steps: [
        { id: "dup", type: "script", image: "oven/bun:1", run: "echo 1" },
        {
          id: "grp",
          parallel: [{ id: "dup", type: "script", image: "oven/bun:1", run: "echo 2" }],
        },
      ],
    });
    const res = pipelineText.compile(p);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.problems[0]?.text).toContain("Duplicate id");
    expect(res.problems[0]?.at?.step).toBe("dup");
  });

  test("accepts inputs and refuses trigger/event references", () => {
    const good = basePipeline({
      inputs: { pr_url: { type: "string", required: true } },
      steps: [{ id: "s1", type: "agent", agent: "claude", prompt: "Check ${{ inputs.pr_url }}" }],
    });
    expect(pipelineText.compile(good).ok).toBe(true);

    const yaml = `
version: 1
name: Reads event
inputs:
  pr_url: { type: string }
steps:
  - id: s1
    type: agent
    agent: claude
    prompt: "Check \${{ event.pull_request.html_url }}"
`;
    const bad = pipelineText.read(yaml);
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.problems[0]?.at).toEqual({ step: "s1", field: "prompt", line: 10 });
    expect(bad.problems[0]?.text).toContain("inputs");
  });

  test("forbids ${{ }} inside run and accepts env", () => {
    const good = basePipeline({
      inputs: { url: { type: "string" } },
      steps: [
        {
          id: "s1",
          type: "script",
          image: "oven/bun:1",
          env: { URL: "${{ inputs.url }}" },
          run: 'echo "$URL"',
        },
      ],
    });
    expect(pipelineText.compile(good).ok).toBe(true);

    const yaml = `
version: 1
name: Bad run
inputs:
  url: { type: string }
steps:
  - id: s1
    type: script
    image: oven/bun:1
    run: "echo \${{ inputs.url }}"
`;
    const bad = pipelineText.read(yaml);
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.problems[0]?.at).toEqual({ step: "s1", field: "run", line: 10 });
  });

  test("enforces env 100 KB per value, 1 MB total, and run 100 KB limits", () => {
    const over100k = "a".repeat(100 * 1024 + 1);
    const badEnv = basePipeline({
      steps: [
        { id: "s1", type: "script", image: "oven/bun:1", env: { BIG: over100k }, run: "echo hi" },
      ],
    });
    const r1 = pipelineText.compile(badEnv);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.problems[0]?.text).toContain("BIG");

    const env: Record<string, string> = {};
    for (let i = 0; i < 11; i++) env[`V${i}`] = "b".repeat(100 * 1024);
    const badTotal = basePipeline({
      steps: [{ id: "s1", type: "script", image: "oven/bun:1", env, run: "echo hi" }],
    });
    const r2 = pipelineText.compile(badTotal);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.problems[0]?.text).toContain("1 MB");

    const badRun = basePipeline({
      steps: [{ id: "s1", type: "script", image: "oven/bun:1", run: over100k }],
    });
    expect(pipelineText.compile(badRun).ok).toBe(false);
  });

  test("refuses unknown inputs and unknown steps", () => {
    const badInput = basePipeline({
      steps: [{ id: "s1", type: "agent", agent: "claude", prompt: "${{ inputs.missing }}" }],
    });
    expect(pipelineText.compile(badInput).ok).toBe(false);

    const badStep = basePipeline({
      steps: [{ id: "s1", type: "agent", agent: "claude", prompt: "${{ steps.nope.output }}" }],
    });
    expect(pipelineText.compile(badStep).ok).toBe(false);
  });

  test("refuses references to same group members, group's own members, or later steps", () => {
    const peerRef = basePipeline({
      steps: [
        {
          id: "g",
          parallel: [
            { id: "a", type: "script", image: "oven/bun:1", run: "echo a" },
            { id: "b", type: "agent", agent: "claude", prompt: "${{ steps.a.output }}" },
          ],
        },
      ],
    });
    const r1 = pipelineText.compile(peerRef);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.problems[0]?.text).toContain("same parallel group");

    const groupWhenRef = basePipeline({
      steps: [
        {
          id: "g",
          when: { "steps.a.status": "succeeded" },
          parallel: [{ id: "a", type: "script", image: "oven/bun:1", run: "echo a" }],
        },
      ],
    });
    expect(pipelineText.compile(groupWhenRef).ok).toBe(false);

    const forwardRef = basePipeline({
      steps: [
        { id: "first", type: "agent", agent: "claude", prompt: "${{ steps.second.output }}" },
        { id: "second", type: "script", image: "oven/bun:1", run: "echo 2" },
      ],
    });
    expect(pipelineText.compile(forwardRef).ok).toBe(false);
  });

  test("refuses step references in workspace and concurrency, accepts input references", () => {
    const good = basePipeline({
      inputs: { repo: { type: "string" }, branch: { type: "string" }, key: { type: "string" } },
      workspace: { connection: "gh", repo: "${{ inputs.repo }}", ref: "${{ inputs.branch }}" },
      concurrency: { key: "${{ inputs.key }}", on_conflict: "queue" },
    });
    expect(pipelineText.compile(good).ok).toBe(true);

    const bad = basePipeline({
      workspace: { connection: "gh", repo: "${{ steps.build.output }}", ref: "main" },
    });
    expect(pipelineText.compile(bad).ok).toBe(false);
  });

  test("requires agent or use (not both, not neither) and validates timeouts", () => {
    const neither = basePipeline({ steps: [{ id: "a", type: "agent", prompt: "hi" }] });
    expect(pipelineText.compile(neither).ok).toBe(false);

    const both = basePipeline({
      steps: [{ id: "a", type: "agent", agent: "claude", use: "reviewer@1", prompt: "hi" }],
    });
    expect(pipelineText.compile(both).ok).toBe(false);

    const badTimeout = basePipeline({
      steps: [{ id: "s", type: "script", image: "oven/bun:1", timeout: "soon", run: "echo 1" }],
    });
    expect(pipelineText.compile(badTimeout).ok).toBe(false);

    const goodTimeout = basePipeline({
      steps: [{ id: "s", type: "script", image: "oven/bun:1", timeout: "1h30m", run: "echo 1" }],
    });
    expect(pipelineText.compile(goodTimeout).ok).toBe(true);

    expect(parseDuration("0s")).toBeUndefined();
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(utf8Length("é")).toBe(2);
    expect(utf8Length("🚀")).toBe(4);
  });

  test("refuses replay_safe on agent and retry/continue_on_error on approval", () => {
    const badAgent = pipelineText.read(
      "version: 1\nname: x\nsteps:\n  - { id: a, type: agent, agent: claude, prompt: hi, replay_safe: true }\n",
    );
    expect(badAgent.ok).toBe(false);

    const badApprovalRetry = pipelineText.read(
      "version: 1\nname: x\nsteps:\n  - { id: ok, type: approval, message: sure?, retry: 1 }\n",
    );
    expect(badApprovalRetry.ok).toBe(false);

    const badApprovalContinue = pipelineText.read(
      "version: 1\nname: x\nsteps:\n  - { id: ok, type: approval, message: sure?, continue_on_error: true }\n",
    );
    expect(badApprovalContinue.ok).toBe(false);

    const badApprovalOnTimeout = pipelineText.read(
      "version: 1\nname: x\nsteps:\n  - { id: ok, type: approval, message: sure?, interaction: { on_timeout: continue } }\n",
    );
    expect(badApprovalOnTimeout.ok).toBe(false);
  });

  test("inputs validates required, unknown, types, and fills defaults", () => {
    const p = basePipeline({
      inputs: {
        repo: { type: "string", required: true },
        retries: { type: "number", default: 2 },
        dry: { type: "boolean", default: false },
      },
    });
    const okRes = pipelineText.inputs(p, { repo: "a/b" });
    expect(okRes).toEqual({ ok: true, value: { repo: "a/b", retries: 2, dry: false } });

    expect(pipelineText.inputs(p, {}).ok).toBe(false);
    expect(pipelineText.inputs(p, { repo: "a/b", extra: "x" }).ok).toBe(false);
    expect(pipelineText.inputs(p, { repo: 123 }).ok).toBe(false);
  });

  test("write preserves comments and reports lostComments when a step is removed", () => {
    const previous = `# Pipeline header
version: 1
name: With comments
steps:
  # Keep me
  - id: build
    type: script
    image: oven/bun:1
    run: bun test
  # Going away
  - id: deploy
    type: script
    image: oven/bun:1
    run: bun run deploy
`;
    const read = pipelineText.read(previous);
    expect(read.ok).toBe(true);
    if (!read.ok) return;

    const updated: Pipeline = {
      ...read.value,
      name: "Renamed",
      steps: read.value.steps.filter((s) => s.id === "build"),
    };
    const written = pipelineText.write(updated, previous);
    expect(written.yaml).toContain("Pipeline header");
    expect(written.yaml).toContain("Keep me");
    expect(written.lostComments).toContain("Going away");

    const reread = pipelineText.read(written.yaml);
    expect(reread).toEqual({ ok: true, value: updated });
  });
});

describe("4.5 Approvals and conditions", () => {
  test("accepts approval step example with show, on_reject, when", () => {
    const yaml = `
version: 1
name: Approve fix
steps:
  - id: review
    type: agent
    use: security-reviewer@2
    prompt: Review code
  - id: ok
    type: approval
    when: { steps.review.output.verdict: FAIL }
    message: "Problems found. Fix them?"
    show: [steps.review.output]
    on_reject: continue
    interaction: { timeout: 24h, notify: [telegram] }
  - id: fix
    type: agent
    agent: claude
    when: { steps.ok.output.answer: approved }
    prompt: "Fix these problems: \${{ steps.review.output }}"
`;
    const res = pipelineText.read(yaml);
    expect(res.ok).toBe(true);
  });

  test("checks agent output_schema required fields for when", () => {
    const okSchema = basePipeline({
      steps: [
        {
          id: "review",
          type: "agent",
          agent: "claude",
          prompt: "Review",
          output_schema: {
            type: "object",
            required: ["verdict"],
            properties: { verdict: { type: "string" }, note: { type: "string" } },
          },
        },
        {
          id: "fix",
          type: "script",
          image: "oven/bun:1",
          when: { "steps.review.output.verdict": "FAIL" },
          run: "echo fix",
        },
      ],
    });
    expect(pipelineText.compile(okSchema).ok).toBe(true);

    const optionalField = basePipeline({
      steps: [
        {
          id: "review",
          type: "agent",
          agent: "claude",
          prompt: "Review",
          output_schema: {
            type: "object",
            required: ["verdict"],
            properties: { verdict: { type: "string" }, note: { type: "string" } },
          },
        },
        {
          id: "fix",
          type: "script",
          image: "oven/bun:1",
          when: { "steps.review.output.note": "urgent" },
          run: "echo fix",
        },
      ],
    });
    const res = pipelineText.compile(optionalField);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problems[0]?.text).toContain("note");
  });

  test("fill replaces inputs, status, output, JSON fields, and empty text for skipped/tolerated", () => {
    const known: Known = {
      inputs: { repo: "org/app" },
      steps: {
        ok: {
          status: "succeeded",
          output: '{"verdict":"FAIL","nested":{"count":3}}',
          tolerated: false,
        },
        plain: { status: "succeeded", output: "just text", tolerated: false },
        skip: { status: "skipped", output: '{"verdict":"PASS"}', tolerated: false },
        tol: { status: "failed", output: '{"verdict":"ERR"}', tolerated: true },
      },
    };
    expect(
      pipelineText.fill(
        "${{ inputs.repo }} ${{ steps.ok.status }} ${{ steps.ok.output.verdict }} ${{ steps.ok.output.nested.count }}",
        known,
      ),
    ).toEqual({
      ok: true,
      value: "org/app succeeded FAIL 3",
    });
    expect(pipelineText.fill("x:${{ steps.plain.output.field }}", known)).toEqual({
      ok: true,
      value: "x:",
    });
    expect(pipelineText.fill("s:${{ steps.skip.output }}:${{ steps.tol.output }}", known)).toEqual({
      ok: true,
      value: "s::",
    });
    expect(pipelineText.fill("${{ inputs.missing }}", emptyKnown)).toEqual({ ok: true, value: "" });
    expect(pipelineText.fill("${{ inputs.repo", known).ok).toBe(false);
  });

  test("matches handles equality, lists, not, skipped/tolerated/lost, and missing field errors", () => {
    const known: Known = {
      inputs: { env: "prod" },
      steps: {
        review: { status: "succeeded", output: '{"verdict":"FAIL"}', tolerated: false },
        plain: { status: "succeeded", output: "not json", tolerated: false },
        skipped: { status: "skipped", output: "", tolerated: false },
        tolerated: { status: "failed", output: '{"verdict":"OK"}', tolerated: true },
        lost: { status: "lost", output: "", tolerated: false },
      },
    };

    expect(pipelineText.matches({ "steps.review.output.verdict": "FAIL" }, known)).toEqual({
      ok: true,
      value: true,
    });
    expect(
      pipelineText.matches({ "steps.review.output.verdict": ["PASS", "FAIL"] }, known),
    ).toEqual({ ok: true, value: true });
    expect(pipelineText.matches({ "steps.review.output.verdict": { not: "PASS" } }, known)).toEqual(
      { ok: true, value: true },
    );
    expect(pipelineText.matches({ "steps.review.output.verdict": { not: "FAIL" } }, known)).toEqual(
      { ok: true, value: false },
    );
    expect(
      pipelineText.matches({ "inputs.env": "prod", "steps.review.output.verdict": "FAIL" }, known),
    ).toEqual({ ok: true, value: true });
    expect(
      pipelineText.matches({ "inputs.env": "dev", "steps.review.output.verdict": "FAIL" }, known),
    ).toEqual({ ok: true, value: false });

    // Status checks work on skipped/tolerated/lost.
    expect(pipelineText.matches({ "steps.skipped.status": "skipped" }, known)).toEqual({
      ok: true,
      value: true,
    });
    expect(pipelineText.matches({ "steps.lost.status": "lost" }, known)).toEqual({
      ok: true,
      value: true,
    });

    // Output fields on skipped, tolerated-failed, or lost never match, not even with `not`.
    expect(
      pipelineText.matches({ "steps.skipped.output.verdict": { not: "PASS" } }, known),
    ).toEqual({ ok: true, value: false });
    expect(
      pipelineText.matches({ "steps.tolerated.output.verdict": { not: "PASS" } }, known),
    ).toEqual({ ok: true, value: false });
    expect(pipelineText.matches({ "steps.lost.output.verdict": { not: "PASS" } }, known)).toEqual({
      ok: true,
      value: false,
    });

    // Succeeded step lacking the requested field is a problem, not false.
    expect(pipelineText.matches({ "steps.review.output.missing": "x" }, known).ok).toBe(false);
    expect(pipelineText.matches({ "steps.plain.output.verdict": "FAIL" }, known).ok).toBe(false);
  });

  test("1. optional input not given gives empty text in fill and compares as empty string in matches", () => {
    expect(pipelineText.fill("v:${{ inputs.opt }}", emptyKnown)).toEqual({ ok: true, value: "v:" });
    expect(pipelineText.matches({ "inputs.opt": "" }, emptyKnown)).toEqual({
      ok: true,
      value: true,
    });
    expect(pipelineText.matches({ "inputs.opt": "x" }, emptyKnown)).toEqual({
      ok: true,
      value: false,
    });
    expect(pipelineText.matches({ "inputs.opt": { not: "x" } }, emptyKnown)).toEqual({
      ok: true,
      value: true,
    });
  });

  test("2. fill returns empty text for every non-succeeded step output, including failed and lost", () => {
    const known: Known = {
      inputs: {},
      steps: {
        failed_hard: { status: "failed", output: '{"a":1}', tolerated: false },
        failed_tol: { status: "failed", output: '{"a":1}', tolerated: true },
        lost_step: { status: "lost", output: "partial", tolerated: false },
        skipped_step: { status: "skipped", output: "ignored", tolerated: false },
      },
    };
    expect(
      pipelineText.fill(
        "${{ steps.failed_hard.output }}|${{ steps.failed_hard.output.a }}|${{ steps.failed_tol.output }}|${{ steps.lost_step.output }}|${{ steps.skipped_step.output }}",
        known,
      ),
    ).toEqual({ ok: true, value: "||||" });
  });

  test("3. read never throws on unresolved alias, alias bomb, cyclic anchor, or non-JSON values", () => {
    const unresolved = pipelineText.read("version: 1\nname: Bad\nsteps: *nope\n");
    expect(unresolved.ok).toBe(false);

    const cyclic = pipelineText.read(
      `version: 1\nname: Cyclic\nsteps:\n  - id: a\n    type: agent\n    agent: claude\n    prompt: hi\n    output_schema: &s\n      self: *s\n`,
    );
    expect(cyclic.ok).toBe(false);

    const bomb = pipelineText.read(
      `version: 1\nname: Bomb\na: &a [x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]\nc: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]\nd: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c]\nsteps:\n  - id: s1\n    type: script\n    image: alpine\n    run: echo ok\n`,
    );
    expect(bomb.ok).toBe(false);

    const nanVal = pipelineText.read(
      `version: 1\nname: NaN\ninputs:\n  x: { type: number, default: .nan }\nsteps:\n  - id: s1\n    type: script\n    image: alpine\n    run: echo ok\n`,
    );
    expect(nanVal.ok).toBe(false);

    const infVal = pipelineText.read(
      `version: 1\nname: Inf\ninputs:\n  x: { type: number, default: .inf }\nsteps:\n  - id: s1\n    type: script\n    image: alpine\n    run: echo ok\n`,
    );
    expect(infVal.ok).toBe(false);
  });

  test("4. publish is only allowed inside a parallel group, at most once per group", () => {
    const outside = basePipeline({
      steps: [{ id: "s1", type: "script", image: "oven/bun:1", run: "echo 1", publish: true }],
    });
    expect(pipelineText.compile(outside).ok).toBe(false);

    const twoInGroup = basePipeline({
      steps: [
        {
          id: "g",
          parallel: [
            { id: "a", type: "script", image: "oven/bun:1", run: "echo a", publish: true },
            { id: "b", type: "script", image: "oven/bun:1", run: "echo b", publish: true },
          ],
        },
      ],
    });
    expect(pipelineText.compile(twoInGroup).ok).toBe(false);

    const oneInGroup = basePipeline({
      steps: [
        {
          id: "g",
          parallel: [
            { id: "a", type: "script", image: "oven/bun:1", run: "echo a", publish: true },
            { id: "b", type: "script", image: "oven/bun:1", run: "echo b" },
          ],
        },
      ],
    });
    expect(pipelineText.compile(oneInGroup).ok).toBe(true);
  });

  test("5. when on output field rejects agent without output_schema and unknown approval fields; allows use", () => {
    const agentNoSchema = basePipeline({
      steps: [
        { id: "a", type: "agent", agent: "claude", prompt: "hi" },
        {
          id: "b",
          type: "script",
          image: "oven/bun:1",
          when: { "steps.a.output.verdict": "PASS" },
          run: "echo b",
        },
      ],
    });
    expect(pipelineText.compile(agentNoSchema).ok).toBe(false);

    const approvalBadField = basePipeline({
      steps: [
        { id: "ok", type: "approval", message: "Sure?" },
        {
          id: "b",
          type: "script",
          image: "oven/bun:1",
          when: { "steps.ok.output.nope": "yes" },
          run: "echo b",
        },
      ],
    });
    expect(pipelineText.compile(approvalBadField).ok).toBe(false);

    const approvalGoodField = basePipeline({
      steps: [
        { id: "ok", type: "approval", message: "Sure?" },
        {
          id: "b",
          type: "script",
          image: "oven/bun:1",
          when: { "steps.ok.output.answer": "approved" },
          run: "echo b",
        },
      ],
    });
    expect(pipelineText.compile(approvalGoodField).ok).toBe(true);
  });

  test("6. matches checks every line even when an earlier line is false", () => {
    const known: Known = {
      inputs: { env: "dev" },
      steps: {
        review: { status: "succeeded", output: '{"verdict":"PASS"}', tolerated: false },
      },
    };
    const res = pipelineText.matches(
      { "inputs.env": "prod", "steps.review.output.missing": "x" },
      known,
    );
    expect(res.ok).toBe(false);
  });

  test("7. parseDuration refuses more than 365 days and unsafe numbers", () => {
    expect(parseDuration("365d")).toBe(365 * 86_400_000);
    expect(parseDuration("366d")).toBeUndefined();
    expect(parseDuration("365d1s")).toBeUndefined();
    expect(parseDuration("99999999999999999999s")).toBeUndefined();
  });

  test("8. write preserves exact text when unchanged, keeps flow style and blank lines, drops comment of removed first step", () => {
    const previous = `# header
version: 1
name: Styled

steps:
  # above first
  - id: first
    type: script
    image: oven/bun:1
    run: echo first

  # above second
  - { id: second, type: script, image: oven/bun:1, run: echo second }
`;
    const r = pipelineText.read(previous);
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    const unchanged = pipelineText.write(r.value, previous);
    expect(unchanged.yaml).toBe(previous);
    expect(unchanged.lostComments).toEqual([]);

    const withoutFirst: Pipeline = {
      ...r.value,
      steps: r.value.steps.filter((s) => s.id === "second"),
    };
    const updated = pipelineText.write(withoutFirst, previous);
    expect(updated.lostComments).toContain("above first");
    expect(updated.yaml).not.toContain("above first");
    expect(updated.yaml).toContain("above second");
    expect(updated.yaml).toContain("{ id: second");
  });

  test("9. env variable names must match ^[A-Za-z_][A-Za-z0-9_]*$", () => {
    const bad = basePipeline({
      steps: [
        { id: "s1", type: "script", image: "oven/bun:1", env: { "BAD-NAME": "1" }, run: "echo ok" },
      ],
    });
    expect(pipelineText.compile(bad).ok).toBe(false);

    const badDigit = basePipeline({
      steps: [
        { id: "s1", type: "script", image: "oven/bun:1", env: { "1ABC": "1" }, run: "echo ok" },
      ],
    });
    expect(pipelineText.compile(badDigit).ok).toBe(false);

    const good = basePipeline({
      steps: [
        { id: "s1", type: "script", image: "oven/bun:1", env: { _VALID_1: "1" }, run: "echo ok" },
      ],
    });
    expect(pipelineText.compile(good).ok).toBe(true);
  });

  test("12. envFits checks 100 KB per value and 1 MB total including name and value", () => {
    expect(envFits({ OK: "hello" })).toEqual({ ok: true, value: null });
    const overVal = envFits({ BIG: "a".repeat(100 * 1024 + 1) });
    expect(overVal.ok).toBe(false);
    if (!overVal.ok) expect(overVal.problems[0]?.text).toContain("BIG");

    // 11 * 100 KB would exceed 1 MB; test name counted toward total with 10 values of 100 KB +
    // large name total.
    const almost: Record<string, string> = {};
    for (let i = 0; i < 10; i++) almost[`VAR_${i}`] = "x".repeat(100 * 1024);
    almost.EXTRA = "y".repeat(25 * 1024);
    const overTotal = envFits(almost);
    expect(overTotal.ok).toBe(false);
  });
});

describe("PolicyRules", () => {
  const project = "01950000-0000-7000-8000-000000000001" as ProjectId;

  test("accepts approved script image and refuses unapproved image", () => {
    const c = pipelineText.compile(basePipeline());
    expect(c.ok).toBe(true);
    if (!c.ok) return;

    expect(
      policyRules.check(c.value, { project, trust: "trusted", images: ["oven/bun:1"] }).ok,
    ).toBe(true);
    const bad = policyRules.check(c.value, { project, trust: "trusted", images: ["node:22"] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.problems[0]?.at?.step).toBe("build");
  });

  test("untrusted runs refuse agent steps, secrets, and tools", () => {
    const p = basePipeline({
      steps: [
        {
          id: "s1",
          type: "script",
          image: "oven/bun:1",
          run: "echo 1",
          secrets: ["API_KEY"],
          tools: ["gh"],
        },
        { id: "a1", type: "agent", agent: "claude", prompt: "hi" },
      ],
    });
    const c = pipelineText.compile(p);
    expect(c.ok).toBe(true);
    if (!c.ok) return;

    const bad = policyRules.check(c.value, { project, trust: "untrusted", images: ["oven/bun:1"] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.problems.some((x) => x.at?.step === "s1" && x.at.field === "secrets")).toBe(true);
      expect(bad.problems.some((x) => x.at?.step === "s1" && x.at.field === "tools")).toBe(true);
      expect(bad.problems.some((x) => x.at?.step === "a1" && x.at.field === "type")).toBe(true);
    }
  });

  test("outside runs refuse generated repairs and approval steps", () => {
    const compiled = pipelineText.compile(
      basePipeline({
        steps: [
          {
            id: "check",
            type: "script",
            image: "oven/bun:1",
            run: "exit 1",
            fix: { agent: "claude", rounds: 1 },
          },
          { id: "permission", type: "approval", message: "Continue?" },
        ],
      }),
    );
    if (!compiled.ok) throw new Error("The pipeline did not compile.");
    expect(
      policyRules.check(compiled.value, { project, trust: "untrusted", images: ["oven/bun:1"] }),
    ).toMatchObject({
      ok: false,
      problems: expect.arrayContaining([
        expect.objectContaining({ at: { step: "check-fix-1", field: "type" } }),
        expect.objectContaining({ at: { step: "permission", field: "type" } }),
      ]),
    });
    expect(
      pipelineText.read(
        "version: 1\nname: Caller\nsteps: [{id: child, type: pipeline, pipeline: release}]",
      ),
    ).toMatchObject({ ok: false });
  });
});

describe("Round-trip property test", () => {
  const mulberry32 = (seed: number) => () => {
    seed += 0x6d2b79f5;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  function randomPipeline(seed: number): Pipeline {
    const rng = mulberry32(seed);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)] as T;
    const inputCount = Math.floor(rng() * 3);
    const inputs: Record<
      string,
      { type: "string" | "number" | "boolean"; required?: boolean; default?: Value }
    > = {};
    const inputNames: string[] = [];
    for (let i = 0; i < inputCount; i++) {
      const name = `in_${i}`;
      inputNames.push(name);
      const type = pick(["string", "number", "boolean"] as const);
      const def: Value = type === "string" ? `val_${i}` : type === "number" ? i : i % 2 === 0;
      inputs[name] = rng() > 0.5 ? { type, required: true } : { type, default: def };
    }

    const steps: (Step | Group)[] = [];
    const earlier: string[] = [];
    const makeStep = (id: string, canRef: string[]): Step => {
      const kind = pick(["script", "agent", "approval"] as const);
      const when =
        canRef.length > 0 && rng() > 0.5
          ? {
              [`steps.${pick(canRef)}.status`]: pick([
                "succeeded",
                ["succeeded", "skipped"],
                { not: "failed" },
              ]),
            }
          : undefined;
      if (kind === "script") {
        const s: Step = {
          id,
          type: "script",
          image: pick(["oven/bun:1", "alpine:3.20"]),
          run: rng() > 0.5 ? "echo ok" : "echo line1\necho line2",
          ...(when && { when }),
          ...(rng() > 0.5 && { retry: Math.floor(rng() * 4) }),
          ...(rng() > 0.5 && { replay_safe: true }),
          ...(inputNames.length > 0 &&
            rng() > 0.5 && { env: { VAL: `\${{ inputs.${pick(inputNames)} }}` } }),
        };
        return s;
      }
      if (kind === "agent") {
        const prompt =
          canRef.length > 0 && rng() > 0.5
            ? `Check \${{ steps.${pick(canRef)}.output }}`
            : "Do work";
        return {
          id,
          type: "agent",
          ...(rng() > 0.5
            ? { agent: pick(["claude", "codex", "opencode"]) }
            : { use: "reviewer@1" }),
          prompt,
          ...(when && { when }),
          ...(rng() > 0.5 && { timeout: pick(["15m", "2h", "1h30m"]) }),
          ...(rng() > 0.5 && {
            interaction: { permissions: pick(["allow", "ask"] as const), timeout: "24h" },
          }),
        };
      }
      return {
        id,
        type: "approval",
        message: "Approve?",
        ...(when && { when }),
        ...(canRef.length > 0 && rng() > 0.5 && { show: [`steps.${pick(canRef)}.output`] }),
        ...(rng() > 0.5 && { on_reject: pick(["fail", "continue"] as const) }),
      };
    };

    const items = 1 + Math.floor(rng() * 4);
    let idx = 0;
    for (let i = 0; i < items; i++) {
      if (rng() > 0.65) {
        const gid = `g${idx++}`;
        const count = 1 + Math.floor(rng() * 3);
        const parallel: Step[] = [];
        const groupIds: string[] = [];
        for (let j = 0; j < count; j++) {
          const sid = `s${idx++}`;
          parallel.push(makeStep(sid, earlier));
          groupIds.push(sid);
        }
        steps.push({ id: gid, parallel, ...(rng() > 0.5 && { fail_fast: true }) });
        earlier.push(...groupIds);
      } else {
        const sid = `s${idx++}`;
        steps.push(makeStep(sid, earlier));
        earlier.push(sid);
      }
    }

    return {
      version: 1,
      name: `Random ${seed}`,
      ...(inputNames.length > 0 && { inputs }),
      ...(inputNames.length > 0 &&
        rng() > 0.5 && {
          workspace: { connection: "gh", repo: `\${{ inputs.${pick(inputNames)} }}`, ref: "main" },
        }),
      ...(inputNames.length > 0 &&
        rng() > 0.5 && {
          concurrency: {
            key: `\${{ inputs.${pick(inputNames)} }}`,
            on_conflict: pick(["cancel_previous", "queue", "skip"] as const),
          },
        }),
      steps,
    };
  }

  test("write then read gives the same pipeline for 50 random pipelines, including edits over previous YAML", () => {
    for (let seed = 1; seed <= 50; seed++) {
      const generated = randomPipeline(seed);
      const written = pipelineText.write(generated);
      expect(written.lostComments).toEqual([]);
      const readBack = pipelineText.read(written.yaml);
      expect(readBack.ok).toBe(true);
      if (!readBack.ok) continue;
      expect(readBack.value).toEqual(generated);

      // Rewriting unchanged over its own YAML produces exact same text.
      const unchanged = pipelineText.write(generated, written.yaml);
      expect(unchanged.yaml).toBe(written.yaml);
      expect(unchanged.lostComments).toEqual([]);

      // Apply a mutation: change name, remove last step if >1, or swap two members inside a
      // parallel group.
      const moveMembers = (p: Pipeline): Pipeline => {
        const idx = p.steps.findIndex((item) => "parallel" in item && item.parallel.length > 1);
        if (idx === -1) return { ...p, name: `Moved ${seed}` };
        const steps = p.steps.map((item, i) => {
          if (i !== idx || !("parallel" in item)) return item;
          return { ...item, parallel: [...item.parallel].reverse() };
        });
        return { ...p, steps };
      };
      const mutated: Pipeline =
        seed % 3 === 0
          ? { ...generated, name: `Updated ${seed}` }
          : seed % 3 === 1 && generated.steps.length > 1
            ? { ...generated, steps: generated.steps.slice(0, -1) }
            : moveMembers(generated);
      const rewritten = pipelineText.write(mutated, written.yaml);
      const reread = pipelineText.read(rewritten.yaml);
      expect(reread.ok).toBe(true);
      if (reread.ok) expect(reread.value).toEqual(mutated);
    }
  });
});

test("reuse is accepted for writable scripts with file patterns and without results or credentials", () => {
  const reuse = "    reuse: { files: [bun.lock, 'packages/*/package.json'] }\n";
  const yaml = (step: string, later = "") =>
    `version: 1\nname: Dependencies\nsteps:\n${step}${reuse}${later}`;
  const script = "  - id: install\n    type: script\n    image: alpine:3\n    run: bun install\n";
  expect(pipelineText.read(yaml(script))).toMatchObject({ ok: true });
  expect(
    pipelineText.read(
      yaml(script.replace("run: bun install", 'run: "bun install # RUNVO_OUTPUT is unused"')),
    ),
  ).toMatchObject({ ok: true });
  for (const [text, problem] of [
    [yaml(`${script}    secrets: [TOKEN]\n`), "secrets"],
    [yaml(`${script}    workspace: read_only\n`), "writable workspace"],
    [
      yaml(
        "  - id: install\n    type: agent\n    agent: claude\n    prompt: Install dependencies\n",
      ),
      "Only script steps",
    ],
    [
      yaml(
        script,
        '  - id: next\n    type: script\n    image: alpine:3\n    run: echo ready\n    env: { BASE: "${{ steps.install.output }}" }\n',
      ),
      "cannot provide output",
    ],
    [yaml(script).replace("bun.lock", "../bun.lock"), "workspace-relative"],
    [yaml(script).replace("bun.lock, 'packages/*/package.json'", ""), "at least"],
  ] as const) {
    const read = pipelineText.read(text);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.problems.map(({ text }) => text).join(" ")).toContain(problem);
  }
});
