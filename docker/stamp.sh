# shellcheck shell=bash
# Used by ./setup and ./update. Says which version of the code in $ROOT the images are built from.
# Sets `stamp` (JSON), `stamp_labels` and `stamp_file` for every image.
read_stamp() {
  local version commit="" date="" after="" modified="" tag
  version="$(sed -nE 's/^  "version": "([0-9A-Za-z.+-]+)",?$/\1/p' "$ROOT/package.json" | head -n 1)"
  [ -n "$version" ] || { echo "There is no version in package.json." >&2; return 1; }
  git_here() { GIT_OPTIONAL_LOCKS=0 git -C "$ROOT" "$@" 2>/dev/null; }
  # A copy without its own .git may lie inside another repository, whose commits say nothing about it.
  if [ "$(git_here rev-parse --show-toplevel || true)" = "$(cd "$ROOT" && pwd -P)" ] && commit="$(git_here rev-parse --verify HEAD)"; then
    date="$(git_here show -s --format=%cI HEAD)" || date=""
    [ -z "$(git_here status --porcelain --untracked-files=normal || true)" ] || modified=1
    tag="refs/tags/v$version"
    if git_here merge-base --is-ancestor "$tag^{commit}" HEAD; then
      after="$(git_here rev-list --count "$tag..HEAD")" || after=""
      # A shallow copy doesn't have all commits, so it can't count them.
      if [ "$after" != 0 ] && [ "$(git_here rev-parse --is-shallow-repository)" != false ]; then after=""; fi
    fi
  else
    commit=""
  fi
  stamp="{\"version\":\"$version\"${commit:+,\"commit\":\"$commit\"}${date:+,\"date\":\"$date\"}${after:+,\"after\":$after}${modified:+,\"modified\":true}}"
  stamp_labels=(--label "runvo.version=$version")
  if [ -n "$commit" ]; then stamp_labels+=(--label "runvo.commit=$commit" --label "runvo.date=$date"); fi
  stamp_file=(--build-arg "RUNVO_BUILD=$stamp")
}
