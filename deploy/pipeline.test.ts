import { expect, test } from "bun:test";
import { pipelineText } from "@runvo/core";

test("Deploy Runvo ends at an approval showing the proof", async () => {
  const yaml = await Bun.file(new URL("../plan/pipelines/deploy.yml", import.meta.url)).text();
  const parsed = pipelineText.read(yaml);
  if (!parsed.ok) throw Error(parsed.problems.map(({ text }) => text).join("\n"));
  const compiled = pipelineText.compile(parsed.value);
  expect(compiled.ok).toBe(true);
  expect(parsed.value).toMatchObject({
    name: "Deploy Runvo",
    concurrency: { key: "deploy-runvo", on_conflict: "cancel_previous" },
    steps: [
      { id: "fetch", type: "script" },
      { id: "rehearsal", type: "script" },
      { id: "proof", type: "script" },
      { id: "deploy", type: "approval", show: ["steps.proof.output"] },
    ],
  });
});

const from = "a".repeat(40);
const target = "b".repeat(40);
const direct = "c".repeat(40);
const runId = "019b0000-0000-7000-8000-000000000001";
const runBegin = Date.parse("2026-12-30T10:00:00Z");

async function script(
  id: string,
  env: Record<string, string>,
  github: (path: string, query: URLSearchParams) => unknown,
) {
  const parsed = pipelineText.read(
    await Bun.file(new URL("../plan/pipelines/deploy.yml", import.meta.url)).text(),
  );
  if (!parsed.ok) throw Error("Invalid deploy pipeline.");
  const step = parsed.value.steps.find((step) => "id" in step && step.id === id);
  if (!step || !("type" in step) || step.type !== "script") throw Error("Missing script.");
  const source = step.run.split("<<'SCRIPT'\n")[1]?.split("\nSCRIPT")[0];
  if (!source) throw Error("Missing Node script.");
  let output = "";
  let error = "";
  let now = runBegin + 1000;
  const imports = {
    fs: {
      writeFileSync: (_path: string, value: string) => {
        output = value;
      },
      mkdtempSync: () => "fixture-directory",
      rmSync: () => {},
    },
    child_process: {
      execFileSync: (_command: string, args: string[]) =>
        args[0] === "diff" ? "packages/db/src/migrations/999.sql\n" : "",
    },
    path: { join: (...parts: string[]) => parts.join("/") },
    os: { tmpdir: () => "/tmp" },
  };
  const execute = new Function(
    "process",
    "fetch",
    "console",
    "require",
    "Date",
    "setTimeout",
    `return ${source}`,
  );
  await execute(
    {
      env: {
        RUNVO_OUTPUT: "output",
        RUNVO_RUN_BEGIN: String(runBegin),
        RUNVO_RUN_ID: runId,
        DEPLOY_STATUS_PUBLISHER: "watcher",
        ...env,
      },
    },
    async (address: string, options: RequestInit) => {
      expect(options.redirect).toBe("error");
      expect(options.signal).toBeInstanceOf(AbortSignal);
      const url = new URL(address);
      expect(url.origin).toBe("https://api.github.com");
      return Response.json(
        github(url.pathname.replace("/repos/highercomve/runvo/", ""), url.searchParams),
      );
    },
    {
      error: (text: string) => {
        error = text;
      },
    },
    (name: keyof typeof imports) => imports[name],
    { now: () => now, parse: Date.parse },
    (ready: () => void, ms: number) => {
      now += ms;
      ready();
    },
  );
  return { output, error };
}

test("the rehearsal step ignores an older success and explains the fresh failure", async () => {
  const binding = {
    creator: { login: "watcher" },
    target_url: `https://github.com/highercomve/runvo/commit/${target}#runvo-${runId}`,
  };
  const stale = {
    ...binding,
    context: "update-rehearsal",
    state: "success",
    created_at: "2026-12-30T09:59:59Z",
    description: `from ${from.slice(0, 12)} passed`,
  };
  const fresh = {
    ...binding,
    context: "update-rehearsal",
    state: "failure",
    created_at: "2026-12-30T10:00:01Z",
    description: "runner did not start",
  };
  const staleOnly = await script("rehearsal", { COMMIT: target }, (path) => {
    expect(path).toBe(`commits/${target}/statuses`);
    return [stale];
  });
  expect(staleOnly.error).toContain("within 40 minutes");
  expect(staleOnly.output).toBe("");
  const failed = await script("rehearsal", { COMMIT: target }, () => [stale, fresh]);
  expect(failed.error).toContain("runner did not start");
  expect(failed.output).toBe("");
  const competing = { ...fresh, state: "success", description: "from 123456789abc passed" };
  const marks = [
    { ...competing, creator: { login: "other" } },
    { ...competing, target_url: binding.target_url + "0" },
  ];
  expect((await script("rehearsal", { COMMIT: target }, () => marks)).error).toContain(
    "within 40 minutes",
  );
  const passed = await script("rehearsal", { COMMIT: target }, () => [
    ...marks,
    { ...fresh, state: "success", description: stale.description },
  ]);
  expect(JSON.parse(passed.output)).toMatchObject({ from: from.slice(0, 12) });
});

test("proof names the change, links its last validation and reports missing evidence", async () => {
  const head = "d".repeat(40);
  const pr = {
    number: 7,
    title: "Test a change",
    base: { ref: "main" },
    head: { sha: head },
    merged_at: "2026-12-29",
    merge_commit_sha: target,
  };
  const paths: Record<string, unknown> = {
    [`commits/${from.slice(0, 12)}`]: { sha: from },
    [`compare/${from}...${target}`]: {
      behind_by: 0,
      total_commits: 2,
      commits: [{ sha: direct }, { sha: target }],
    },
    [`commits/${direct}/pulls`]: [],
    [`commits/${target}/pulls`]: [pr],
    "issues/7/comments": [
      {
        id: 8,
        author_association: "OWNER",
        body: `## Validation: Does not do what was asked\n\n<!-- validated ${head} -->`,
      },
      {
        id: 9,
        author_association: "OWNER",
        body: `## Validation: Does what was asked\n\n<!-- validated ${head} -->`,
      },
      {
        id: 10,
        author_association: "NONE",
        body: `## Validation: Does not do what was asked\n\n<!-- validated ${head} -->`,
      },
    ],
    [`commits/${head}/statuses`]: [{ context: "docker-tests", state: "success" }],
  };
  const { output, error } = await script(
    "proof",
    { FROM: from.slice(0, 12), TO: target, REHEARSAL: `from ${from.slice(0, 12)} passed` },
    (path) => paths[path],
  );
  expect(error).toBe("");
  expect(output).toContain(`From ${from} to ${target}`);
  expect(output).toContain("Rehearsal passed");
  expect(output).toContain("The databases change: going back means restoring the backup");
  expect(output).toContain("#7 Test a change");
  expect(output).toContain(
    "met — ## Validation: Does what was asked https://github.com/highercomve/runvo/pull/7#issuecomment-9",
  );
  expect(output).toContain("docker-tests: success");
  expect(output).toContain(`Not checked:\n- ${direct} has no merged pull request in this range.`);
  paths["issues/7/comments"] = [];
  paths[`commits/${head}/statuses`] = [];
  const missing = await script(
    "proof",
    { FROM: from.slice(0, 12), TO: target, REHEARSAL: `from ${from.slice(0, 12)} passed` },
    (path) => paths[path],
  );
  expect(missing.output).toContain("No Validation line for #7.");
  expect(missing.output).toContain("No docker-tests status for #7.");
});

test("fetch checks ancestry against the main commit it checked out", async () => {
  const checked = await script("fetch", { MAIN: target, COMMIT: from }, (path) => {
    expect(path).toBe("compare/" + from + "..." + target);
    return { behind_by: 0 };
  });
  expect(checked.error).toBe("");
  expect(JSON.parse(checked.output)).toMatchObject({ commit: from });
});

test("proof visits the last page of a large comparison and catches a repeated page", async () => {
  const commits = [
    ...Array.from({ length: 250 }, (_, i) => ({ sha: i.toString(16).padStart(40, "0") })),
    { sha: target },
  ];
  const head = "d".repeat(40);
  const pr = {
    number: 7,
    title: "Last merge",
    base: { ref: "main" },
    head: { sha: head },
    merged_at: "2026-12-29",
    merge_commit_sha: target,
  };
  for (const repeats of [false, true]) {
    const pages: number[] = [];
    const { output, error } = await script(
      "proof",
      { FROM: from.slice(0, 12), TO: target },
      (path, query) => {
        if (path.startsWith("compare/")) {
          const page = Number(query.get("page"));
          pages.push(page);
          if (pages.length > 3) throw Error("Too many comparison requests");
          const offset = repeats ? 0 : (page - 1) * 100;
          return {
            behind_by: 0,
            total_commits: commits.length,
            commits: commits.slice(offset, offset + 100),
          };
        }
        if (path === "commits/" + from.slice(0, 12)) return { sha: from };
        return path.endsWith("/pulls") ? [pr] : [];
      },
    );
    if (repeats) {
      expect(pages).toEqual([1, 2]);
      expect(output).toContain("Could not list the full commit range.");
    } else {
      expect(error).toBe("");
      expect(pages).toEqual([1, 2, 3]);
      expect(output).toContain("Last merge");
      expect(output).not.toContain("Could not list the full commit range.");
    }
  }
});

test.each([80, 300])(
  "a proof of %i pull requests names every one of them and counts what is missing",
  async (many) => {
    const commits = Array.from({ length: many }, (_, i) => ({
      sha: (i === many - 1 ? target : (i + 1).toString(16).padStart(40, "0")) as string,
    }));
    const prs = new Map(
      commits.map(({ sha }, i) => [
        sha,
        {
          number: i + 1,
          title: `Change ${i + 1} ${"with a long title ".repeat(8)}`,
          base: { ref: "main" },
          head: { sha: "f" + sha.slice(1) },
          merged_at: "2026-12-29",
          merge_commit_sha: sha,
        },
      ]),
    );
    const { output, error } = await script(
      "proof",
      { FROM: from.slice(0, 12), TO: target, REHEARSAL: "from there passed" },
      (path, query) => {
        if (path.startsWith("compare/"))
          return {
            behind_by: 0,
            total_commits: many,
            commits: commits.slice(
              (Number(query.get("page")) - 1) * 100,
              Number(query.get("page")) * 100,
            ),
          };
        if (path === "commits/" + from.slice(0, 12)) return { sha: from };
        const pulls = /^commits\/(\w+)\/pulls$/.exec(path);
        if (pulls?.[1]) return [prs.get(pulls[1])];
        const comments = /^issues\/(\d+)\/comments$/.exec(path);
        if (comments)
          return Number(comments[1]) === 1
            ? []
            : [
                {
                  id: 9,
                  author_association: "OWNER",
                  body: `## Validation: Does what was asked\n\n<!-- validated ${prs.get(commits[Number(comments[1]) - 1]?.sha ?? "")?.head.sha} -->`,
                },
              ];
        return path.endsWith("/statuses") ? [{ context: "docker-tests", state: "success" }] : [];
      },
    );
    expect(error).toBe("");
    expect(output.length).toBeLessThanOrEqual(20_000);
    for (let number = 1; number <= many; number++)
      expect(output).toMatch(
        new RegExp(
          `^#${number} .*— ${number === 1 ? "no validation" : "met"}, docker-tests: success$`,
          "m",
        ),
      );
    expect(output).toContain("Not checked:\n- No Validation line for a pull request. (1: #1)");
    expect(output).toContain("Rehearsal passed");
  },
);
