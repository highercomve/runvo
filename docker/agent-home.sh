ensure_agent_home() {
  local installation="$1" volume="$1-agent-home-claude"
  shift
  if ! docker volume inspect "$volume" >/dev/null 2>&1; then
    docker volume create "$@" --label "runvo.installation=$installation" --label runvo.role=service --label runvo.volume=agent-home-claude "$volume" >/dev/null || return
  fi
  if [ "$(docker volume inspect -f '{{index .Labels "runvo.installation"}}/{{index .Labels "runvo.volume"}}' "$volume")" != "$installation/agent-home-claude" ]; then
    echo "The Claude home volume does not belong to this installation." >&2
    return 1
  fi
}
