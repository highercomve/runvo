agent_clis=(claude codex agy)

build_agent_image() {
  local cli="$1" tag="$2"
  shift 2
  echo "Building the $cli image."
  docker build --quiet "$@" -f "$ROOT/docker/Dockerfile.agent-$cli" -t "$tag" "$ROOT" >/dev/null
}

prepare_agent_homes() {
  local installation="$1" cli key image suffix volume
  local mounts="$STATE_DIR/agent-mounts.yml" temp="$STATE_DIR/agent-mounts.yml.tmp"
  local entries=()
  shift
  for cli in "${agent_clis[@]}"; do
    key="RUNVO_AGENT_${cli^^}"
    image="$(sed -n "s/^${key}_IMAGE=//p" "$ENV_FILE" | tail -n 1)"
    [ -n "$image" ] || continue
    suffix="agent-home-$cli"
    volume="$installation-$suffix"
    if ! docker volume inspect "$volume" >/dev/null 2>&1; then
      docker volume create "$@" --label "runvo.installation=$installation" --label runvo.role=service --label "runvo.volume=$suffix" "$volume" >/dev/null || return
    fi
    if [ "$(docker volume inspect -f '{{index .Labels "runvo.installation"}}/{{index .Labels "runvo.volume"}}' "$volume")" != "$installation/$suffix" ]; then
      echo "The $cli home volume does not belong to this installation." >&2
      return 1
    fi
    entries+=("$suffix:\${${key}_FOLDER:-/var/lib/runvo-agent-$cli}")
  done
  image="$(sed -nE 's/^RUNVO_TOOL_(GH|GLAB)_IMAGE=(.+)$/\2/p' "$ENV_FILE" | tail -n 1)"
  if [ -n "$image" ]; then
    suffix="tool-logins"
    volume="$installation-$suffix"
    if ! docker volume inspect "$volume" >/dev/null 2>&1; then
      docker volume create "$@" --label "runvo.installation=$installation" --label runvo.role=service --label "runvo.volume=$suffix" "$volume" >/dev/null || return
    fi
    if [ "$(docker volume inspect -f '{{index .Labels "runvo.installation"}}/{{index .Labels "runvo.volume"}}' "$volume")" != "$installation/$suffix" ]; then
      echo "The tool-logins volume does not belong to this installation." >&2
      return 1
    fi
    entries+=("tool-logins:/var/lib/runvo-tool-logins")
  fi
  if [ "${#entries[@]}" -eq 0 ]; then
    printf 'services:\n  agent-homes: {}\n' > "$temp"
  else
    {
      printf 'services:\n  agent-homes:\n    volumes:\n'
      printf '      - %s\n' "${entries[@]}"
    } > "$temp"
  fi
  mv "$temp" "$mounts"
}

check_tool_image_store() {
  local info
  info="$(docker info --format '{{json .DriverStatus}}')" || info=""
  if [[ "$info" != *io.containerd.snapshotter.v1* ]]; then
    echo "Enable Docker's containerd image store to mount the GitHub CLI. See https://docs.docker.com/engine/storage/containerd/." >&2
  fi
}
