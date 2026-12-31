import type { ExampleNeed, PipelineExample } from "@runvo/api";
import type { AgentStep } from "@runvo/core";
import { tryApp } from "./try-app";

type Choice = Pick<AgentStep, "agent" | "pick_from">;
type Need = Omit<ExampleNeed, "missing">;
type Provider = "github" | "gitlab";
type Example = Omit<PipelineExample, "needs"> & { needs: Need[] };

const value = (path: string) => `\${{ ${path} }}`;
const githubWorkspace = `repo: "${value("inputs.repo")}", ref: "${value("inputs.base")}"`;

const repoInputs = `  repo: { type: string, required: true }
  base: { type: string, default: main }`;

const changeInputs = `${repoInputs}
  branch: { type: string, required: true }`;

const agent = (id: string, choice: Choice, prompt: string, fields = {}, indent = "  ") => {
  const settings = { type: "agent", ...choice, timeout: "20m", max_tool_calls: 80, ...fields };
  return [
    `${indent}- id: ${id}`,
    ...Object.entries(settings).map(([key, val]) => `${indent}  ${key}: ${JSON.stringify(val)}`),
    `${indent}  prompt: >-`,
    ...prompt.split("\n").map((line) => `${indent}    ${line}`),
  ].join("\n");
};

const githubRepo = `test "$REPO" = "$(printf '%s\\n' "$REPO" | grep -Ex '^https://github[.]com/[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+')" &&
        case "$REPO" in */.|*/..) false;; esac || { echo "Enter a GitHub.com repository address without a trailing slash."; exit 1; }`;

const base = (change: boolean) => `  - id: base
    type: script
    image: node:24
    workspace: read_only
    timeout: 1m
    env: { REPO: "${value("inputs.repo")}"${change ? `, BRANCH: "${value("inputs.branch")}", TARGET: "${value("inputs.base")}"` : ""} }
    run: |
      set -eu
      ${githubRepo}${
        change
          ? `
      git check-ref-format "refs/heads/$BRANCH"
      case "$TARGET" in -*) echo "Enter a base branch name."; exit 1;; esac
      git check-ref-format "refs/heads/$TARGET"`
          : ""
      }
      git rev-parse HEAD > "$RUNVO_OUTPUT"`;

const check = `  - id: check
    type: script
    image: node:24
    timeout: 10m
    env: { COMMAND: "${value("inputs.check")}" }
    run: sh -eu -c "$COMMAND"`;

const pullRequest = `  - id: patch
    type: script
    image: node:24
    timeout: 2m
    env: { BASE: "${value("steps.base.output")}" }
    run: |
      set -eu
      patch=$(mktemp)
      trap 'rm -f "$patch"' EXIT
      git add -A
      git diff --cached --binary --no-ext-diff --no-textconv "$(printf '%s' "$BASE" | tr -d '\\n')" > "$patch"
      test "$(wc -c < "$patch")" -le 75000 || { echo "The patch must be at most 75 KB."; exit 1; }
      node -e '
        const fs = require("node:fs"), patch = fs.readFileSync(process.argv[1]);
        fs.writeFileSync(process.env.RUNVO_OUTPUT, JSON.stringify({ changed: patch.length > 0, patch: patch.toString("base64") }));
      ' "$patch"
  # Apply the patch to a fresh Git index so the login never sees agent files or hooks.
  - id: pull_request
    type: script
    image: node:24
    timeout: 5m
    workspace: none
    tools: [gh]
    when: { steps.patch.output.changed: true }
    env: { REPO: "${value("inputs.repo")}", BRANCH: "${value("inputs.branch")}", TARGET: "${value("inputs.base")}", BASE: "${value("steps.base.output")}", PATCH: "${value("steps.patch.output.patch")}" }
    run: |
      set -eu
      ${githubRepo}
      git check-ref-format "refs/heads/$BRANCH"
      case "$TARGET" in -*) echo "Enter a base branch name."; exit 1;; esac
      git check-ref-format "refs/heads/$TARGET"
      folder=$(mktemp -d)
      trap 'rm -rf "$folder"' EXIT
      cd "$folder"
      git init -q
      g() { git -c core.hooksPath=/dev/null -c http.followRedirects=false "$@"; }
      g fetch -q --depth=1 --no-tags "$REPO" "$(printf '%s' "$BASE" | tr -d '\\n')"
      g update-ref HEAD FETCH_HEAD
      g read-tree HEAD
      printf '%s' "$PATCH" | base64 -d > change.patch
      g apply --cached --binary change.patch
      # A retry with the same patch produces the same commit.
      date=$(g show -s --format=%cI HEAD)
      GIT_AUTHOR_DATE="$date" GIT_COMMITTER_DATE="$date" \\
        g -c user.name=Runvo -c user.email=runvo@localhost commit -qm "Changes from Runvo"
      ref="refs/heads/$BRANCH"
      remote=$(g ls-remote --refs "$REPO" "$ref")
      tip=$(printf '%s\\n' "$remote" | awk -v ref="$ref" '$2 == ref {print $1}')
      if [ "$tip" != "$(g rev-parse HEAD)" ]; then
        g push --force-with-lease="$ref:" "$REPO" "HEAD:$ref"
      fi
      repo=$(printf '%s' "$REPO" | cut -d/ -f3-)
      gh pr list -R "$repo" --base="$TARGET" --head="$BRANCH" --json url,isCrossRepository --jq 'map(select(.isCrossRepository | not))[0].url // empty' > "$RUNVO_OUTPUT"
      if [ ! -s "$RUNVO_OUTPUT" ]; then
        gh pr create -R "$repo" --base="$TARGET" --head="$BRANCH" --title "Changes from Runvo" \\
          --body "Prepared and checked by Runvo." > "$RUNVO_OUTPUT"
      fi`;

const readyAgent: Need = { kind: "agent", name: "an agent" };
const githubTool: Need = { kind: "tool", name: "GitHub" };
const gitlabTool: Need = { kind: "tool", name: "GitLab" };
const githubConnection: Need = { kind: "connection", name: "GitHub" };
const gitlabConnection: Need = { kind: "connection", name: "GitLab" };
const trustedRepo: Need = { kind: "repository", name: "trusted repository" };
const releaseSecret: Need = { kind: "secret", name: "GITHUB_TOKEN" };
const code = "Build and fix";
const review = "Review and release";
const learn = "Research and improve";
const basics = "Start small";
const text = (id: string) => value(`steps.${id}.output`);
const readOnly = { workspace: "read_only" };
const noWorkspace = { workspace: "none" };

const research = (choice: Choice) => `  - id: sources
    type: script
    image: node:24
    workspace: none
    network: [api.crossref.org]
    timeout: 1m
    env: { TOPIC: "${value("inputs.topic")}", NODE_USE_ENV_PROXY: "1" }
    run: |
      node -e '
        const query = new URLSearchParams({ query: process.env.TOPIC, rows: "5", select: "title,URL" });
        fetch("https://api.crossref.org/works?" + query).then(async response => {
          if (!response.ok) throw Error("The source search failed.");
          const { message } = await response.json();
          require("node:fs").writeFileSync(process.env.RUNVO_OUTPUT, JSON.stringify(message.items));
        }).catch(error => { console.error(error.message); process.exitCode = 1; });
      '
${agent("plan", choice, `Plan how to address ${value("inputs.topic")}.\nCite relevant sources and say what is uncertain.\nSources: ${text("sources")}`, noWorkspace)}
${agent("critique", choice, `Critique this plan independently.\nCheck whether the sources support the claims and identify gaps: ${text("plan")}`, noWorkspace)}
${agent("learn", choice, `Use remember to suggest durable findings with source links.\nPlan: ${text("plan")}\nCritique: ${text("critique")}\nSources: ${text("sources")}`, { ...noWorkspace, knowledge: "suggest" })}`;

const readRequest = (provider: Provider) => `  - id: ${provider}_diff
    type: script
    image: node:24
    workspace: none
    timeout: 3m
    tools: [${provider === "github" ? "gh" : "glab"}]
    when: { steps.address.output.provider: ${provider} }
    env: { REPO: "${value("steps.address.output.repo")}", NUMBER: "${value("steps.address.output.number")}" }
    run: |
      set -eu
      ${provider === "github" ? 'gh pr diff "$NUMBER" -R "$REPO"' : 'glab mr diff "$NUMBER" -R "$REPO" --color=never'} > "$RUNVO_OUTPUT"
      test "$(wc -c < "$RUNVO_OUTPUT")" -le 100000 || { echo "The diff must be at most 100 KB."; exit 1; }`;

const reviewText = (gitlab: boolean) =>
  gitlab
    ? `  - id: comment_text
    type: script
    image: node:24
    workspace: none
    timeout: 1m
    env: { PROVIDER: "${value("steps.address.output.provider")}", TEXT: "${text("join")}" }
    run: |
      if [ "$PROVIDER" = gitlab ]; then
        # Escape leading slashes so paths and quick actions are displayed as text.
        printf '%s' "$TEXT" | sed 's|^\\([[:space:]]*\\)/|\\1\\\\/|' > "$RUNVO_OUTPUT"
      else
        printf '%s' "$TEXT" > "$RUNVO_OUTPUT"
      fi
`
    : "";

const postReview = (provider: Provider, comment: string) => `  - id: ${provider}_comment
    type: script
    image: node:24
    workspace: none
    timeout: 2m
    tools: [${provider === "github" ? "gh" : "glab"}]
    when: { steps.address.output.provider: ${provider}, steps.approve.output.answer: approved }
    env: { REPO: "${value("steps.address.output.repo")}", NUMBER: "${value("steps.address.output.number")}", TEXT: "${comment}" }
    run: ${provider === "github" ? 'gh pr comment "$NUMBER" -R "$REPO" --body "$TEXT"' : 'glab mr note "$NUMBER" -R "$REPO" --message "$TEXT"'} > "$RUNVO_OUTPUT"`;

function catalogue(
  choice: Choice,
  connection: string,
  providers: Provider[],
  gitlabHost: string,
): Example[] {
  const github = providers.includes("github");
  const gitlab = providers.includes("gitlab");
  const providerName = github && gitlab ? "GitHub or GitLab" : github ? "GitHub" : "GitLab";
  const checkout = connection === "public" ? [] : [githubConnection];
  const comment = gitlab ? "comment_text" : "join";
  const diffs = providers.map((provider) => text(provider + "_diff")).join("");
  return [
    {
      name: "Build a feature",
      group: code,
      about:
        "Plan and build a change, fix what two reviewers find, run a check, and open a GitHub pull request.",
      needs: [readyAgent, githubTool, ...checkout, trustedRepo],
      yaml: `version: 1
name: Build a feature
inputs:
${changeInputs}
  check: { type: string, required: true }
  task: { type: string, required: true }
workspace: { connection: ${JSON.stringify(connection)}, ${githubWorkspace} }
steps:
${base(true)}
${agent("plan", choice, `Read the project and plan the change: ${value("inputs.task")}`, readOnly)}
${agent("build", choice, `Implement and test this plan. Leave the changes uncommitted: ${text("plan")}`)}
  - id: reviews
    parallel:
${agent("correctness", choice, `Review the change from ${text("base")} for bugs and missing tests.\nGive a yes or no verdict with evidence.\nTask: ${value("inputs.task")}`, readOnly, "      ")}
${agent("maintainability", choice, `Review the change from ${text("base")} for avoidable complexity.\nGive a yes or no verdict with evidence.\nTask: ${value("inputs.task")}`, readOnly, "      ")}
${agent("fix", choice, `Verify and fix valid review findings.\nLeave any changes uncommitted.\nCorrectness: ${text("correctness")}\nMaintainability: ${text("maintainability")}`)}
${check}
${pullRequest}
`,
    },
    {
      name: "Fix a failing check",
      group: code,
      about:
        "Run a command, try up to two repairs if it fails, and open a GitHub pull request after it passes.",
      needs: [readyAgent, githubTool, ...checkout, trustedRepo],
      yaml: `version: 1
name: Fix a failing check
inputs:
${changeInputs}
  check: { type: string, required: true }
workspace: { connection: ${JSON.stringify(connection)}, ${githubWorkspace} }
steps:
${base(true)}
${check}
    fix: ${JSON.stringify({ ...choice, rounds: 2, timeout: "20m", max_tool_calls: 80, prompt: "Fix the underlying cause. Keep the check intact and the changes uncommitted." })}
${pullRequest}
`,
    },
    {
      name: "Review a pull request",
      group: review,
      about: `Review a ${providerName} change from its address, then ask before posting one combined comment.`,
      needs: [
        readyAgent,
        ...providers.map((provider) => (provider === "github" ? githubTool : gitlabTool)),
        ...providers.map((provider) =>
          provider === "github" ? githubConnection : gitlabConnection,
        ),
      ],
      offer: "pull_request",
      yaml: `version: 1
name: Review a pull request
inputs:
  pr_url: { type: string, required: true }
concurrency: { key: "${value("inputs.pr_url")}", on_conflict: queue }
steps:
  - id: address
    type: script
    image: node:24
    workspace: none
    timeout: 1m
    env: { URL: "${value("inputs.pr_url")}", GITHUB_HOST: "${github ? "github.com" : ""}", GITLAB_HOST: ${JSON.stringify(gitlab ? gitlabHost : "")} }
    run: |
      node -e '
        const url = URL.parse(process.env.URL), gitlab = "https://" + process.env.GITLAB_HOST;
        const gh = process.env.GITHUB_HOST && url?.origin === "https://" + process.env.GITHUB_HOST && /^\\/([\\w-]+\\/[\\w.-]+)\\/pull\\/([1-9]\\d*)$/.exec(url.pathname);
        const gl = process.env.GITLAB_HOST && url?.origin === gitlab && /^\\/((?:[\\w-][\\w.-]*\\/)+[\\w-][\\w.-]*)\\/-\\/merge_requests\\/([1-9]\\d*)$/.exec(url.pathname);
        const match = gh || gl;
        if (!match || url.username || url.password) { console.error("Enter a pull request address for " + [process.env.GITHUB_HOST, process.env.GITLAB_HOST].filter(Boolean).join(" or ") + "."); process.exit(1); }
        const repo = (gh ? "github.com" : gitlab) + "/" + match[1];
        require("node:fs").writeFileSync(process.env.RUNVO_OUTPUT, JSON.stringify({ provider: gh ? "github" : "gitlab", repo, number: match[2] }));
      '
${providers.map(readRequest).join("\n")}
  - id: reviews
    parallel:
${agent("behavior", choice, `Review this diff for correctness and missing tests: ${diffs}`, noWorkspace, "      ")}
${agent("maintenance", choice, `Review this diff for readability and maintainability: ${diffs}`, noWorkspace, "      ")}
${agent("join", choice, `Write one review comment without slash commands.\nCombine and deduplicate these findings: ${text("behavior")} ${text("maintenance")}`, noWorkspace)}
${reviewText(gitlab)}  - { id: approve, type: approval, message: Post this review comment?, show: [steps.${comment}.output], interaction: { timeout: 24h } }
${providers.map((provider) => postReview(provider, text(comment))).join("\n")}
`,
    },
    {
      name: "Try to break it",
      group: review,
      about:
        "Let an agent plan a browser walk, then run it in your app at phone and desktop widths.",
      needs: [readyAgent, ...checkout, trustedRepo],
      yaml: `version: 1
name: Try to break it
inputs:
${repoInputs}
  definition: { type: string, default: "Try the main tasks in the app." }
  # Runs in Playwright's image with Node and npm, for example: npm ci && npm start
  start: { type: string, required: true }
  address: { type: string, required: true }
workspace: { connection: ${JSON.stringify(connection)}, ${githubWorkspace} }
steps:
${tryApp(choice.agent ? `agent: ${JSON.stringify(choice.agent)}` : choice.pick_from ? `pick_from: ${JSON.stringify(choice.pick_from)}` : "")}
`,
    },
    {
      name: "Release notes",
      group: review,
      about:
        "Draft notes from a public GitHub repository’s commits since its last tag and approve before publishing.",
      needs: [readyAgent, releaseSecret, trustedRepo],
      yaml: `version: 1
name: Release notes
inputs:
${repoInputs}
  tag: { type: string, required: true }
workspace: { connection: public, ${githubWorkspace} }
steps:
${base(false)}
  - id: commits
    type: script
    image: node:24
    timeout: 5m
    network: [github.com]
    run: |
      set -eu
      if [ "$(git rev-parse --is-shallow-repository)" = true ]; then set -- --unshallow; fi
      git fetch "$@" --tags origin "$(git rev-parse HEAD)"
      tag=$(git describe --tags --abbrev=0 HEAD) || { echo "Create an initial tag first."; exit 1; }
      git log --format='%h %s' "$tag..HEAD" > "$RUNVO_OUTPUT"
      test -s "$RUNVO_OUTPUT" || { echo "There are no commits since the last tag."; exit 1; }
      test "$(wc -c < "$RUNVO_OUTPUT")" -le 100000 || { echo "The commit list must be at most 100 KB."; exit 1; }
${agent("notes", choice, `Write release notes for ${value("inputs.tag")} from these commits: ${text("commits")}`, noWorkspace)}
  - { id: approve, type: approval, message: "Publish release ${value("inputs.tag")}?", show: [steps.notes.output], interaction: { timeout: 24h } }
  - id: publish
    type: script
    image: node:24
    workspace: none
    timeout: 2m
    secrets: [GITHUB_TOKEN]
    when: { steps.approve.output.answer: approved }
    network: [api.github.com]
    env: { REPO: "${value("inputs.repo")}", TAG: "${value("inputs.tag")}", BASE: "${text("base")}", TEXT: "${text("notes")}", NODE_USE_ENV_PROXY: "1" }
    run: |
      node -e '
        const { REPO, TAG, BASE, TEXT, GITHUB_TOKEN, RUNVO_OUTPUT } = process.env;
        const repo = /^https:\\/\\/github\\.com\\/([\\w-]+\\/[\\w.-]+)$/.exec(REPO);
        if (!repo) { console.error("Enter a GitHub.com repository address."); process.exit(1); }
        fetch("https://api.github.com/repos/" + repo[1] + "/releases", {
          method: "POST", redirect: "error",
          headers: { Authorization: "Bearer " + GITHUB_TOKEN, "Content-Type": "application/json" },
          body: JSON.stringify({ tag_name: TAG, target_commitish: BASE.trim(), body: TEXT })
        }).then(async response => {
          if (!response.ok) throw Error("GitHub returned " + response.status + " when publishing.");
          require("node:fs").writeFileSync(RUNVO_OUTPUT, (await response.json()).html_url);
        }).catch(error => { console.error(error.message); process.exitCode = 1; });
      '
`,
    },
    {
      name: "Research, plan, review, learn",
      group: learn,
      about:
        "Find research sources, write and critique a plan, and suggest useful findings for the owner to keep.",
      needs: [readyAgent],
      yaml: `version: 1
name: Research, plan, review, learn
inputs:
  topic: { type: string, required: true }
steps:
${research(choice)}
`,
    },
    {
      name: "Look for improvements every week",
      group: learn,
      about:
        "Suggest two improvements from project knowledge and run history without changing project files.",
      needs: [readyAgent],
      offer: "weekly",
      yaml: `version: 1
name: Look for improvements every week
steps:
${agent("ideas", choice, "Use ask_history and search_knowledge to find two small, evidence-based improvements.\nExplain the benefit and a way to measure it.\nUse remember with kind: idea for each suggestion.\nChange no files.", { ...noWorkspace, knowledge: "suggest" })}
`,
    },
    {
      name: "Hello",
      group: basics,
      about: "Print a greeting from one script step.",
      needs: [],
      yaml: `version: 1
name: Hello
inputs:
  who:
    type: string
    default: world
steps:
  - id: greet
    type: script
    image: alpine:3.22
    timeout: 1m
    env:
      WHO: \${{ inputs.who }}
    run: echo "Hello $WHO"
`,
    },
    {
      name: "Checks side by side",
      group: basics,
      about: "Run two checks at the same time, then report when both finish.",
      needs: [],
      yaml: `version: 1
name: Checks side by side
steps:
  - id: checks
    parallel:
      - id: files
        type: script
        image: alpine:3.22
        timeout: 1m
        run: ls -la
      - id: disk
        type: script
        image: alpine:3.22
        timeout: 1m
        run: df -h .
  - id: done
    type: script
    image: alpine:3.22
    timeout: 1m
    run: echo "All checks passed"
`,
    },
  ];
}

export function examples(
  choice: Choice,
  connection: string,
  missing: (need: Need) => boolean,
  providers: Provider[] = ["github", "gitlab"],
  gitlabHost = "gitlab.com",
): PipelineExample[] {
  return catalogue(choice, connection, providers, gitlabHost).map((example) => ({
    ...example,
    needs: example.needs.map((need) => ({ ...need, missing: missing(need) })),
  }));
}
