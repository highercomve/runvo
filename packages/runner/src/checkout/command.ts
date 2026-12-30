import {
  isCommitSha,
  isValidGitRef,
  parseRepoUrl,
  parseSourceCheckResult,
  type SourceCheckResult,
} from "@runvo/core";
import type { LaunchSpec } from "@runvo/protocol";
import {
  closed,
  EXECUTION,
  locked,
  type Mount,
  markerOf,
  mountsFor,
  proxyEnvironment,
} from "../start/containers";
import { Refused } from "../start/docker";

export { parseSourceCheckResult, type SourceCheckResult };

export const CHECKOUT_MAX_SECONDS = 15 * 60;
export const SOURCE_CHECK_MAX_SECONDS = 15 * 60;
/** Caps partial-clone ancestry fetch depth when verifying whether a commit is on a branch. */
export const SOURCE_CHECK_MAX_DEPTH = 200;

/** Security flags passed on the command line so they are never persisted in `.git/config`. */
export const SAFE_GIT_FLAGS: readonly string[] = [
  "-c",
  "http.followRedirects=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.pager=cat",
  "-c",
  "core.editor=true",
  "-c",
  "submodule.recurse=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "protocol.file.allow=never",
  "-c",
  "filter.lfs.smudge=",
  "-c",
  "filter.lfs.clean=",
  "-c",
  "filter.lfs.process=",
  "-c",
  "filter.lfs.required=false",
];

/** Hardened environment so git never reads system/global config, prompts, or attributes. */
export const SAFE_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_TERMINAL_PROMPT: "0",
  HOME: "/tmp",
};

const WORKSPACE = "/workspace";
const gitFlags = () => SAFE_GIT_FLAGS.map((flag) => `'${flag}'`).join(" ");

/** POSIX shell script that checks out one exact commit into an empty `/workspace`. */
export function checkoutScript(): string {
  const flags = gitFlags();
  return [
    'URL="$RUNVO_GIT_URL"',
    'COMMIT="$RUNVO_GIT_COMMIT"',
    'case "$COMMIT" in',
    '  *[!0-9a-f]*|"") echo "invalid commit" >&2; exit 2 ;;',
    "esac",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell string length
    "LEN=${#COMMIT}",
    'if [ "$LEN" -ne 40 ] && [ "$LEN" -ne 64 ]; then echo "invalid commit length" >&2; exit 2; fi',
    'if [ -n "$(ls -A /workspace 2>/dev/null)" ]; then echo "workspace is not empty" >&2; exit 3; fi',
    "cd /workspace",
    ...askpassLines(),
    "git -c core.hooksPath=/dev/null init -q",
    `git ${flags} remote add origin "$URL"`,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'FETCH_REF="${RUNVO_GIT_PULL_REF:-${RUNVO_GIT_REF:-$COMMIT}}"',
    `git ${flags} fetch --depth=1 --no-tags --no-recurse-submodules origin "$FETCH_REF"`,
    "FETCHED=FETCH_HEAD",
    'if [ -n "$RUNVO_GIT_REF" ] && [ -z "$RUNVO_GIT_PULL_REF" ]; then FETCHED="FETCH_HEAD^{commit}"; fi',
    'if [ "$(git rev-parse "$FETCHED")" != "$COMMIT" ]; then echo "fetched commit mismatch" >&2; exit 4; fi',
    `git ${flags} checkout --detach --force "$COMMIT"`,
    'HEAD="$(git rev-parse HEAD)"',
    'if [ "$HEAD" != "$COMMIT" ]; then echo "checked out commit mismatch" >&2; exit 4; fi',
    "rm -rf .git/hooks",
    'if grep -qiE "extraheader|credential|hookspath|followredirects|://[^/]*@" .git/config 2>/dev/null; then echo "unsafe git config left behind" >&2; exit 5; fi',
  ].join("\n");
}

/**
 * POSIX shell script that resolves a ref and checks whether the exact commit is on a branch (`refs/heads/*`).
 * Full object ids are recognised FIRST (never looked up as branch names), and `refs/...` are taken literally.
 */
export function sourceCheckScript(): string {
  const flags = gitFlags();
  const depth = `--depth=${SOURCE_CHECK_MAX_DEPTH}`;
  return [
    'URL="$RUNVO_GIT_URL"',
    'REF="$RUNVO_GIT_REF"',
    'if [ -z "$URL" ] || [ -z "$REF" ]; then echo "missing url or ref" >&2; exit 2; fi',
    ...askpassLines(),
    'HEADS_FILE="/tmp/runvo-heads"',
    `git ${flags} ls-remote --heads "$URL" > "$HEADS_FILE"`,
    'COMMIT=""',
    'ON_BRANCH="false"',
    // 1. Full object id (40 or 64 lowercase hex) FIRST: never treat it as a branch name.
    'case "$REF" in',
    "  *[!0-9a-f]*)",
    "    IS_SHA=0 ;;",
    "  *)",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell string length
    "    LEN=${#REF}",
    '    if [ "$LEN" -eq 40 ] || [ "$LEN" -eq 64 ]; then IS_SHA=1; else IS_SHA=0; fi ;;',
    "esac",
    'if [ "$IS_SHA" = "1" ]; then',
    '  COMMIT="$REF"',
    "else",
    // 2. Explicit `refs/...`: take literally, never fall through to tags.
    '  case "$REF" in',
    "    refs/heads/*)",
    '      COMMIT="$(awk -v r="$REF" \'$2 == r { print $1; exit }\' "$HEADS_FILE")"',
    '      if [ -n "$COMMIT" ]; then ON_BRANCH="true"; fi',
    "      ;;",
    "    refs/tags/*)",
    '      TAGS_FILE="/tmp/runvo-tags"',
    `      git ${flags} ls-remote --tags "$URL" > "$TAGS_FILE"`,
    '      COMMIT="$(awk -v r="$REF" \'$2 == r"^{}" { p=$1 } $2 == r { t=$1 } END { if (p) print p; else print t }\' "$TAGS_FILE")"',
    "      ;;",
    "    refs/*)",
    '      EXACT_FILE="/tmp/runvo-exact"',
    `      git ${flags} ls-remote "$URL" "$REF" > "$EXACT_FILE"`,
    '      COMMIT="$(awk -v r="$REF" \'$2 == r"^{}" { p=$1 } $2 == r { t=$1 } END { if (p) print p; else print t }\' "$EXACT_FILE")"',
    "      ;;",
    "    *)",
    // 3. Bare ref name: check branch first, then tag.
    '      COMMIT="$(awk -v r="refs/heads/$REF" \'$2 == r { print $1; exit }\' "$HEADS_FILE")"',
    '      if [ -n "$COMMIT" ]; then',
    '        ON_BRANCH="true"',
    "      else",
    '        TAGS_FILE="/tmp/runvo-tags"',
    `        git ${flags} ls-remote --tags "$URL" > "$TAGS_FILE"`,
    '        COMMIT="$(awk -v r="refs/tags/$REF" \'$2 == r"^{}" { p=$1 } $2 == r { t=$1 } END { if (p) print p; else print t }\' "$TAGS_FILE")"',
    "      fi",
    "      ;;",
    "  esac",
    "fi",
    'if [ -z "$COMMIT" ]; then echo "ref not found" >&2; exit 3; fi',
    'if [ "$ON_BRANCH" = "false" ]; then',
    '  if awk -v c="$COMMIT" \'$1 == c { found=1; exit } END { exit found ? 0 : 1 }\' "$HEADS_FILE"; then',
    '    ON_BRANCH="true"',
    "  else",
    '    CHECK_DIR="/tmp/runvo-check"',
    '    rm -rf "$CHECK_DIR"',
    '    git -c core.hooksPath=/dev/null init --bare -q "$CHECK_DIR"',
    `    git -C "$CHECK_DIR" ${flags} remote add origin "$URL"`,
    "    FETCHED=0",
    `    if git -C "$CHECK_DIR" ${flags} fetch --filter=tree:0 ${depth} --no-tags --no-recurse-submodules origin "$COMMIT" 2>/dev/null; then FETCHED=1;`,
    `    elif git -C "$CHECK_DIR" ${flags} fetch ${depth} --no-tags --no-recurse-submodules origin "$COMMIT" 2>/dev/null; then FETCHED=1; fi`,
    '    if [ "$FETCHED" = "1" ]; then',
    "      while read -r TIP TIP_REF; do",
    '        [ -z "$TIP" ] && continue',
    `        if git -C "$CHECK_DIR" ${flags} fetch --filter=tree:0 ${depth} --no-tags --no-recurse-submodules origin "$TIP_REF" 2>/dev/null || git -C "$CHECK_DIR" ${flags} fetch ${depth} --no-tags --no-recurse-submodules origin "$TIP_REF" 2>/dev/null; then`,
    '          if git -C "$CHECK_DIR" merge-base --is-ancestor "$COMMIT" FETCH_HEAD 2>/dev/null; then',
    '            ON_BRANCH="true"',
    "            break",
    "          fi",
    "        fi",
    '      done < "$HEADS_FILE"',
    "    fi",
    '    rm -rf "$CHECK_DIR"',
    "  fi",
    "fi",
    'printf \'{"commit":"%s","onBranch":%s}\\n\' "$COMMIT" "$ON_BRANCH"',
  ].join("\n");
}

function askpassLines(): string[] {
  return [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'if [ -n "${RUNVO_GIT_TOKEN:-}" ]; then',
    "  printf '%s\\n' '#!/bin/sh' 'case \"$1\" in *Username*) printf %s oauth2 ;; *) printf %s \"$RUNVO_GIT_TOKEN\" ;; esac' > /tmp/runvo-askpass",
    "  chmod 700 /tmp/runvo-askpass",
    "  export GIT_ASKPASS=/tmp/runvo-askpass",
    "  trap 'rm -f /tmp/runvo-askpass' EXIT",
    "fi",
  ];
}

/** Builds the hardened Docker container template for `checkout` and `source_check`. */
export function checkoutTemplate(
  spec: LaunchSpec,
  network: string,
  mounts: Mount[],
  labels: Record<string, string>,
  proxy?: string,
) {
  if (spec.kind !== "checkout" && spec.kind !== "source_check") {
    throw new Refused(400, "Not a checkout or source check execution.");
  }
  if (
    spec.secrets.length > 1 ||
    spec.secrets.some((item) => item.as !== "RUNVO_GIT_TOKEN") ||
    spec.tools.length ||
    spec.login ||
    "RUNVO_GIT_TOKEN" in spec.env
  ) {
    throw new Refused(400, "Checkout and source check can receive only one repository token.");
  }
  const urlCheck = parseRepoUrl(spec.env.RUNVO_GIT_URL ?? "");
  if (!urlCheck.ok) {
    throw new Refused(400, urlCheck.problems[0]?.text ?? "Invalid repository URL.");
  }
  if (
    !Array.isArray(spec.hosts) ||
    spec.hosts.length !== 1 ||
    spec.hosts[0] !== urlCheck.value.host
  ) {
    throw new Refused(400, "Checkout may only contact the exact repository host.");
  }
  if (spec.kind === "checkout") {
    const commit = spec.env.RUNVO_GIT_COMMIT ?? "";
    const pullRef = spec.env.RUNVO_GIT_PULL_REF;
    const ref = spec.env.RUNVO_GIT_REF;
    if (pullRef !== undefined && !/^refs\/(pull|merge-requests)\/[1-9][0-9]*\/head$/.test(pullRef))
      throw new Refused(400, "Checkout requires a provider pull request ref.");
    if (ref !== undefined && !isValidGitRef(ref))
      throw new Refused(400, "Checkout requires a valid ref.");
    if (!isCommitSha(commit)) throw new Refused(400, "Checkout requires an exact commit SHA.");
    if (spec.limits.seconds > CHECKOUT_MAX_SECONDS)
      throw new Refused(400, "Checkout timeout exceeds 15 minutes.");
  } else {
    const ref = spec.env.RUNVO_GIT_REF ?? "";
    if (!isValidGitRef(ref)) throw new Refused(400, "Source check requires a valid ref.");
    if (spec.limits.seconds > SOURCE_CHECK_MAX_SECONDS)
      throw new Refused(400, "Source check timeout exceeds 15 minutes.");
  }

  const marker = `echo '${markerOf(spec.execution)}'`;
  const script = spec.kind === "checkout" ? checkoutScript() : sourceCheckScript();
  const memory = spec.limits.memoryMb * 1024 * 1024;
  const env: Record<string, string> = {
    ...spec.env,
    ...(spec.secrets[0] && { RUNVO_GIT_TOKEN: spec.secrets[0].value }),
    ...proxyEnvironment(proxy),
    ...SAFE_GIT_ENV,
  };
  return {
    ...locked(["/bin/sh", "-e", "-c", `${marker}; ${marker} >&2\n${script}`]),
    Image: spec.image,
    Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
    ...(spec.kind === "checkout" &&
      mounts.some((mount) => mount.at === WORKSPACE) && { WorkingDir: WORKSPACE }),
    Labels: { ...labels, [EXECUTION]: spec.execution },
    HostConfig: {
      ...closed,
      NetworkMode: network,
      Mounts: mountsFor(mounts),
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: Math.round(spec.limits.cpu * 1e9),
      LogConfig: {
        Type: "json-file",
        Config: { "max-size": `${spec.limits.logMb}m`, "max-file": "2" },
      },
    },
  };
}
